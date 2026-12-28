import code from '../shaders/history.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';
import { STATS_BYTES, type StatsKernel } from './stats';
import { MAX_BUCKETS } from './decimate';

/** Blocks per compaction dispatch; the scratch buffer holds this many blocks of every channel. */
const COMPACT_CHUNK = 4096;
const CHUNK = 4096;

/**
 * Block size for a sample rate: the largest power of two ≤ rate / 64 (at least 1), so a
 * block lasts 10–20 ms whatever the rate (256 samples = 12.8 ms at 20 kHz).
 */
export function baseBlockSize(sampleRate: number): number {
  return 2 ** Math.max(0, Math.floor(Math.log2(Math.max(1, sampleRate / 64))));
}

/**
 * The whole run as block summaries on the GPU (see history.wgsl). The ring holds the
 * recent samples at full rate; this holds everything since the stream started, at
 * block resolution, so the timeline can go back to any point.
 *
 * Host bookkeeping only: which block comes next, and when to compact. All statistics
 * are computed and merged on the GPU.
 */
export class HistoryStore {
  readonly blocks: GPUBuffer;
  private readonly scratch: GPUBuffer;
  private readonly summarizeP: GPUComputePipeline;
  private readonly compactP: GPUComputePipeline;
  private readonly fromBlocksP: GPUComputePipeline;
  private readonly decimateP: GPUComputePipeline;

  /** Samples per block now; doubles at each compaction. */
  blockSize = 1;
  /** Complete blocks in the store. */
  count = 0;
  compactions = 0;
  /** True once blocks would no longer fit in the ring between summaries (weeks at 20 kHz); history then stops growing. */
  full = false;

  constructor(
    private readonly ctx: GpuContext,
    readonly channels: number,
    /** Store capacity in blocks (even). */
    readonly capacity: number,
    private readonly limits: GPUBuffer,
    /** Blocks merged per compaction dispatch (smaller in tests, to exercise the chunking). */
    compactChunk = COMPACT_CHUNK,
  ) {
    if (capacity < 2 || capacity % 2) throw new Error(`history capacity must be even, got ${capacity}`);
    this.blocks = ctx.storage('history-blocks', capacity * channels * STATS_BYTES);
    this.scratch = ctx.storage('history-scratch', Math.min(compactChunk, capacity / 2) * channels * STATS_BYTES);
    this.summarizeP = ctx.computePipeline('history', code, 'summarize');
    this.compactP = ctx.computePipeline('history', code, 'compact');
    this.fromBlocksP = ctx.computePipeline('history', code, 'fromBlocks');
    this.decimateP = ctx.computePipeline('history', code, 'decimateBlocks');
  }

  /** Samples covered by the complete blocks. */
  get summarized(): number {
    return this.count * this.blockSize;
  }

  reset(blockSize: number): void {
    if (!Number.isInteger(Math.log2(blockSize))) throw new Error(`block size must be a power of two, got ${blockSize}`);
    this.blockSize = blockSize;
    this.count = 0;
    this.compactions = 0;
    this.full = false;
  }

  private params(f: { ringStart?: number; capMask?: number; first?: number; count?: number; outStride?: number; chunk?: number; blockSize?: number }) {
    return this.ctx.uniform([
      ['u32', f.ringStart ?? 0], ['u32', f.capMask ?? 0], ['u32', f.blockSize ?? this.blockSize], ['u32', f.first ?? 0],
      ['u32', f.count ?? 0], ['u32', f.outStride ?? 0], ['u32', f.chunk ?? 0], ['u32', this.channels],
    ]);
  }

