/**
 * First-in, first-out queue of samples waiting to go to the GPU.
 *
 * Sources deliver samples whenever they like (a 20 ms batch from the Game Master,
 * a WebSocket frame, a whole file); the frame loop takes what it needs each frame.
 * Blocks are channel-major: `count` values of channel 0, then channel 1, … for
 * all 16 measured channels.
 *
 * The queue also carries the stand's state changes (`mark`) at the sample they
 * apply from, so they leave the queue together with that sample and land on the
 * right sample in the viewer's history, however the samples are batched.
 */
import { NUM_RAW as BIPROP_RAW } from '../../shared/channels';
import type { Units } from '../../shared/ingest-protocol';
import type { StandSnapshot } from '../../shared/stand';

/** A state change, `offset` samples into what one `take` returned. */
export interface TakenMark {
  offset: number;
  state: StandSnapshot;
}

export interface SampleBlock {
  data: Float32Array;
  count: number;
  units: Units;
}

export class SampleQueue {
  private blocks: Array<SampleBlock & { used: number }> = [];
  /** Samples (per channel) waiting. */
  queued = 0;
  /** Samples dropped because the queue was over `limit`. */
  dropped = 0;
  /** Samples ever pushed; a mark at position p applies from the p-th sample pushed. */
  private pushed = 0;
  private marks: Array<{ at: number; state: StandSnapshot }> = [];

  /**
   * `limit`: most samples to hold; older ones are dropped first. Infinity keeps everything (file replay).
   * `width`: measured channels per sample (the engine spec's sensors).
   */
  constructor(public limit = Infinity, readonly width = BIPROP_RAW) {}

  push(block: SampleBlock): void {
    if (block.count <= 0) return;
    this.blocks.push({ ...block, used: 0 });
    this.queued += block.count;
    this.pushed += block.count;
    while (this.queued > this.limit && this.blocks.length) {
      const b = this.blocks[0];
      const drop = Math.min(b.count - b.used, this.queued - this.limit);
      b.used += drop;
      this.queued -= drop;
      this.dropped += drop;
      if (b.used === b.count) this.blocks.shift();
    }
  }

  /** The stand's state from the next sample pushed on. */
  mark(state: StandSnapshot): void {
    this.marks.push({ at: this.pushed, state });
  }

  /** Units of the next sample, or null if empty. */
  get nextUnits(): Units | null {
    return this.blocks[0]?.units ?? null;
  }

  /**
   * Copy up to `max` samples into `out` (channel-major, stride = the count returned), all in the
   * same units, and remove them from the queue. Returns how many samples per channel were copied.
   */
  take(max: number, out: Float32Array): { count: number; units: Units; marks: TakenMark[] } {
    const units = this.nextUnits ?? 'eu';
    const head = this.pushed - this.queued; // position of the next sample to leave
    let n = 0;
    const NUM_RAW = this.width;
    const want = Math.min(max, this.queued, Math.floor(out.length / NUM_RAW));
    // First pass: how many samples, so the output stride is known.
    for (const b of this.blocks) {
      if (n >= want || b.units !== units) break;
      n += Math.min(b.count - b.used, want - n);
    }
    let written = 0;
    while (written < n) {
      const b = this.blocks[0];
      const k = Math.min(b.count - b.used, n - written);
      for (let ch = 0; ch < NUM_RAW; ch++) {
        out.set(b.data.subarray(ch * b.count + b.used, ch * b.count + b.used + k), ch * n + written);
      }
      b.used += k;
      written += k;
      if (b.used === b.count) this.blocks.shift();
    }
    this.queued -= n;
    // marks for samples that have now left (or were dropped: those apply from the first sample taken)
    const marks: TakenMark[] = [];
    while (n > 0 && this.marks.length && this.marks[0].at < head + n) {
      const m = this.marks.shift()!;
      marks.push({ offset: Math.max(0, m.at - head), state: m.state });
    }
    return { count: n, units, marks };
  }

  clear(): void {
    this.blocks = [];
    this.queued = 0;
    this.marks = [];
  }
}
