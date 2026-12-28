/**
 * Which stand channel each incoming column is.
 *
 * Sources name their columns in many ways: "PC", "pc", "PINJ_OX", "PINJ-OX",
 * "PINJ-OX [psia]", "Chamber pressure". All of them resolve to the same channel.
 * Names are compared after lower-casing, dropping a trailing unit in brackets or
 * parentheses, and removing spaces, '_', '-' and '.'.
 *
 * Only the 16 measured channels are accepted. O/F, Isp and c* are computed on the
 * GPU from the measurements, so incoming values for them are ignored, as are
 * names the stand does not have. A column called t, time or timestamp holds
 * the sample time in seconds; it is used only to work out the sample rate.
 */
import { CH, CHANNELS, NUM_RAW } from '../../shared/channels';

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

const LOOKUP = new Map<string, ColumnRole>();
for (const [key, ch] of Object.entries(CH)) {
  const c = CHANNELS[ch];
  const role: ColumnRole = ch < NUM_RAW ? { kind: 'raw', ch } : { kind: 'derived', tag: c.tag };
  for (const alias of [key, c.tag, c.name]) LOOKUP.set(normalizeName(alias), role);
}

export function resolveColumn(name: string): ColumnRole {
  const n = normalizeName(name);
  if (TIME_NAMES.has(n)) return { kind: 'time' };
  return LOOKUP.get(n) ?? { kind: 'unknown', name };
}

/** The stand's 16 measured channels, in standard order: the default column order when a source names none. */
export const DEFAULT_COLUMNS: string[] = CHANNELS.slice(0, NUM_RAW).map((c) => c.tag);

export interface ColumnPlan {
  /** For each stand channel 0–15, the column it comes from, or −1 if the source does not send it. */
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

export function planColumns(names: readonly string[]): ColumnPlan {
  const columnOf = new Int32Array(NUM_RAW).fill(-1);
  let timeColumn = -1;
  const matched: string[] = [];
  const ignored: string[] = [];
  names.forEach((name, col) => {
    const role = resolveColumn(name);
    if (role.kind === 'raw' && columnOf[role.ch] === -1) {
      columnOf[role.ch] = col;
      matched.push(CHANNELS[role.ch].tag);
    } else if (role.kind === 'time' && timeColumn === -1) timeColumn = col;
    else if (role.kind === 'derived') ignored.push(`${name} (computed on the GPU)`);
    else if (role.kind === 'raw') ignored.push(`${name} (duplicate of ${CHANNELS[role.ch].tag})`);
    else if (role.kind === 'unknown') ignored.push(name);
  });
  const missing = CHANNELS.slice(0, NUM_RAW)
    .filter((_, ch) => columnOf[ch] === -1)
    .map((c) => c.tag);
  return { columnOf, timeColumn, width: names.length, matched, ignored, missing };
}
