/**
 * TelemetryEngine: owns the GPU ring buffer and runs the compute kernels each frame.
 *
 *   raw ADC counts ──calibrate──▶ ring (EU) ──derived──▶ ring (O/F, Isp, c*)
 *                                   │
 *                                   ├──stats────▶ window stats  (all channels)
 *                                   ├──stats────▶ "now" stats   (last 50 ms)
 *                                   ├──decimate─▶ min/max envelope per screen column
 *                                   └──fft──────▶ vibration spectrum + peak
 *
 * Only a few hundred bytes (stats + spectral peak) come back to the CPU per frame,
 * for the numeric readouts. Charts draw straight from GPU buffers.
 */
import { CHANNELS, CH, NUM_CH, NUM_RAW, ENGINE } from '../config/channels';
import { createRing, GpuContext, type RingBuffer } from './context';
import { CalibrateKernel } from './kernels/calibrate';
import { DerivedKernel } from './kernels/derived';
import { decodeStats, STATS_BYTES, StatsKernel, type WindowStats } from './kernels/stats';
import { DecimateKernel, MAX_BUCKETS } from './kernels/decimate';
import { FftKernel } from './kernels/fft';

export interface EngineOptions {
  sampleRate: number;
  /** Ring capacity per channel (power of two). */
  capacity: number;
  /** Largest chunk ingested at once, samples per channel. */
  maxChunk: number;
  fftSize: number;
}

export interface Readout {
  window: WindowStats[];
  now: WindowStats[];
  peak: { bin: number; amplitude: number; hz: number };
  windowCount: number;
  /** (min, max) of the column under the mouse, if a probe was requested. */
  probe: { channel: number; bucket: number; min: number; max: number } | null;
}

export class TelemetryEngine {
  readonly ring: RingBuffer;
  readonly limits: GPUBuffer;
  readonly windowStats: GPUBuffer;
  readonly nowStats: GPUBuffer;
  readonly envelope: GPUBuffer;
  readonly fft: FftKernel;

  /** Ring slot that receives the next sample. */
  head = 0;
  /** Valid samples in the ring (≤ capacity). */
  filled = 0;
  totalSamples = 0;
  buckets = 1024;
  windowCount = 0;

  private readonly coeffs: GPUBuffer;
  private readonly raw: GPUBuffer;
  private readonly calibrate: CalibrateKernel;
  private readonly derived: DerivedKernel;
  private readonly stats: StatsKernel;
  private readonly decimate: DecimateKernel;
  private readonly readback: GPUBuffer;
  private readbackBusy = false;
  private readbackQueued = false;
  latest: Readout | null = null;
  /** Column to read back for the hover tooltip. */
  probe: { channel: number; bucket: number } | null = null;
  private probeSent: { channel: number; bucket: number } | null = null;

