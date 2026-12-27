import code from '../shaders/calibrate.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';

/** Raw ADC counts → engineering units, written at the ring-buffer head. See calibrate.wgsl. */
export class CalibrateKernel {
  private readonly pipeline: GPUComputePipeline;

  constructor(private readonly ctx: GpuContext) {
    this.pipeline = ctx.computePipeline('calibrate', code, 'main');
  }

  encode(
    enc: GPUCommandEncoder,
    a: { raw: GPUBuffer; rawStride: number; coeffs: GPUBuffer; ring: RingBuffer; head: number; count: number; channels: number },
  ): void {
    if (a.count === 0) return;
    const bind = this.ctx.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.ctx.uniform([['u32', a.head], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', a.rawStride]]) },
        { binding: 1, resource: { buffer: a.raw } },
        { binding: 2, resource: { buffer: a.coeffs } },
        { binding: 3, resource: { buffer: a.ring.buffer } },
      ],
    });
    const pass = enc.beginComputePass({ label: 'calibrate' });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(ceilDiv(a.count, 256), a.channels);
    pass.end();
  }
}
