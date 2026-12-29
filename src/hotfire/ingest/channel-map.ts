/**
 * Which of the engine spec's sensors each incoming column is.
 *
 * Sources name their columns in many ways: "PC", "pc", "PINJ_OX", "PINJ-OX",
 * "PINJ-OX [psia]", "Chamber pressure". A column matches a sensor by its id, tag,
 * name or any of its aliases, compared after lower-casing, dropping a trailing unit in
 * brackets or parentheses, and removing spaces, '_', '-' and '.'.
 *
 * Only measured sensors are accepted. Derived channels (for the biprop: O/F, Isp, c*)
 * are computed on the GPU from the measurements, so incoming values for them are
 * ignored, as are names the spec does not have. A column called t, time or timestamp
 * holds the sample time in seconds; it is used only to work out the sample rate.
 */
import { BIPROP } from '../../shared/channels';
import type { ChannelSet } from '../../shared/spec/channel-set';

export type ColumnRole =
  | { kind: 'raw'; ch: number }
  | { kind: 'time' }
  | { kind: 'derived'; tag: string }
  | { kind: 'unknown'; name: string };

export const normalizeName = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/\s*[[(][^\])]*[\])]\s*$/, '')
    .replace(/[\s_.-]+/g, '');

const TIME_NAMES = new Set(['t', 'time', 'times', 'timestamp', 'seconds', 'sec', 'elapsed']);

const lookups = new WeakMap<ChannelSet, Map<string, ColumnRole>>();
function lookupFor(set: ChannelSet): Map<string, ColumnRole> {
  let m = lookups.get(set);
  if (!m) {
    m = new Map();
    for (const c of set.channels) {
      const role: ColumnRole = c.kind === 'sensor' ? { kind: 'raw', ch: c.index } : { kind: 'derived', tag: c.tag };
      for (const alias of c.names) if (!m.has(normalizeName(alias))) m.set(normalizeName(alias), role);
    }
    lookups.set(set, m);
  }
  return m;
}

export function resolveColumn(name: string, set: ChannelSet = BIPROP): ColumnRole {
  const n = normalizeName(name);
  if (TIME_NAMES.has(n)) return { kind: 'time' };
  return lookupFor(set).get(n) ?? { kind: 'unknown', name };
}

/** The spec's measured sensors, in order: the default column order when a source names none. */
export const defaultColumns = (set: ChannelSet = BIPROP): string[] => set.sensors.map((c) => c.tag);

export interface ColumnPlan {
  /** For each sensor, the column it comes from, or −1 if the source does not send it. */
  readonly columnOf: Int32Array;
  /** Column holding time in seconds, or −1. */
  readonly timeColumn: number;
  /** Number of columns in the data. */
  readonly width: number;
  /** For the source panel: what was matched and what was not. */
  readonly matched: string[];
  readonly ignored: string[];
  readonly missing: string[];
}

export function planColumns(names: readonly string[], set: ChannelSet = BIPROP): ColumnPlan {
  const columnOf = new Int32Array(set.numRaw).fill(-1);
  let timeColumn = -1;
  const matched: string[] = [];
  const ignored: string[] = [];
  names.forEach((name, col) => {
    const role = resolveColumn(name, set);
    if (role.kind === 'raw' && columnOf[role.ch] === -1) {
      columnOf[role.ch] = col;
      matched.push(set.channels[role.ch].tag);
    } else if (role.kind === 'time' && timeColumn === -1) timeColumn = col;
    else if (role.kind === 'derived') ignored.push(`${name} (computed on the GPU)`);
    else if (role.kind === 'raw') ignored.push(`${name} (duplicate of ${set.channels[role.ch].tag})`);
    else if (role.kind === 'unknown') ignored.push(name);
  });
  const missing = set.sensors.filter((c) => columnOf[c.index] === -1).map((c) => c.tag);
  return { columnOf, timeColumn, width: names.length, matched, ignored, missing };
}
