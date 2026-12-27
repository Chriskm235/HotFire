import code from '../shaders/fft.wgsl?raw';
import { ceilDiv, type GpuContext, type RingBuffer } from '../context';

/** Periodic Hann window, computed in float64: w[i] = 0.5 − 0.5·cos(2πi/N). */
export function hannWindow(N: number): Float64Array {
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  return w;
}

/**
 * Amplitude spectrum + dominant peak of one ring-buffer channel. See fft.wgsl.
 * Outputs: `amp` (N/2 + 1 floats) and `peak` ({bin: u32, amplitude: f32, hz: f32, pad}, 16 bytes).
 */
export class FftKernel {
  readonly amp: GPUBuffer;
  readonly peak: GPUBuffer;
  private readonly load: GPUComputePipeline;
  private readonly stage: GPUComputePipeline;
  private readonly magnitude: GPUComputePipeline;
  private readonly peakPipeline: GPUComputePipeline;
  private readonly buffers: [GPUBuffer, GPUBuffer];
  private readonly twiddle: GPUBuffer;
  private readonly windows: Record<'hann' | 'rect', { buffer: GPUBuffer; sum: number }>;

  constructor(private readonly ctx: GpuContext, readonly N: number, readonly sampleRate: number) {
    if (!Number.isInteger(Math.log2(N)) || N < 2) throw new Error('FFT size must be a power of two ≥ 2');
    this.load = ctx.computePipeline('fft', code, 'load');
    this.stage = ctx.computePipeline('fft', code, 'stage');
    this.magnitude = ctx.computePipeline('fft', code, 'magnitude');
    this.peakPipeline = ctx.computePipeline('fft', code, 'peak');

    this.buffers = [ctx.storage('fft-a', N * 8), ctx.storage('fft-b', N * 8)];
    this.amp = ctx.storage('fft-amp', (N / 2 + 1) * 4);
    this.peak = ctx.storage('fft-peak', 16);

    // Twiddles W_N^k = exp(−2πi·k/N), k < N/2, in float64 then rounded once to f32.
    const tw = new Float32Array(N);
    for (let k = 0; k < N / 2; k++) {
      tw[2 * k] = Math.cos((-2 * Math.PI * k) / N);
      tw[2 * k + 1] = Math.sin((-2 * Math.PI * k) / N);
    }
    this.twiddle = ctx.upload('fft-twiddle', tw);

    const hann = hannWindow(N);
    this.windows = {
      hann: { buffer: ctx.upload('fft-window-hann', Float32Array.from(hann)), sum: hann.reduce((a, b) => a + b, 0) },
      rect: { buffer: ctx.upload('fft-window-rect', new Float32Array(N).fill(1)), sum: N },
    };
  }

  encode(enc: GPUCommandEncoder, a: { ring: RingBuffer; channel: number; start: number; window: 'hann' | 'rect' }): void {
    const { device } = this.ctx;
    const N = this.N;
    const win = this.windows[a.window];
    const params = (n: number, s: number) =>
      this.ctx.uniform([['u32', a.start], ['u32', a.ring.capacity - 1], ['u32', a.channel], ['u32', N], ['u32', n], ['u32', s], ['f32', this.sampleRate], ['f32', win.sum]]);

    const pass = enc.beginComputePass({ label: 'fft' });

    // load → buffers[0]
    pass.setPipeline(this.load);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.load.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: params(N, 1) },
        { binding: 1, resource: { buffer: a.ring.buffer } },
        { binding: 2, resource: { buffer: win.buffer } },
        { binding: 5, resource: { buffer: this.buffers[0] } },
      ],
    }));
    pass.dispatchWorkgroups(ceilDiv(N, 256));

    // log2(N) Stockham stages, ping-ponging between the two buffers
    let src = 0;
    pass.setPipeline(this.stage);
    for (let n = N, s = 1; n > 1; n /= 2, s *= 2) {
      pass.setBindGroup(0, device.createBindGroup({
        layout: this.stage.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: params(n, s) },
          { binding: 3, resource: { buffer: this.twiddle } },
          { binding: 4, resource: { buffer: this.buffers[src] } },
          { binding: 5, resource: { buffer: this.buffers[1 - src] } },
        ],
      }));
      pass.dispatchWorkgroups(ceilDiv(N / 2, 256));
      src = 1 - src;
    }

    // magnitude: spectrum is in buffers[src]
    pass.setPipeline(this.magnitude);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.magnitude.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: params(N, 1) },
        { binding: 4, resource: { buffer: this.buffers[src] } },
        { binding: 6, resource: { buffer: this.amp } },
      ],
    }));
    pass.dispatchWorkgroups(ceilDiv(N / 2 + 1, 256));

    pass.setPipeline(this.peakPipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: this.peakPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: params(N, 1) },
        { binding: 6, resource: { buffer: this.amp } },
        { binding: 7, resource: { buffer: this.peak } },
      ],
    }));
    pass.dispatchWorkgroups(1);
    pass.end();
  }
}
