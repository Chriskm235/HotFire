import code from '../shaders/stats.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';

/** Bytes per `Stats` struct in stats.wgsl. */
export const STATS_BYTES = 32;
const CHUNK = 4096;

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
    const groups = Math.max(1, ceilDiv(a.count, CHUNK));
    this.reduce(enc, a.channels, groups, a.out, (dst) => {
      const bind = this.ctx.device.createBindGroup({
        layout: this.fromSamples.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.ctx.uniform([['u32', a.start], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', 0], ['u32', groups], ['u32', 0], ['u32', 0], ['u32', 0]]) },
          { binding: 1, resource: { buffer: a.ring.buffer } },
          { binding: 2, resource: { buffer: a.limits } },
          { binding: 4, resource: { buffer: dst } },
        ],
      });
      const pass = enc.beginComputePass({ label: 'stats:fromSamples' });
      pass.setPipeline(this.fromSamples);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(groups, a.channels);
      pass.end();
    });
  }

  /**
   * Finish a reduction: `firstPass` writes `groups` partials per channel into the buffer it is given
   * (channel-major, stride `groups`); mergePartials passes then run until one Stats per channel
   * remains, which is copied into `out`. The timeline's history summaries use this too.
   */
  reduce(enc: GPUCommandEncoder, channels: number, groups: number, out: GPUBuffer, firstPass: (dst: GPUBuffer) => void): void {
    const { device } = this.ctx;
    let [src, dst] = this.ensureScratch(channels * groups * STATS_BYTES);
    firstPass(src);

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
      pass.dispatchWorkgroups(groups, channels);
      pass.end();
      [src, dst] = [dst, src];
    }

    // One Stats per channel, stored contiguously (outStride = 1).
    enc.copyBufferToBuffer(src, 0, out, 0, channels * STATS_BYTES);
  }
}
