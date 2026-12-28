/**
 * The stand's discretes over the whole run, indexed by sample, so the schematic can
 * show the state at the timeline playhead and not only the state now.
 *
 * Each entry is a state that holds from its sample until the next entry. Changes are
 * rare (a few per firing), so this is a short sorted list searched by bisection.
 */
import { sameSnapshot, type StandSnapshot } from '../shared/stand';

/** Most changes kept; the oldest are forgotten after that. */
export const STAND_LOG_LIMIT = 20_000;

export class StandLog {
  private readonly at: number[] = [];
  private readonly states: StandSnapshot[] = [];
  /** Changes forgotten because the log was full: before the first kept one, the state is unknown. */
  forgotten = 0;

  constructor(private readonly limit = STAND_LOG_LIMIT) {}

  /** True once the source has reported any discretes for this stream. */
  get reported(): boolean {
    return this.at.length > 0 || this.forgotten > 0;
  }

  get size(): number {
    return this.at.length;
  }

  /** The stand is in `state` from stream sample `sample` on. Samples arrive in order. */
  record(sample: number, state: StandSnapshot): void {
    const n = this.at.length;
    if (n && sameSnapshot(this.states[n - 1], state)) return;
    if (n && this.at[n - 1] >= sample) {
      // several changes before the same sample: the last one is what the sample saw
      this.states[n - 1] = state;
      if (n > 1 && sameSnapshot(this.states[n - 2], state)) {
        this.at.pop();
        this.states.pop();
      }
      return;
    }
    this.at.push(sample);
    this.states.push(state);
    if (this.at.length > this.limit) {
      this.at.shift();
      this.states.shift();
      this.forgotten++;
    }
  }

  private indexAt(sample: number): number {
    if (!this.at.length || sample < this.at[0]) return -1;
    let lo = 0;
    let hi = this.at.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.at[mid] <= sample) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The state in force at stream sample `sample`, or null if none had been reported by then. */
  stateAt(sample: number): StandSnapshot | null {
    const i = this.indexAt(sample);
    return i < 0 ? null : this.states[i];
  }

  /** First sample of the firing-control state in force at `sample` (valve changes do not count), or null. */
  standSince(sample: number): number | null {
    let i = this.indexAt(sample);
    if (i < 0) return null;
    const stand = this.states[i].stand;
    while (i > 0 && this.states[i - 1].stand === stand) i--;
    return this.at[i];
  }

  clear(): void {
    this.at.length = 0;
    this.states.length = 0;
    this.forgotten = 0;
  }
}
