/**
 * Strip-chart and spectrum rendering. Each chart is its own <canvas> sharing one
 * GPUDevice; vertex shaders read the envelope / finalized results / spectrum buffers directly.
 */
import code from './shaders/render.wgsl?raw';
import type { GpuContext } from './context';

export interface ChartSpec {
  canvas: HTMLCanvasElement;
  channel: number;
  color: [number, number, number];
}

export class ChartRenderer {
  private readonly envelopePipeline: GPURenderPipeline;
  private readonly limitPipeline: GPURenderPipeline;
  private readonly spectrumPipeline: GPURenderPipeline;
  private readonly markPipeline: GPURenderPipeline;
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
    this.markPipeline = make('markVS', 'solidFS');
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

  /**
   * Let go of canvases that have left the page (e.g. the inspector's charts after it shows
   * another part). A configured canvas context holds GPU textures, and this map would
   * otherwise keep every one alive for good.
   */
  prune(): number {
    let n = 0;
    for (const [canvas, c] of this.contexts) {
      if (canvas.isConnected) continue;
      c.unconfigure();
      this.contexts.delete(canvas);
      n++;
    }
    return n;
  }

  /** Canvases with a live GPU context (for leak checks). */
  get liveContexts(): number {
    return this.contexts.size;
  }

  private pass(enc: GPUCommandEncoder, canvas: HTMLCanvasElement): GPURenderPassEncoder {
    return enc.beginRenderPass({
      colorAttachments: [{ view: this.context(canvas).getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    });
  }

  /** @param results  display-ready Final structs from FinalizeKernel (axis range, redline positions) */
  drawStrip(enc: GPUCommandEncoder, chart: ChartSpec, envelope: GPUBuffer, results: GPUBuffer, buckets: number): void {
    const { device } = this.ctx;
    const view = this.ctx.uniform([
      ['u32', chart.channel], ['u32', buckets], ['f32', chart.canvas.height], ['f32', devicePixelRatio],
      ['f32', chart.color[0]], ['f32', chart.color[1]], ['f32', chart.color[2]], ['f32', 1],
    ]);
    const pass = this.pass(enc, chart.canvas);
    pass.setPipeline(this.envelopePipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.envelopePipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: view }, { binding: 1, resource: { buffer: envelope } }, { binding: 2, resource: { buffer: results } }],
    }));
    pass.draw(6, buckets);
    pass.setPipeline(this.limitPipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.limitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: view }, { binding: 2, resource: { buffer: results } }],
    }));
    pass.draw(6, 2);
    pass.end();
  }

  /**
   * The timeline overview: firing periods as faint bands, one channel's trace over the whole
   * run, and red marks (a band along the top) wherever a channel in `alarmMask` (bit per channel)
   * went over a redline. Everything is read from the overview buffers the GPU filled.
   */
  drawOverview(
    enc: GPUCommandEncoder,
    a: {
      canvas: HTMLCanvasElement; envelope: GPUBuffer; exceed: GPUBuffer; results: GPUBuffer; columns: number; channels: number;
      trace: { channel: number; color: [number, number, number] } | null;
      firing: { channel: number; threshold: number; color: [number, number, number] } | null;
      alarmMask: number; alarmColor: [number, number, number];
    },
  ): void {
    const { device } = this.ctx;
    const pass = this.pass(enc, a.canvas);
    const mark = (mode: number, channel: number, threshold: number, y0: number, y1: number, color: [number, number, number], alpha: number, minWidth = 0) => {
      pass.setPipeline(this.markPipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout: this.markPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.ctx.uniform([['u32', a.columns], ['u32', mode], ['u32', channel], ['u32', a.alarmMask], ['f32', threshold], ['f32', y0], ['f32', y1], ['u32', a.channels], ['f32', color[0]], ['f32', color[1]], ['f32', color[2]], ['f32', alpha], ['f32', minWidth], ['f32', 0], ['f32', 0], ['f32', 0]]) },
          { binding: 1, resource: { buffer: a.envelope } },
          { binding: 3, resource: { buffer: a.exceed } },
        ],
      }));
      pass.draw(6, a.columns);
    };
    if (a.firing) mark(1, a.firing.channel, a.firing.threshold, 0, 1, a.firing.color, 0.16);
    if (a.trace) {
      const view = this.ctx.uniform([
        ['u32', a.trace.channel], ['u32', a.columns], ['f32', a.canvas.height], ['f32', devicePixelRatio],
        ['f32', a.trace.color[0]], ['f32', a.trace.color[1]], ['f32', a.trace.color[2]], ['f32', 1],
      ]);
      pass.setPipeline(this.envelopePipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout: this.envelopePipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: view }, { binding: 1, resource: { buffer: a.envelope } }, { binding: 2, resource: { buffer: a.results } }],
      }));
      pass.draw(6, a.columns);
    }
    if (a.alarmMask) {
      const w = (2 * 3 * devicePixelRatio) / a.canvas.width; // at least 3 CSS px
      mark(0, 0, 0, 0, 1, a.alarmColor, 0.14, w); // faint tint over the whole column …
      mark(0, 0, 0, 0.8, 1, a.alarmColor, 1, w); // … and a solid band along the top
    }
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
