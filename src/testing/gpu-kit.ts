/**
 * Test-facing wrappers: take plain JS arrays, run the real production kernels on
 * the GPU, and hand plain JS values back. Tests read like math, not like WebGPU.
 */
import { createRing, GpuContext, type RingBuffer } from '../gpu/context';
import { CalibrateKernel } from '../gpu/kernels/calibrate';
import { DerivedKernel } from '../gpu/kernels/derived';
import { decodeStats, STATS_BYTES, StatsKernel, type WindowStats } from '../gpu/kernels/stats';
import { DecimateKernel } from '../gpu/kernels/decimate';
import { FftKernel } from '../gpu/kernels/fft';
import { CH, NUM_CH, type Calibration } from '../config/channels';

const nextPow2 = (n: number) => 2 ** Math.ceil(Math.log2(Math.max(16, n)));

export interface RingLayout {
  /** Ring capacity per channel (power of two). Default: smallest power of two ≥ data length. */
  capacity?: number;
  /** Ring slot of the first sample. Default 0. Set near the end to force wrap-around. */
  start?: number;
}

export class GpuTestKit {
  readonly ctx: GpuContext;
  private readonly calibrateK: CalibrateKernel;
  private readonly derivedK: DerivedKernel;
  private readonly statsK: StatsKernel;
  private readonly decimateK: DecimateKernel;
  private readonly fftKernels = new Map<number, FftKernel>();

  constructor(readonly device: GPUDevice, readonly description: string) {
    this.ctx = new GpuContext(device);
    this.calibrateK = new CalibrateKernel(this.ctx);
    this.derivedK = new DerivedKernel(this.ctx);
    this.statsK = new StatsKernel(this.ctx);
    this.decimateK = new DecimateKernel(this.ctx);
  }

  /** Put each channel's samples into a fresh ring buffer at slots start, start+1, … (mod capacity). */
  makeRing(channels: ArrayLike<number>[], layout: RingLayout = {}): { ring: RingBuffer; start: number } {
    const len = Math.max(0, ...channels.map((c) => c.length));
    const capacity = layout.capacity ?? nextPow2(len);
    const start = layout.start ?? 0;
    const data = new Float32Array(channels.length * capacity);
    channels.forEach((c, ch) => {
      for (let i = 0; i < c.length; i++) data[ch * capacity + ((start + i) & (capacity - 1))] = c[i];
    });
    const ring = createRing(this.ctx, channels.length, capacity);
    this.device.queue.writeBuffer(ring.buffer, 0, data);
    return { ring, start };
  }

  async readRing(ring: RingBuffer): Promise<Float32Array[]> {
    const all = new Float32Array(await this.ctx.read(ring.buffer, ring.channels * ring.capacity * 4));
    return Array.from({ length: ring.channels }, (_, ch) => all.slice(ch * ring.capacity, (ch + 1) * ring.capacity));
  }

  /**
   * Run calibrate.wgsl. `raw[ch]` are ADC counts for channel ch.
   * Returns the full ring contents per channel (unwritten slots stay 0).
   */
  async calibrate(raw: number[][], cals: Calibration[], opts: { capacity?: number; head?: number } = {}): Promise<Float32Array[]> {
    const count = raw[0].length;
    const capacity = opts.capacity ?? nextPow2(count);
    const ring = createRing(this.ctx, raw.length, capacity);
    const rawBuf = this.ctx.upload('raw', Uint32Array.from(raw.flat()));
    const coeffs = this.ctx.upload('coeffs', Float32Array.from(cals.flat()));
    const enc = this.device.createCommandEncoder();
    this.calibrateK.encode(enc, { raw: rawBuf, rawStride: count, coeffs, ring, head: opts.head ?? 0, count, channels: raw.length });
    this.ctx.submit(enc);
    return this.readRing(ring);
  }

