import code from '../shaders/decimate.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';

export const MAX_BUCKETS = 4096;

/** Min/max envelope of a window, one (min, max) per screen column. See decimate.wgsl. */
export class DecimateKernel {
  private readonly pipeline: GPUComputePipeline;

  constructor(private readonly ctx: GpuContext) {
    this.pipeline = ctx.computePipeline('decimate', code, 'main');
  }

  encode(
    enc: GPUCommandEncoder,
    a: { ring: RingBuffer; start: number; count: number; channels: number; buckets: number; out: GPUBuffer },
  ): void {
    if (a.buckets < 1 || a.buckets > MAX_BUCKETS) throw new Error(`buckets must be 1..${MAX_BUCKETS}`);
    if (a.count > 1 << 19) throw new Error('window too large for u32 bucket math (max 2^19 samples)');
    const bind = this.ctx.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.ctx.uniform([['u32', a.start], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', a.buckets]]) },
        { binding: 1, resource: { buffer: a.ring.buffer } },
        { binding: 2, resource: { buffer: a.out } },
      ],
    });
    const pass = enc.beginComputePass({ label: 'decimate' });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(ceilDiv(a.buckets, 64), a.channels);
    pass.end();
  }
}
