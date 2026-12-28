/**
 * TelemetryEngine: owns the GPU ring buffer and runs the compute kernels each frame.
 *
 *   raw values ────calibrate──▶ ring (EU) ──derived──▶ ring (O/F, Isp, c*)
 *                                   │
 *                                   ├──stats──▶ finalize ──▶ window results (all channels)
 *                                   ├──stats──▶ finalize ──▶ "now" results  (last 50 ms)
 *                                   ├──decimate─▶ min/max envelope ──▶ finalize:probe (hover)
 *                                   ├──fft──────▶ vibration spectrum + peak (Hz)
 *                                   └──history──▶ block summaries of the whole run (timeline)
 *
 * analyze() can look at any point of the run (the timeline's playhead). While the window is
 * still in the ring it uses the full-rate samples; older windows are rebuilt from the
 * block summaries, which give the same statistics at block resolution. The spectrum
 * needs full-rate samples, so it is only available while they are in the ring.
 *
 * About 2.4 KB of finished, display-ready numbers comes back to the CPU per frame.
 * The CPU only formats them as text. Charts draw straight from GPU buffers.
 */
import { CHANNELS, CH, NUM_CH, NUM_RAW, ENGINE } from '../../shared/channels';
import type { Units } from '../../shared/ingest-protocol';
import { createRing, GpuContext, type RingBuffer } from './context';
import { CalibrateKernel } from './kernels/calibrate';
import { DerivedKernel } from './kernels/derived';
import { STATS_BYTES, StatsKernel } from './kernels/stats';
import { decodeFinal, decodeProbe, FINAL_BYTES, FinalizeKernel, PROBE_BYTES, type ProbeResult, type WindowStats } from './kernels/finalize';
import { DecimateKernel, MAX_BUCKETS } from './kernels/decimate';
import { FftKernel } from './kernels/fft';
import { baseBlockSize, HistoryStore } from './kernels/history';

export interface EngineOptions {
  /** Initial sample rate, Hz per channel; a new source may change it with setSampleRate(). */
  sampleRate: number;
  /** Ring capacity per channel (power of two). */
  capacity: number;
  /** Most samples per channel ingested between two submits. */
  maxChunk: number;
  fftSize: number;
  /** History store capacity in blocks (default 2¹²; the viewer uses 2¹⁷: 28 min at 20 kHz before the first compaction). */
  historyBlocks?: number;
  /** Blocks merged per compaction dispatch (tests only). */
  historyChunk?: number;
}

/** What a readout shows: where in the run, and from which data. Bookkeeping, not data. */
export interface ReadoutView {
  /** Stream sample index just after the window (the playhead). */
  end: number;
  /** True when the window ends at the newest sample. */
  live: boolean;
  /** True when the window came from full-rate samples; false when rebuilt from history blocks. */
  fullRate: boolean;
  /** True when the spectrum is of the 4096 samples before `end`; false when they are no longer held. */
  spectrum: boolean;
  /** Samples per history block (the resolution when fullRate is false). */
  blockSize: number;
}

export interface Readout {
  window: WindowStats[];
  now: WindowStats[];
  peak: { bin: number; amplitude: number; hz: number };
  /** Hover tooltip for the column under the mouse, if a probe was requested. */
  probe: (ProbeResult & { channel: number; position: number }) | null;
  view: ReadoutView;
}

/** The timeline's overview of the whole run: one column per screen pixel. */
export interface OverviewInfo {
  /** Samples covered (whole blocks). */
  samples: number;
  columns: number;
  blockSize: number;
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
  readonly history: HistoryStore;
  /** Overview of the whole run: envelope and exceedances per column, and axis ranges (Final) for drawing. */
  readonly overviewEnvelope: GPUBuffer;
  readonly overviewExceed: GPUBuffer;
  readonly overviewFinal: GPUBuffer;
  private readonly overviewStats: GPUBuffer;
  overview: OverviewInfo = { samples: 0, columns: 1, blockSize: 1 };

  /** Ring slot that receives the next sample. */
  head = 0;
  /** Valid samples in the ring (≤ capacity). */
  filled = 0;
  totalSamples = 0;
  buckets = 1024;
  windowCount = 0;

  /** Samples per second per channel of the data in the ring. */
  sampleRate: number;
  /** The stand's calibrations (for ADC counts), and the identity (for data already in engineering units). */
  private readonly coeffs: Record<Units, GPUBuffer>;
  private readonly raw: GPUBuffer;
  /** Bytes of `raw` used since the last submit; chunks in one submit must not overwrite each other. */
  private rawUsed = 0;
  private rawSubmit = -1;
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
  private view: ReadoutView = { end: 0, live: true, fullRate: true, spectrum: false, blockSize: 1 };
  private viewSent: ReadoutView = this.view;

