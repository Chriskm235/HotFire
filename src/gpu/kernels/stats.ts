import code from '../shaders/stats.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';

/** Bytes per `Stats` struct in stats.wgsl. */
export const STATS_BYTES = 32;
const CHUNK = 4096;
const NONE = 0xffffffff;

export interface WindowStats {
  n: number;
  mean: number;
  /** Population variance, M2 / n. */
  variance: number;
  std: number;
  min: number;
  max: number;
  /** Samples outside the channel's redlines. */
  exceedances: number;
  /** Window index of the first exceedance, or null. */
  firstExceedance: number | null;
}

/** Decode `channels` consecutive Stats structs from a readback. */
export function decodeStats(data: ArrayBuffer, channels: number, byteOffset = 0): WindowStats[] {
  const u = new Uint32Array(data, byteOffset, channels * 8);
  const f = new Float32Array(data, byteOffset, channels * 8);
  const out: WindowStats[] = [];
  for (let ch = 0; ch < channels; ch++) {
    const o = ch * 8;
    const n = u[o];
    const variance = n > 0 ? Math.max(0, f[o + 5] / n) : 0;
    out.push({
      n,
      exceedances: u[o + 1],
      firstExceedance: u[o + 2] === NONE ? null : u[o + 2],
      mean: f[o + 3] + f[o + 4], // shift K + mean of (x − K), summed in float64
      variance,
      std: Math.sqrt(variance),
      min: f[o + 6],
      max: f[o + 7],
    });
  }
  return out;
}

/**
 * Window statistics for every channel: a fromSamples pass, then mergePartials
 * passes until one Stats per channel remains, copied into `out`.
 */
export class StatsKernel {
  private readonly fromSamples: GPUComputePipeline;
  private readonly mergePartials: GPUComputePipeline;
  private scratch: [GPUBuffer, GPUBuffer] | null = null;
  private scratchBytes = 0;

  constructor(private readonly ctx: GpuContext) {
    this.fromSamples = ctx.computePipeline('stats', code, 'fromSamples');
    this.mergePartials = ctx.computePipeline('stats', code, 'mergePartials');
  }

  /** Pre-allocate scratch space for windows of up to `maxCount` samples. */
  reserve(channels: number, maxCount: number): void {
    this.ensureScratch(channels * Math.max(1, ceilDiv(maxCount, CHUNK)) * STATS_BYTES);
  }

  private ensureScratch(bytes: number): [GPUBuffer, GPUBuffer] {
    if (!this.scratch || this.scratchBytes < bytes) {
      // Old buffers are not destroyed here: an encoder that is not yet submitted may still use them.
      this.scratchBytes = bytes;
      this.scratch = [this.ctx.storage('stats-partials-a', bytes), this.ctx.storage('stats-partials-b', bytes)];
    }
    return this.scratch;
  }

  /**
   * @param limits  vec2f (lo, hi) per channel
   * @param out     receives `channels` Stats structs (channels × 32 bytes)
   */
  encode(
    enc: GPUCommandEncoder,
    a: { ring: RingBuffer; limits: GPUBuffer; start: number; count: number; channels: number; out: GPUBuffer },
  ): void {
    const { device } = this.ctx;
    let groups = Math.max(1, ceilDiv(a.count, CHUNK));
    let [src, dst] = this.ensureScratch(a.channels * groups * STATS_BYTES);

    // Pass 1: samples → partials
    {
      const bind = device.createBindGroup({
        layout: this.fromSamples.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.ctx.uniform([['u32', a.start], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', 0], ['u32', groups], ['u32', 0], ['u32', 0], ['u32', 0]]) },
          { binding: 1, resource: { buffer: a.ring.buffer } },
          { binding: 2, resource: { buffer: a.limits } },
          { binding: 4, resource: { buffer: src } },
        ],
      });
      const pass = enc.beginComputePass({ label: 'stats:fromSamples' });
      pass.setPipeline(this.fromSamples);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(groups, a.channels);
      pass.end();
    }

    // Pass 2..k: partials → fewer partials, until one per channel
    while (groups > 1) {
      const inCount = groups;
      groups = ceilDiv(inCount, CHUNK);
      const bind = device.createBindGroup({
        layout: this.mergePartials.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.ctx.uniform([['u32', 0], ['u32', inCount], ['u32', 0], ['u32', inCount], ['u32', groups], ['u32', 0], ['u32', 0], ['u32', 0]]) },
          { binding: 3, resource: { buffer: src } },
          { binding: 4, resource: { buffer: dst } },
        ],
      });
      const pass = enc.beginComputePass({ label: 'stats:mergePartials' });
      pass.setPipeline(this.mergePartials);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(groups, a.channels);
      pass.end();
      [src, dst] = [dst, src];
    }

    // One Stats per channel, stored contiguously (outStride = 1).
    enc.copyBufferToBuffer(src, 0, a.out, 0, a.channels * STATS_BYTES);
  }
}
