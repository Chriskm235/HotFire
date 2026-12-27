/**
 * Strip-chart and spectrum rendering. Each chart is its own <canvas> sharing one
 * GPUDevice; vertex shaders read the envelope / stats / spectrum buffers directly.
 */
import code from './shaders/render.wgsl?raw';
import type { GpuContext } from './context';
import type { WindowStats } from './kernels/stats';

export interface ChartSpec {
  canvas: HTMLCanvasElement;
  channel: number;
  color: [number, number, number];
  minHalfSpan: number;
  limits: { lo: number; hi: number };
}

/** CPU twin of yRange() in render.wgsl, used to label the axes. */
export function yRange(s: WindowStats | undefined, minHalfSpan: number): [number, number] {
  if (!s || s.n === 0) return [-1, 1];
  const c = 0.5 * (s.min + s.max);
  const h = Math.max(0.5 * (s.max - s.min), minHalfSpan) * 1.1;
  return [c - h, c + h];
}

export class ChartRenderer {
  private readonly envelopePipeline: GPURenderPipeline;
  private readonly limitPipeline: GPURenderPipeline;
  private readonly spectrumPipeline: GPURenderPipeline;
  private readonly contexts = new Map<HTMLCanvasElement, GPUCanvasContext>();

  constructor(private readonly ctx: GpuContext, private readonly format: GPUTextureFormat) {
    const { device } = ctx;
    const module = device.createShaderModule({ label: 'render', code });
    const blend: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    };
    const make = (vs: string, fs: string) =>
      device.createRenderPipeline({
        label: vs,
        layout: 'auto',
        vertex: { module, entryPoint: vs },
        fragment: { module, entryPoint: fs, targets: [{ format, blend }] },
        primitive: { topology: 'triangle-list' },
      });
    this.envelopePipeline = make('envelopeVS', 'solidFS');
    this.limitPipeline = make('limitVS', 'dashedFS');
    this.spectrumPipeline = make('spectrumVS', 'solidFS');
  }

  private context(canvas: HTMLCanvasElement): GPUCanvasContext {
    let c = this.contexts.get(canvas);
    if (!c) {
      c = canvas.getContext('webgpu')!;
      c.configure({ device: this.ctx.device, format: this.format, alphaMode: 'premultiplied' });
      this.contexts.set(canvas, c);
    }
    return c;
  }

  private pass(enc: GPUCommandEncoder, canvas: HTMLCanvasElement): GPURenderPassEncoder {
    return enc.beginRenderPass({
      colorAttachments: [{ view: this.context(canvas).getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    });
  }

  drawStrip(enc: GPUCommandEncoder, chart: ChartSpec, envelope: GPUBuffer, stats: GPUBuffer, buckets: number): void {
    const { device } = this.ctx;
    const lim = (x: number) => (Number.isFinite(x) ? x : x > 0 ? 3e38 : -3e38);
    const view = this.ctx.uniform([
      ['u32', chart.channel], ['u32', buckets], ['f32', chart.canvas.height], ['f32', chart.minHalfSpan],
      ['f32', chart.color[0]], ['f32', chart.color[1]], ['f32', chart.color[2]], ['f32', 1],
      ['f32', lim(chart.limits.lo)], ['f32', lim(chart.limits.hi)], ['f32', 1.5 * devicePixelRatio], ['f32', 0],
    ]);
    const pass = this.pass(enc, chart.canvas);
    pass.setPipeline(this.envelopePipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.envelopePipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: view }, { binding: 1, resource: { buffer: envelope } }, { binding: 2, resource: { buffer: stats } }],
    }));
    pass.draw(6, buckets);
    pass.setPipeline(this.limitPipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.limitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: view }, { binding: 2, resource: { buffer: stats } }],
    }));
    pass.draw(6, 2);
    pass.end();
  }

  drawSpectrum(enc: GPUCommandEncoder, canvas: HTMLCanvasElement, amp: GPUBuffer, bins: number, dbRange: [number, number], color: [number, number, number]): void {
    const pass = this.pass(enc, canvas);
    pass.setPipeline(this.spectrumPipeline);
    pass.setBindGroup(0, this.ctx.device.createBindGroup({
      layout: this.spectrumPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.ctx.uniform([['u32', bins], ['f32', dbRange[0]], ['f32', dbRange[1]], ['f32', 0], ['f32', color[0]], ['f32', color[1]], ['f32', color[2]], ['f32', 1]]) },
        { binding: 1, resource: { buffer: amp } },
      ],
    }));
    pass.draw(6, bins);
    pass.end();
  }
}
