/**
 * The engine schematic and the failure detector are still written for the example biprop
 * thruster: they address its 19 channels by fixed index (shared/channels.ts CH). This view
 * lets them run on any spec that measures the same sensors, by id: an edited biprop with new
 * redlines or names, extra sensors, or sensors in another order.
 *
 * Readouts are re-indexed into the biprop's layout; a biprop channel the spec does not have
 * (a derived channel left out, say) is reported absent, as when a source does not send it.
 * A spec without the biprop's 16 sensors gets neither view (`usable` is false).
 */
import { BIPROP, NUM_CH as BIPROP_CH } from '../shared/channels';
import type { ChannelSet } from '../shared/spec/channel-set';
import type { WindowStats } from './gpu/kernels/finalize';
import type { Readout } from './gpu/engine';

const BLANK: WindowStats = {
  n: 0,
  mean: NaN,
  std: NaN,
  variance: NaN,
  min: NaN,
  max: NaN,
  exceedances: 0,
  firstExceedance: null,
  firstExceedanceAgo: null,
  limitLoFrac: null,
  limitHiFrac: null,
  axisLo: 0,
  axisHi: 1,
  windowSeconds: 0,
} as unknown as WindowStats;

export class BipropView {
  /** For each biprop channel, its index in the active spec, or −1. */
  readonly map: Int32Array;
  /** True when the active spec has every one of the biprop's sensors. */
  readonly usable: boolean;
  /** True when the layouts are the same, so readouts pass through untouched. */
  private readonly identity: boolean;

  constructor(readonly set: ChannelSet) {
    this.map = Int32Array.from(BIPROP.channels, (c) => set.index(c.id));
    this.usable = BIPROP.sensors.every((c) => this.map[c.index] >= 0);
    this.identity = set.numCh === BIPROP_CH && this.map.every((v, i) => v === i);
  }

  /** The active spec's index of a biprop channel (−1 if the spec does not have it). */
  toActive(ch: number): number {
    return this.map[ch] ?? -1;
  }

  /** Per-channel statistics in the biprop's order. */
  stats(list: WindowStats[]): WindowStats[] {
    if (this.identity) return list;
    return Array.from(this.map, (k) => (k >= 0 ? list[k] : { ...BLANK, windowSeconds: list[0]?.windowSeconds ?? 0 }));
  }

  readout(r: Readout): Readout {
    if (this.identity) return r;
    return { ...r, window: this.stats(r.window), now: this.stats(r.now) };
  }

  /** Biprop channels absent: not in the spec, or (by the active spec's index) not sent by the source. */
  absent(activeAbsent: ReadonlySet<number>): Set<number> {
    const out = new Set<number>();
    this.map.forEach((k, ch) => {
      if (k < 0 || activeAbsent.has(k)) out.add(ch);
    });
    return out;
  }
}
