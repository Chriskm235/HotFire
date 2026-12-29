/**
 * Test-facing wrappers: take plain JS arrays, run the real production kernels on
 * the GPU, and hand plain JS values back. Tests read like math, not like WebGPU.
 */
import { createRing, GpuContext, type RingBuffer } from '../hotfire/gpu/context';
import { CalibrateKernel } from '../hotfire/gpu/kernels/calibrate';
import { DerivedKernel } from '../hotfire/gpu/kernels/derived';
import { STATS_BYTES, StatsKernel } from '../hotfire/gpu/kernels/stats';
import { decodeFinal, decodeProbe, FINAL_BYTES, FinalizeKernel, PROBE_BYTES, type ProbeResult, type WindowStats } from '../hotfire/gpu/kernels/finalize';
import { DecimateKernel } from '../hotfire/gpu/kernels/decimate';
import { FftKernel } from '../hotfire/gpu/kernels/fft';
import { BIPROP, CH, NUM_CH, type Calibration } from '../shared/channels';
import type { ChannelSet } from '../shared/spec/channel-set';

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
  private readonly finalizeK: FinalizeKernel;
  private readonly fftKernels = new Map<string, FftKernel>();
  private readonly derivedBySet = new Map<ChannelSet, DerivedKernel>();

  constructor(readonly device: GPUDevice, readonly description: string) {
    this.ctx = new GpuContext(device);
    this.calibrateK = new CalibrateKernel(this.ctx);
    this.derivedK = new DerivedKernel(this.ctx, BIPROP);
    this.statsK = new StatsKernel(this.ctx);
    this.decimateK = new DecimateKernel(this.ctx);
    this.finalizeK = new FinalizeKernel(this.ctx);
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
    const rawBuf = this.ctx.upload('raw', Float32Array.from(raw.flat()));
    const coeffs = this.ctx.upload('coeffs', Float32Array.from(cals.flat()));
    const enc = this.device.createCommandEncoder();
    this.calibrateK.encode(enc, { raw: rawBuf, rawStride: count, coeffs, ring, head: opts.head ?? 0, count, channels: raw.length });
    this.ctx.submit(enc);
    return this.readRing(ring);
  }

  /**
   * Run the biprop spec's generated derived shader on rows of (Pc psia, thrust N, ox g/s, fuel g/s).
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

  /**
   * Run any spec's generated derived shader. `sensors[k]` holds the samples of the spec's sensor k
   * (the order of spec.sensors). Returns every channel's values, sample by sample.
   */
  async derivedFor(set: ChannelSet, sensors: ArrayLike<number>[], opts: { capacity?: number; head?: number } = {}): Promise<Float32Array[]> {
    const count = sensors[0].length;
    const capacity = opts.capacity ?? nextPow2(count);
    const head = opts.head ?? 0;
    let k = this.derivedBySet.get(set);
    if (!k) this.derivedBySet.set(set, (k = new DerivedKernel(this.ctx, set)));
    const channels = Array.from({ length: set.numCh }, (_, ch) => (ch < set.numRaw ? sensors[ch] : new Float32Array(count)));
    const { ring } = this.makeRing(channels, { capacity, start: head });
    const enc = this.device.createCommandEncoder();
    k.encode(enc, { ring, head, count });
    this.ctx.submit(enc);
    const out = await this.readRing(ring);
    return out.map((c) => Float32Array.from({ length: count }, (_, i) => c[(head + i) & (capacity - 1)]));
  }

  /** Run stats.wgsl, then finalize.wgsl, on several channels at once. */
  async statsMulti(
    channels: ArrayLike<number>[],
    opts: RingLayout & { limits?: Array<[number, number]>; count?: number; minHalfSpan?: number[]; sampleRate?: number } = {},
  ): Promise<WindowStats[]> {
    const { ring, start } = this.makeRing(channels, opts);
    const lim = new Float32Array(channels.length * 2);
    channels.forEach((_, ch) => {
      const [lo, hi] = opts.limits?.[ch] ?? [-Infinity, Infinity];
      lim[ch * 2] = Math.max(lo, -3e38);
      lim[ch * 2 + 1] = Math.min(hi, 3e38);
    });
    const limits = this.ctx.upload('limits', lim);
    const stats = this.ctx.storage('stats-out', channels.length * STATS_BYTES);
    const out = this.ctx.storage('final-out', channels.length * FINAL_BYTES);
    const minHalfSpan = this.ctx.upload('min-half-span', Float32Array.from(channels.map((_, ch) => opts.minHalfSpan?.[ch] ?? 0)));
    const enc = this.device.createCommandEncoder();
    this.statsK.encode(enc, { ring, limits, start, count: opts.count ?? channels[0].length, channels: channels.length, out: stats });
    this.finalizeK.encode(enc, { stats, limits, minHalfSpan, channels: channels.length, sampleRate: opts.sampleRate ?? 1, out });
    this.ctx.submit(enc);
    return decodeFinal(await this.ctx.read(out, channels.length * FINAL_BYTES), channels.length);
  }

  /** Run stats.wgsl on one channel. */
  async stats(samples: ArrayLike<number>, opts: RingLayout & { lo?: number; hi?: number; minHalfSpan?: number; sampleRate?: number } = {}): Promise<WindowStats> {
    const [s] = await this.statsMulti([samples], { ...opts, limits: [[opts.lo ?? -Infinity, opts.hi ?? Infinity]], minHalfSpan: [opts.minHalfSpan ?? 0] });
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
    opts: RingLayout & { sampleRate?: number } = {},
  ): Promise<{ amp: Float32Array; peak: { bin: number; amplitude: number; hz: number } }> {
    const N = samples.length;
    const fs = opts.sampleRate ?? 20_000;
    const key = `${N}@${fs}`;
    let k = this.fftKernels.get(key);
    if (!k) {
      k = new FftKernel(this.ctx, N, fs);
      this.fftKernels.set(key, k);
    }
    const { ring, start } = this.makeRing([samples], opts);
    const enc = this.device.createCommandEncoder();
    k.encode(enc, { ring, channel: 0, start, window });
    this.ctx.submit(enc);
    const amp = new Float32Array(await this.ctx.read(k.amp, (N / 2 + 1) * 4));
    const pk = await this.ctx.read(k.peak, 16);
    return { amp, peak: { bin: new Uint32Array(pk)[0], amplitude: new Float32Array(pk)[1], hz: new Float32Array(pk)[2] } };
  }

  /**
   * Run finalize.wgsl directly on hand-written reduction states (the Stats struct
   * that stats.wgsl produces), so each formula can be checked in isolation.
   */
  async finalize(
    states: RawStats[],
    opts: { limits?: Array<[number, number]>; minHalfSpan?: number[]; sampleRate?: number } = {},
  ): Promise<WindowStats[]> {
    const stats = this.uploadStats(states);
    const n = states.length;
    const limits = this.ctx.upload('limits', Float32Array.from(states.flatMap((_, ch) => {
      const [lo, hi] = opts.limits?.[ch] ?? [-Infinity, Infinity];
      return [Math.max(lo, -3e38), Math.min(hi, 3e38)];
    })));
    const minHalfSpan = this.ctx.upload('min-half-span', Float32Array.from(states.map((_, ch) => opts.minHalfSpan?.[ch] ?? 0)));
    const out = this.ctx.storage('final-out', n * FINAL_BYTES);
    const enc = this.device.createCommandEncoder();
    this.finalizeK.encode(enc, { stats, limits, minHalfSpan, channels: n, sampleRate: opts.sampleRate ?? 1, out });
    this.ctx.submit(enc);
    return decodeFinal(await this.ctx.read(out, n * FINAL_BYTES), n);
  }

  /** Run the finalize.wgsl hover probe on a hand-written envelope (one channel). */
  async probe(envelope: Array<[number, number]>, windowSamples: number, position: number, sampleRate: number): Promise<ProbeResult> {
    const stats = this.uploadStats([{ n: windowSamples }]);
    const env = this.ctx.upload('envelope', Float32Array.from(envelope.flat()));
    const out = this.ctx.storage('probe', PROBE_BYTES);
    const enc = this.device.createCommandEncoder();
    this.finalizeK.encodeProbe(enc, { stats, envelope: env, channel: 0, position, buckets: envelope.length, sampleRate, out });
    this.ctx.submit(enc);
    return decodeProbe(await this.ctx.read(out, PROBE_BYTES));
  }

  private uploadStats(states: RawStats[]): GPUBuffer {
    const buf = new ArrayBuffer(states.length * STATS_BYTES);
    const u = new Uint32Array(buf);
    const f = new Float32Array(buf);
    states.forEach((s, i) => {
      const o = i * 8;
      u[o] = s.n;
      u[o + 1] = s.exceed ?? 0;
      u[o + 2] = s.firstExceed ?? 0xffffffff;
      f[o + 3] = s.shift ?? 0;
      f[o + 4] = s.mean ?? 0;
      f[o + 5] = s.m2 ?? 0;
      f[o + 6] = s.min ?? 0;
      f[o + 7] = s.max ?? 0;
    });
    return this.ctx.upload('stats', u);
  }
}

/** The reduction state stats.wgsl hands to finalize.wgsl (see the Stats struct). */
export interface RawStats {
  n: number;
  exceed?: number;
  /** Window index of the first exceedance; omit for none. */
  firstExceed?: number;
  /** K: the window's first sample. */
  shift?: number;
  /** Mean of (x − K). */
  mean?: number;
  /** Sum of squared deviations from the mean. */
  m2?: number;
  min?: number;
  max?: number;
}
