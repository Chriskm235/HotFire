/**
 * TelemetryEngine: owns the GPU ring buffer and runs the compute kernels each frame.
 *
 *   raw ADC counts ──calibrate──▶ ring (EU) ──derived──▶ ring (O/F, Isp, c*)
 *                                   │
 *                                   ├──stats──▶ finalize ──▶ window results (all channels)
 *                                   ├──stats──▶ finalize ──▶ "now" results  (last 50 ms)
 *                                   ├──decimate─▶ min/max envelope ──▶ finalize:probe (hover)
 *                                   └──fft──────▶ vibration spectrum + peak (Hz)
 *
 * About 2.4 KB of finished, display-ready numbers comes back to the CPU per frame.
 * The CPU only formats them as text. Charts draw straight from GPU buffers.
 */
import { CHANNELS, CH, NUM_CH, NUM_RAW, ENGINE } from '../config/channels';
import { createRing, GpuContext, type RingBuffer } from './context';
import { CalibrateKernel } from './kernels/calibrate';
import { DerivedKernel } from './kernels/derived';
import { STATS_BYTES, StatsKernel } from './kernels/stats';
import { decodeFinal, decodeProbe, FINAL_BYTES, FinalizeKernel, PROBE_BYTES, type ProbeResult, type WindowStats } from './kernels/finalize';
import { DecimateKernel, MAX_BUCKETS } from './kernels/decimate';
import { FftKernel } from './kernels/fft';

export interface EngineOptions {
  sampleRate: number;
  /** Ring capacity per channel (power of two). */
  capacity: number;
  /** Largest chunk ingested at once, samples per channel. */
  maxChunk: number;
  fftSize: number;
}

export interface Readout {
  window: WindowStats[];
  now: WindowStats[];
  peak: { bin: number; amplitude: number; hz: number };
  /** Hover tooltip for the column under the mouse, if a probe was requested. */
  probe: (ProbeResult & { channel: number; position: number }) | null;
}

/** Readback layout, bytes. */
const RB = {
  window: 0,
  now: NUM_CH * FINAL_BYTES,
  peak: 2 * NUM_CH * FINAL_BYTES,
  probe: 2 * NUM_CH * FINAL_BYTES + 16,
  end: 2 * NUM_CH * FINAL_BYTES + 16 + PROBE_BYTES,
};

export class TelemetryEngine {
  readonly ring: RingBuffer;
  readonly limits: GPUBuffer;
  readonly minHalfSpan: GPUBuffer;
  readonly windowStats: GPUBuffer;
  readonly nowStats: GPUBuffer;
  /** Display-ready window results; the strip charts read their axes and redlines from here. */
  readonly windowFinal: GPUBuffer;
  readonly nowFinal: GPUBuffer;
  private readonly probeOut: GPUBuffer;
  readonly envelope: GPUBuffer;
  readonly fft: FftKernel;

  /** Ring slot that receives the next sample. */
  head = 0;
  /** Valid samples in the ring (≤ capacity). */
  filled = 0;
  totalSamples = 0;
  buckets = 1024;
  windowCount = 0;

  private readonly coeffs: GPUBuffer;
  private readonly raw: GPUBuffer;
  private readonly calibrate: CalibrateKernel;
  private readonly derived: DerivedKernel;
  private readonly stats: StatsKernel;
  private readonly decimate: DecimateKernel;
  private readonly finalize: FinalizeKernel;
  private readonly readback: GPUBuffer;
  private readbackBusy = false;
  private readbackQueued = false;
  latest: Readout | null = null;
  /** Hover tooltip request: channel, and mouse position across the chart (0 = left edge, 1 = right edge). */
  probe: { channel: number; position: number } | null = null;
  private probeSent: { channel: number; position: number } | null = null;