  /**
   * Run derived.wgsl on rows of (Pc psia, thrust N, ox g/s, fuel g/s).
   * Uses the production 19-channel layout.
   */
  async derived(
    rows: { pc: number; thrust: number; ox: number; fu: number }[],
    opts: { capacity?: number; head?: number } = {},
  ): Promise<{ of: number; isp: number; cstar: number }[]> {
    const capacity = opts.capacity ?? nextPow2(rows.length);
    const head = opts.head ?? 0;
    const channels: number[][] = Array.from({ length: NUM_CH }, () => new Array(rows.length).fill(0));
    rows.forEach((r, i) => {
      channels[CH.PC][i] = r.pc;
      channels[CH.THRUST][i] = r.thrust;
      channels[CH.MDOT_OX][i] = r.ox;
      channels[CH.MDOT_FU][i] = r.fu;
    });
    const { ring } = this.makeRing(channels, { capacity, start: head });
    const enc = this.device.createCommandEncoder();
    this.derivedK.encode(enc, { ring, head, count: rows.length });
    this.ctx.submit(enc);
    const out = await this.readRing(ring);
    const slot = (i: number) => (head + i) & (capacity - 1);
    return rows.map((_, i) => ({ of: out[CH.OF][slot(i)], isp: out[CH.ISP][slot(i)], cstar: out[CH.CSTAR][slot(i)] }));
  }

  /** Run stats.wgsl on several channels at once. */
  async statsMulti(
    channels: ArrayLike<number>[],
    opts: RingLayout & { limits?: Array<[number, number]>; count?: number } = {},
  ): Promise<WindowStats[]> {
    const { ring, start } = this.makeRing(channels, opts);
    const lim = new Float32Array(channels.length * 2);
    channels.forEach((_, ch) => {
      const [lo, hi] = opts.limits?.[ch] ?? [-Infinity, Infinity];
      lim[ch * 2] = Math.max(lo, -3e38);
      lim[ch * 2 + 1] = Math.min(hi, 3e38);
    });
    const limits = this.ctx.upload('limits', lim);
    const out = this.ctx.storage('stats-out', channels.length * STATS_BYTES);
    const enc = this.device.createCommandEncoder();
    this.statsK.encode(enc, { ring, limits, start, count: opts.count ?? channels[0].length, channels: channels.length, out });
    this.ctx.submit(enc);
    return decodeStats(await this.ctx.read(out, channels.length * STATS_BYTES), channels.length);
  }

  /** Run stats.wgsl on one channel. */
  async stats(samples: ArrayLike<number>, opts: RingLayout & { lo?: number; hi?: number } = {}): Promise<WindowStats> {
    const [s] = await this.statsMulti([samples], { ...opts, limits: [[opts.lo ?? -Infinity, opts.hi ?? Infinity]] });
    return s;
  }

  /** Run decimate.wgsl. Returns (min, max) per bucket; empty buckets come back as min > max. */
  async decimate(samples: ArrayLike<number>, buckets: number, opts: RingLayout = {}): Promise<Array<[number, number]>> {
    const { ring, start } = this.makeRing([samples], opts);
    const out = this.ctx.storage('envelope', buckets * 8);
    const enc = this.device.createCommandEncoder();
    this.decimateK.encode(enc, { ring, start, count: samples.length, channels: 1, buckets, out });
    this.ctx.submit(enc);
    const f = new Float32Array(await this.ctx.read(out, buckets * 8));
    return Array.from({ length: buckets }, (_, b) => [f[2 * b], f[2 * b + 1]] as [number, number]);
  }

  /** Run fft.wgsl on `samples` (length = FFT size). */
  async spectrum(
    samples: ArrayLike<number>,
    window: 'hann' | 'rect',
    opts: RingLayout = {},
  ): Promise<{ amp: Float32Array; peak: { bin: number; amplitude: number } }> {
    const N = samples.length;
    let k = this.fftKernels.get(N);
    if (!k) {
      k = new FftKernel(this.ctx, N);
      this.fftKernels.set(N, k);
    }
    const { ring, start } = this.makeRing([samples], opts);
    const enc = this.device.createCommandEncoder();
    k.encode(enc, { ring, channel: 0, start, window });
    this.ctx.submit(enc);
    const amp = new Float32Array(await this.ctx.read(k.amp, (N / 2 + 1) * 4));
    const pk = await this.ctx.read(k.peak, 8);
    return { amp, peak: { bin: new Uint32Array(pk)[0], amplitude: new Float32Array(pk)[1] } };
  }
}