  /**
   * Summarise every block completed by the first `total` samples of the stream.
   * Ring slot of stream sample s is s & (capacity − 1), and those samples must still be in the ring.
   */
  update(enc: GPUCommandEncoder, ring: RingBuffer, total: number): void {
    if (this.full) return;
    let ready = Math.floor((total - this.summarized) / this.blockSize);
    while (ready > 0 && this.count + ready > this.capacity) {
      if (this.blockSize * 2 > ring.capacity / 4) {
        this.full = true;
        return;
      }
      this.compact(enc);
      ready = Math.floor((total - this.summarized) / this.blockSize);
    }
    if (ready <= 0) return;
    const pass = enc.beginComputePass({ label: 'history:summarize' });
    pass.setPipeline(this.summarizeP);
    pass.setBindGroup(0, this.ctx.device.createBindGroup({
      layout: this.summarizeP.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.params({ ringStart: this.summarized, capMask: ring.capacity - 1, first: this.count }) },
        { binding: 1, resource: { buffer: ring.buffer } },
        { binding: 2, resource: { buffer: this.limits } },
        { binding: 4, resource: { buffer: this.blocks } },
      ],
    }));
    pass.dispatchWorkgroups(ready, this.channels);
    pass.end();
    this.count += ready;
  }

  /**
   * Merge neighbouring pairs: block j ← blocks 2j and 2j + 1; the block size doubles.
   * Done in chunks through a scratch buffer. Chunk k reads blocks [2kS, 2kS + 2S) and then
   * overwrites [kS, kS + S), which no later chunk reads, so working in place is safe.
   * An odd last block is dropped from the store; its samples are still in the ring and
   * are summarised again as part of the next, larger block.
   */
  compact(enc: GPUCommandEncoder): void {
    const pairs = Math.floor(this.count / 2);
    const bytesPerBlock = this.channels * STATS_BYTES;
    const chunkMax = this.scratch.size / bytesPerBlock;
    for (let first = 0; first < pairs; first += chunkMax) {
      const chunk = Math.min(chunkMax, pairs - first);
      const pass = enc.beginComputePass({ label: 'history:compact' });
      pass.setPipeline(this.compactP);
      pass.setBindGroup(0, this.ctx.device.createBindGroup({
        layout: this.compactP.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.params({ first, count: this.count, chunk }) },
          { binding: 3, resource: { buffer: this.blocks } },
          { binding: 4, resource: { buffer: this.scratch } },
        ],
      }));
      pass.dispatchWorkgroups(ceilDiv(chunk, 64), this.channels);
      pass.end();
      enc.copyBufferToBuffer(this.scratch, 0, this.blocks, first * bytesPerBlock, chunk * bytesPerBlock);
    }
    this.count = pairs;
    this.blockSize *= 2;
    this.compactions++;
  }

  /** Window statistics of blocks [first, first + count) into `out` (one Stats per channel), via stats.wgsl's merge. */
  windowStats(enc: GPUCommandEncoder, stats: StatsKernel, first: number, count: number, out: GPUBuffer): void {
    const groups = Math.max(1, ceilDiv(count, CHUNK));
    stats.reduce(enc, this.channels, groups, out, (dst) => {
      const pass = enc.beginComputePass({ label: 'history:fromBlocks' });
      pass.setPipeline(this.fromBlocksP);
      pass.setBindGroup(0, this.ctx.device.createBindGroup({
        layout: this.fromBlocksP.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.params({ first, count, outStride: groups }) },
          { binding: 3, resource: { buffer: this.blocks } },
          { binding: 5, resource: { buffer: dst } },
        ],
      }));
      pass.dispatchWorkgroups(groups, this.channels);
      pass.end();
    });
  }

  /**
   * Min/max envelope of blocks [first, first + count) in `columns` columns (same layout as
   * decimate.wgsl), plus the redline exceedances in each column if `exceed` is given.
   */
  envelope(enc: GPUCommandEncoder, first: number, count: number, columns: number, out: GPUBuffer, exceed?: GPUBuffer): void {
    if (columns < 1 || columns > MAX_BUCKETS) throw new Error(`columns must be 1..${MAX_BUCKETS}`);
    if (columns * count >= 2 ** 32) throw new Error('too many blocks for u32 column math');
    const pass = enc.beginComputePass({ label: 'history:decimateBlocks' });
    pass.setPipeline(this.decimateP);
    pass.setBindGroup(0, this.ctx.device.createBindGroup({
      layout: this.decimateP.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.params({ first, count, outStride: columns }) },
        { binding: 3, resource: { buffer: this.blocks } },
        { binding: 6, resource: { buffer: out } },
        { binding: 7, resource: { buffer: exceed ?? this.dummyExceed(columns) } },
      ],
    }));
    pass.dispatchWorkgroups(ceilDiv(columns, 64), this.channels);
    pass.end();
  }

  private dummyBuf: GPUBuffer | null = null;
  /** Exceedance output nobody reads (the main window's charts only need the envelope). */
  private dummyExceed(columns: number): GPUBuffer {
    const bytes = columns * this.channels * 4;
    if (!this.dummyBuf || this.dummyBuf.size < bytes) this.dummyBuf = this.ctx.storage('history-exceed-unused', MAX_BUCKETS * this.channels * 4);
    return this.dummyBuf;
  }
}
