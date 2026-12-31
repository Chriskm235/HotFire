/**
 * What every failure detector reports: anomalies in the live data, the failures that could
 * explain each one, and the events the run log records.
 *
 * The detector itself is spec-detector.ts: it runs the active spec's failure library (Lua).
 * Its input is the GPU's statistics of the newest 100 ms of every channel; no signal
 * processing happens in the detector. HotFire never learns which fault a source is simulating.
 */
import type { WindowStats } from '../gpu/kernels/finalize';

/** A part of the active spec's schematic. */
export type ComponentId = string;

export type Severity = 'warning' | 'error';
export type Verdict = 'likely' | 'possible' | 'ruled-out';

export interface Candidate {
  /** Failure mode id (the spec's failure library). */
  mode: string;
  /** Its name and summary, for display. */
  name: string;
  summary: string;
  /** For a sensor fault: the channel it would be on (index, and its tag). */
  on?: number;
  onTag?: string;
  /** How this failure would cause the anomaly. */
  because: string;
  verdict: Verdict;
  /** The evidence behind the verdict ('' while merely possible). */
  why: string;
  /** Stream sample at which the verdict was reached. */
  at: number;
}

export interface Anomaly {
  id: number;
  rule: string;
  title: string;
  /** Live numbers behind it, e.g. "Pc 98.1 psia; 151 g/s metered → 125 psia expected". */
  detail: string;
  severity: Severity;
  /** Worst severity reached. */
  worst: Severity;
  /** Part of the stand it shows on, and the channels involved (the first is the main one). */
  comp: ComponentId;
  channels: number[];
  /** The same channels by id and by tag, for display and for finding them in the active spec. */
  channelIds: string[];
  tags: string[];
  /** Stream samples: first seen, last seen anomalous, and cleared (null while open). */
  start: number;
  lastSeen: number;
  end: number | null;
  candidates: Candidate[];
}

export type DetectorEvent =
  | { type: 'opened' | 'escalated' | 'cleared'; at: number; anomaly: Anomaly }
  | { type: 'ruled-out' | 'likely'; at: number; anomaly: Anomaly; candidate: Candidate }
  | { type: 'milestone'; at: number; text: string }
  /** The spec's Lua failed at run time (the rule is skipped for that window). */
  | { type: 'script-error'; at: number; text: string };

/** What the detector reads each update: the GPU monitor window at the live end. */
export interface MonitorInput {
  /** Stream sample just after the window. */
  end: number;
  sampleRate: number;
  stats: WindowStats[];
  /** ACC-X spectrum peak of the newest 4096 samples, when the view was live; else null. */
  peak: { hz: number; amplitude: number } | null;
  /** Channels the source does not send: rules that read them are skipped. */
  absent?: ReadonlySet<number>;
  /** The rule triggers that held since the last update, by rule index: first and last stream sample, and how many. */
  triggers?: ReadonlyMap<number, { first: number; last: number; count: number }>;
}

/** Candidates in reading order: likely, then possible, then ruled out (each in catalogue order). */
export function rankCandidates(list: Candidate[]): Candidate[] {
  const order: Record<Verdict, number> = { likely: 0, possible: 1, 'ruled-out': 2 };
  return list.map((c, i) => [c, i] as const).sort((x, y) => order[x[0].verdict] - order[y[0].verdict] || x[1] - y[1]).map(([c]) => c);
}

