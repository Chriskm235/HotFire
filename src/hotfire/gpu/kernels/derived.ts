import { ceilDiv, type GpuContext, type RingBuffer } from '../context';
import type { ChannelSet } from '../../../shared/spec/channel-set';

/**
 * Per-sample derived channels (for the example biprop: O/F, Isp and c*), computed by a shader
 * generated from the engine spec's formulas (ChannelSet.derivedWgsl). A spec without derived
 * channels dispatches nothing.
 */
export class DerivedKernel {
  private readonly pipeline: GPUComputePipeline | null;

  constructor(private readonly ctx: GpuContext, readonly set: ChannelSet) {
    this.pipeline = set.numCh > set.numRaw ? ctx.computePipeline(`derived:${set.spec.id}`, set.derivedWgsl(), 'main') : null;
  }

  encode(enc: GPUCommandEncoder, a: { ring: RingBuffer; head: number; count: number }): void {
    if (a.count === 0 || !this.pipeline) return;
    const bind = this.ctx.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.ctx.uniform([['u32', a.head], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', 0]]) },
        { binding: 1, resource: { buffer: a.ring.buffer } },
      ],
    });
    const pass = enc.beginComputePass({ label: 'derived' });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(ceilDiv(a.count, 256));
    pass.end();
  }
}