  constructor(readonly ctx: GpuContext, readonly opts: EngineOptions) {
    this.ring = createRing(ctx, NUM_CH, opts.capacity);
    this.coeffs = ctx.upload('cal-coeffs', Float32Array.from(CHANNELS.slice(0, NUM_RAW).flatMap((c) => c.cal)));
    this.limits = ctx.upload(
      'limits',
      Float32Array.from(CHANNELS.flatMap((c) => [Math.max(c.limits.lo, -3e38), Math.min(c.limits.hi, 3e38)])),
    );
    this.raw = ctx.storage('raw-chunk', NUM_RAW * opts.maxChunk * 4);
    this.windowStats = ctx.storage('window-stats', NUM_CH * STATS_BYTES);
    this.nowStats = ctx.storage('now-stats', NUM_CH * STATS_BYTES);
    this.envelope = ctx.storage('envelope', NUM_CH * MAX_BUCKETS * 8);

    this.calibrate = new CalibrateKernel(ctx);
    this.derived = new DerivedKernel(ctx, ENGINE);
    this.stats = new StatsKernel(ctx);
    this.stats.reserve(NUM_CH, opts.capacity);
    this.decimate = new DecimateKernel(ctx);
    this.fft = new FftKernel(ctx, opts.fftSize);

    this.readback = ctx.device.createBuffer({
      label: 'readback',
      size: 2 * NUM_CH * STATS_BYTES + 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
  }

  /** Upload one chunk of raw counts (channel-major, `count` per channel) and calibrate it on the GPU. */
  ingest(enc: GPUCommandEncoder, raw: Uint32Array, count: number): void {
    if (count === 0) return;
    if (count > this.opts.maxChunk) throw new Error(`chunk of ${count} exceeds maxChunk ${this.opts.maxChunk}`);
    this.ctx.device.queue.writeBuffer(this.raw, 0, raw.buffer, raw.byteOffset, NUM_RAW * count * 4);
    this.calibrate.encode(enc, { raw: this.raw, rawStride: count, coeffs: this.coeffs, ring: this.ring, head: this.head, count, channels: NUM_RAW });
    this.derived.encode(enc, { ring: this.ring, head: this.head, count });
    this.head = (this.head + count) & (this.opts.capacity - 1);
    this.filled = Math.min(this.opts.capacity, this.filled + count);
    this.totalSamples += count;
  }

  /** Ring slot of the first sample of the most recent `count` samples. */
  startOf(count: number): number {
    return (this.head - count) & (this.opts.capacity - 1);
  }

  /** Reduce the last `windowSamples` samples: stats, "now" stats, plot envelope and spectrum. */
  analyze(enc: GPUCommandEncoder, windowSamples: number, nowSamples: number, buckets: number): void {
    const count = Math.min(windowSamples, this.filled);
    const nowCount = Math.min(nowSamples, this.filled);
    this.windowCount = count;
    this.buckets = Math.max(1, Math.min(MAX_BUCKETS, Math.round(buckets)));

    this.stats.encode(enc, { ring: this.ring, limits: this.limits, start: this.startOf(count), count, channels: NUM_CH, out: this.windowStats });
    this.stats.encode(enc, { ring: this.ring, limits: this.limits, start: this.startOf(nowCount), count: nowCount, channels: NUM_CH, out: this.nowStats });
    this.decimate.encode(enc, { ring: this.ring, start: this.startOf(count), count, channels: NUM_CH, buckets: this.buckets, out: this.envelope });
    this.fft.encode(enc, { ring: this.ring, channel: CH.ACC_X, start: this.startOf(this.opts.fftSize), window: 'hann' });

    if (!this.readbackBusy) {
      enc.copyBufferToBuffer(this.windowStats, 0, this.readback, 0, NUM_CH * STATS_BYTES);
      enc.copyBufferToBuffer(this.nowStats, 0, this.readback, NUM_CH * STATS_BYTES, NUM_CH * STATS_BYTES);
      enc.copyBufferToBuffer(this.fft.peak, 0, this.readback, 2 * NUM_CH * STATS_BYTES, 8);
      this.probeSent = this.probe && this.probe.bucket < this.buckets ? { ...this.probe } : null;
      if (this.probeSent) {
        const off = (this.probeSent.channel * this.buckets + this.probeSent.bucket) * 8;
        enc.copyBufferToBuffer(this.envelope, off, this.readback, 2 * NUM_CH * STATS_BYTES + 8, 8);
      }
      this.readbackQueued = true;
    }
  }

  /** Call after submitting the encoder passed to analyze(). Resolves when the readout is decoded. */
  async afterSubmit(): Promise<void> {
    if (!this.readbackQueued) return;
    this.readbackQueued = false;
    this.readbackBusy = true;
    const windowCount = this.windowCount;
    try {
      await this.readback.mapAsync(GPUMapMode.READ);
      const data = this.readback.getMappedRange().slice(0);
      this.readback.unmap();
      const pk = new DataView(data, 2 * NUM_CH * STATS_BYTES, 8);
      const bin = pk.getUint32(0, true);
      this.latest = {
        window: decodeStats(data, NUM_CH, 0),
        now: decodeStats(data, NUM_CH, NUM_CH * STATS_BYTES),
        peak: { bin, amplitude: pk.getFloat32(4, true), hz: (bin * this.opts.sampleRate) / this.opts.fftSize },
        windowCount,
        probe: this.probeSent
          ? { ...this.probeSent, min: new DataView(data).getFloat32(2 * NUM_CH * STATS_BYTES + 8, true), max: new DataView(data).getFloat32(2 * NUM_CH * STATS_BYTES + 12, true) }
          : null,
      };
    } finally {
      this.readbackBusy = false;
    }
  }
}
