import code from '../shaders/derived.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';
import { CH, ENGINE } from '../../../shared/channels';

export interface EngineConstants {
  throatArea_m2: number;
  minFlow_gps: number;
  g0: number;
  psiToPa: number;
}

/** Per-sample O/F, Isp and c* from calibrated channels. See derived.wgsl. */
export class DerivedKernel {
  private readonly pipeline: GPUComputePipeline;

  constructor(private readonly ctx: GpuContext, private readonly engine: EngineConstants = ENGINE) {
    this.pipeline = ctx.computePipeline('derived', code, 'main', {
      CH_PC: CH.PC,
      CH_THRUST: CH.THRUST,
      CH_MDOT_OX: CH.MDOT_OX,
      CH_MDOT_FU: CH.MDOT_FU,
      CH_OF: CH.OF,
      CH_ISP: CH.ISP,
      CH_CSTAR: CH.CSTAR,
    });
  }

  encode(enc: GPUCommandEncoder, a: { ring: RingBuffer; head: number; count: number }): void {
    if (a.count === 0) return;
    const e = this.engine;
    const bind = this.ctx.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        {
          binding: 0,
          resource: this.ctx.uniform([
            ['u32', a.head], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', 0],
            ['f32', e.throatArea_m2], ['f32', e.minFlow_gps], ['f32', e.g0], ['f32', e.psiToPa],
          ]),
        },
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