  constructor(readonly ctx: GpuContext, readonly opts: EngineOptions) {
    this.ring = createRing(ctx, NUM_CH, opts.capacity);
    this.sampleRate = opts.sampleRate;
    this.coeffs = {
      counts: ctx.upload('cal-coeffs', Float32Array.from(CHANNELS.slice(0, NUM_RAW).flatMap((c) => c.cal))),
      eu: ctx.upload('cal-identity', Float32Array.from(CHANNELS.slice(0, NUM_RAW).flatMap(() => [0, 1, 0, 0]))),
    };
    this.limits = ctx.upload(
      'limits',
      Float32Array.from(CHANNELS.flatMap((c) => [Math.max(c.limits.lo, -3e38), Math.min(c.limits.hi, 3e38)])),
    );
    this.raw = ctx.storage('raw-chunk', NUM_RAW * opts.maxChunk * 4 + 256 * 8);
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
    this.history = new HistoryStore(ctx, NUM_CH, opts.historyBlocks ?? 1 << 12, this.limits, opts.historyChunk);
    this.history.reset(baseBlockSize(opts.sampleRate));
    this.overviewEnvelope = ctx.storage('overview-envelope', NUM_CH * MAX_BUCKETS * 8);
    this.overviewExceed = ctx.storage('overview-exceed', NUM_CH * MAX_BUCKETS * 4);
    this.overviewStats = ctx.storage('overview-stats', NUM_CH * STATS_BYTES);
    this.overviewFinal = ctx.storage('overview-final', NUM_CH * FINAL_BYTES);

    this.readback = ctx.device.createBuffer({
      label: 'readback',
      size: RB.end,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
  }

  /**
   * Upload one chunk (channel-major: `count` values of channel 0, then channel 1, …) and calibrate it on the GPU.
   * `units` says whether the values are ADC counts (the stand's calibrations apply) or already engineering units.
   */
  ingest(enc: GPUCommandEncoder, values: Float32Array, count: number, units: Units = 'counts'): void {
    if (count === 0) return;
    if (values.length < NUM_RAW * count) throw new Error(`chunk holds ${values.length} values, needs ${NUM_RAW} × ${count}`);
    if (this.rawSubmit !== this.ctx.submits) {
      this.rawSubmit = this.ctx.submits;
      this.rawUsed = 0;
    }
    const bytes = NUM_RAW * count * 4;
    if (this.rawUsed + bytes > this.raw.size) throw new Error(`more than maxChunk = ${this.opts.maxChunk} samples ingested in one submit`);
    const offset = this.rawUsed;
    this.rawUsed += Math.ceil(bytes / 256) * 256; // storage bindings start on a 256-byte boundary
    this.ctx.device.queue.writeBuffer(this.raw, offset, values.buffer, values.byteOffset, bytes);
    this.calibrate.encode(enc, { raw: this.raw, rawOffset: offset, rawStride: count, coeffs: this.coeffs[units], ring: this.ring, head: this.head, count, channels: NUM_RAW });
    this.derived.encode(enc, { ring: this.ring, head: this.head, count });
    this.head = (this.head + count) & (this.opts.capacity - 1);
    this.filled = Math.min(this.opts.capacity, this.filled + count);
    this.totalSamples += count;
    this.history.update(enc, this.ring, this.totalSamples);
  }

  /** Forget everything in the ring, e.g. when a new source starts. The next sample goes in slot 0. */
  reset(): void {
    this.head = 0;
    this.filled = 0;
    this.totalSamples = 0;
    this.latest = null;
    this.history.reset(baseBlockSize(this.sampleRate));
    this.overview = { samples: 0, columns: 1, blockSize: this.history.blockSize };
  }

  /** Change the sample rate. Data at the old rate is discarded, because the ring's time axis assumes one rate. */
  setSampleRate(rate: number): void {
    if (!(rate > 0) || !Number.isFinite(rate)) throw new Error(`sample rate must be a positive number, got ${rate}`);
    this.sampleRate = rate;
    this.fft.sampleRate = rate;
    this.reset();
  }

  /** Ring slot of the first sample of the most recent `count` samples. */
  startOf(count: number): number {
    return (this.head - count) & (this.opts.capacity - 1);
  }

  /** What the last analyze() call looked at (the readout of that frame arrives later, with the same view). */
  get currentView(): ReadoutView {
    return this.view;
  }

  /** Stream index of the oldest sample still in the ring. */
  get oldestInRing(): number {
    return this.totalSamples - this.filled;
  }

  /** Ring slot of stream sample `s` (the ring starts at slot 0 on reset). */
  private slotOf(s: number): number {
    return s & (this.opts.capacity - 1);
  }

  /**
   * Statistics of the `count` samples before stream index `end` into `out`: from the ring if
   * they are all still there, otherwise from the history blocks that cover them.
   * Returns true for full rate.
   */
  private reduceAt(enc: GPUCommandEncoder, end: number, count: number, out: GPUBuffer): boolean {
    if (end - count >= this.oldestInRing) {
      this.stats.encode(enc, { ring: this.ring, limits: this.limits, start: this.slotOf(end - count), count, channels: NUM_CH, out });
      return true;
    }
    const { first, n } = this.blocksFor(end, count);
    this.history.windowStats(enc, this.stats, first, n, out);
    return false;
  }

  /** Whole history blocks covering the `count` samples before `end` (at least one, if any exist). */
  private blocksFor(end: number, count: number): { first: number; n: number } {
    const bs = this.history.blockSize;
    const last = Math.min(Math.floor(end / bs), this.history.count);
    const n = Math.min(last, Math.max(1, Math.round(count / bs)));
    return { first: last - n, n };
  }

  /**
   * Overview of the whole run for the timeline: min/max and redline exceedances per column
   * for every channel, and the axis range of each channel over the run.
   */
  analyzeOverview(enc: GPUCommandEncoder, columns: number): void {
    const cols = Math.max(1, Math.min(MAX_BUCKETS, Math.round(columns)));
    const n = this.history.count;
    this.history.envelope(enc, 0, n, cols, this.overviewEnvelope, this.overviewExceed);
    this.history.windowStats(enc, this.stats, 0, n, this.overviewStats);
    this.finalize.encode(enc, { stats: this.overviewStats, limits: this.limits, minHalfSpan: this.minHalfSpan, channels: NUM_CH, sampleRate: this.sampleRate, out: this.overviewFinal });
    this.overview = { samples: this.history.summarized, columns: cols, blockSize: this.history.blockSize };
  }

  /**
   * Reduce the `windowSamples` samples before stream index `end` (default: the newest sample):
   * stats, "now" stats, plot envelope and spectrum.
   */
  analyze(enc: GPUCommandEncoder, windowSamples: number, nowSamples: number, buckets: number, end = this.totalSamples): void {
    end = Math.max(0, Math.min(Math.floor(end), this.totalSamples));
    const count = Math.min(windowSamples, end);
    const nowCount = Math.min(nowSamples, end);
    this.windowCount = count;
    this.buckets = Math.max(1, Math.min(MAX_BUCKETS, Math.round(buckets)));
    const fs = this.sampleRate;

    const fullRate = this.reduceAt(enc, end, count, this.windowStats);
    this.reduceAt(enc, end, nowCount, this.nowStats);
    this.finalize.encode(enc, { stats: this.windowStats, limits: this.limits, minHalfSpan: this.minHalfSpan, channels: NUM_CH, sampleRate: fs, out: this.windowFinal });
    this.finalize.encode(enc, { stats: this.nowStats, limits: this.limits, minHalfSpan: this.minHalfSpan, channels: NUM_CH, sampleRate: fs, out: this.nowFinal });
    if (fullRate) {
      this.decimate.encode(enc, { ring: this.ring, start: this.slotOf(end - count), count, channels: NUM_CH, buckets: this.buckets, out: this.envelope });
    } else {
      const { first, n } = this.blocksFor(end, count);
      this.history.envelope(enc, first, n, this.buckets, this.envelope);
    }
    const fftStart = end - this.opts.fftSize;
    const spectrum = fftStart >= this.oldestInRing && fftStart >= 0;
    if (spectrum || end === this.totalSamples) {
      this.fft.encode(enc, { ring: this.ring, channel: CH.ACC_X, start: this.slotOf(fftStart), window: 'hann' });
    }
    this.view = { end, live: end === this.totalSamples, fullRate, spectrum, blockSize: this.history.blockSize };
    if (this.probe) {
      this.finalize.encodeProbe(enc, { stats: this.windowStats, envelope: this.envelope, channel: this.probe.channel, position: this.probe.position, buckets: this.buckets, sampleRate: fs, out: this.probeOut });
    }

    if (!this.readbackBusy) {
      enc.copyBufferToBuffer(this.windowFinal, 0, this.readback, RB.window, NUM_CH * FINAL_BYTES);
      enc.copyBufferToBuffer(this.nowFinal, 0, this.readback, RB.now, NUM_CH * FINAL_BYTES);
      enc.copyBufferToBuffer(this.fft.peak, 0, this.readback, RB.peak, 16);
      this.probeSent = this.probe ? { ...this.probe } : null;
      this.viewSent = this.view;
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
        view: this.viewSent,
      };
    } finally {
      this.readbackBusy = false;
    }
  }
}