  constructor(readonly ctx: GpuContext, readonly opts: EngineOptions) {
    this.ring = createRing(ctx, NUM_CH, opts.capacity);
    this.coeffs = ctx.upload('cal-coeffs', Float32Array.from(CHANNELS.slice(0, NUM_RAW).flatMap((c) => c.cal)));
    this.limits = ctx.upload(
      'limits',
      Float32Array.from(CHANNELS.flatMap((c) => [Math.max(c.limits.lo, -3e38), Math.min(c.limits.hi, 3e38)])),
    );
    this.raw = ctx.storage('raw-chunk', NUM_RAW * opts.maxChunk * 4);
    this.minHalfSpan = ctx.upload('min-half-span', Float32Array.from(CHANNELS.map((c) => c.minHalfSpan)));
    this.windowStats = ctx.storage('window-stats', NUM_CH * STATS_BYTES);
    this.nowStats = ctx.storage('now-stats', NUM_CH * STATS_BYTES);
    this.windowFinal = ctx.storage('window-final', NUM_CH * FINAL_BYTES);
    this.nowFinal = ctx.storage('now-final', NUM_CH * FINAL_BYTES);
    this.probeOut = ctx.storage('probe', PROBE_BYTES);
    this.envelope = ctx.storage('envelope', NUM_CH * MAX_BUCKETS * 8);

    this.calibrate = new CalibrateKernel(ctx);
    this.derived = new DerivedKernel(ctx, ENGINE);
    this.stats = new StatsKernel(ctx);
    this.stats.reserve(NUM_CH, opts.capacity);
    this.decimate = new DecimateKernel(ctx);
    this.finalize = new FinalizeKernel(ctx);
    this.fft = new FftKernel(ctx, opts.fftSize, opts.sampleRate);

    this.readback = ctx.device.createBuffer({
      label: 'readback',
      size: RB.end,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
  }

  /** Upload one chunk of raw counts (channel-major, `count` per channel) and calibrate it on the GPU. */
  ingest(enc: GPUCommandEncoder, raw: Uint32Array, count: number): void {
    if (count === 0) return;
    if (count > this.opts.maxChunk) throw new Error(`chunk of ${count} exceeds maxChunk ${this.opts.maxChunk}`);
    this.ctx.device.queue.writeBuffer(this.raw, 0, raw.buffer, raw.byteOffset, NUM_RAW * count * 4);
    this.calibrate.encode(enc, { raw: this.raw, rawStride: count, coeffs: this.coeffs, ring: this.ring, head: this.head, count, channels: NUM_RAW });
    this.derived.encode(enc, { ring: this.ring, head: this.head, count });
    this.head = (this.head + count) & (this.opts.capacity - 1);
    this.filled = Math.min(this.opts.capacity, this.filled + count);
    this.totalSamples += count;
  }

  /** Ring slot of the first sample of the most recent `count` samples. */
  startOf(count: number): number {
    return (this.head - count) & (this.opts.capacity - 1);
  }

  /** Reduce the last `windowSamples` samples: stats, "now" stats, plot envelope and spectrum. */
  analyze(enc: GPUCommandEncoder, windowSamples: number, nowSamples: number, buckets: number): void {
    const count = Math.min(windowSamples, this.filled);
    const nowCount = Math.min(nowSamples, this.filled);
    this.windowCount = count;
    this.buckets = Math.max(1, Math.min(MAX_BUCKETS, Math.round(buckets)));
    const fs = this.opts.sampleRate;

    this.stats.encode(enc, { ring: this.ring, limits: this.limits, start: this.startOf(count), count, channels: NUM_CH, out: this.windowStats });
    this.stats.encode(enc, { ring: this.ring, limits: this.limits, start: this.startOf(nowCount), count: nowCount, channels: NUM_CH, out: this.nowStats });
    this.finalize.encode(enc, { stats: this.windowStats, limits: this.limits, minHalfSpan: this.minHalfSpan, channels: NUM_CH, sampleRate: fs, out: this.windowFinal });
    this.finalize.encode(enc, { stats: this.nowStats, limits: this.limits, minHalfSpan: this.minHalfSpan, channels: NUM_CH, sampleRate: fs, out: this.nowFinal });
    this.decimate.encode(enc, { ring: this.ring, start: this.startOf(count), count, channels: NUM_CH, buckets: this.buckets, out: this.envelope });
    this.fft.encode(enc, { ring: this.ring, channel: CH.ACC_X, start: this.startOf(this.opts.fftSize), window: 'hann' });
    if (this.probe) {
      this.finalize.encodeProbe(enc, { stats: this.windowStats, envelope: this.envelope, channel: this.probe.channel, position: this.probe.position, buckets: this.buckets, sampleRate: fs, out: this.probeOut });
    }

    if (!this.readbackBusy) {
      enc.copyBufferToBuffer(this.windowFinal, 0, this.readback, RB.window, NUM_CH * FINAL_BYTES);
      enc.copyBufferToBuffer(this.nowFinal, 0, this.readback, RB.now, NUM_CH * FINAL_BYTES);
      enc.copyBufferToBuffer(this.fft.peak, 0, this.readback, RB.peak, 16);
      this.probeSent = this.probe ? { ...this.probe } : null;
      if (this.probeSent) enc.copyBufferToBuffer(this.probeOut, 0, this.readback, RB.probe, PROBE_BYTES);
      this.readbackQueued = true;
    }
  }

  /** Call after submitting the encoder passed to analyze(). Resolves when the readout is decoded. */
  async afterSubmit(): Promise<void> {
    if (!this.readbackQueued) return;
    this.readbackQueued = false;
    this.readbackBusy = true;
    try {
      await this.readback.mapAsync(GPUMapMode.READ);
      const data = this.readback.getMappedRange().slice(0);
      this.readback.unmap();
      const peak = new DataView(data, RB.peak, 16);
      this.latest = {
        window: decodeFinal(data, NUM_CH, RB.window),
        now: decodeFinal(data, NUM_CH, RB.now),
        peak: { bin: peak.getUint32(0, true), amplitude: peak.getFloat32(4, true), hz: peak.getFloat32(8, true) },
        probe: this.probeSent ? { ...this.probeSent, ...decodeProbe(data, RB.probe) } : null,
      };
    } finally {
      this.readbackBusy = false;
    }
  }
}
