/**
 * The run log: what happened during the run, in stream-sample order. State changes the
 * source reports, firing milestones, and the failure detector's anomalies and diagnoses.
 *
 * Every entry carries the stream sample it happened at, so the Log tab's "Go to" button
 * can move the timeline there. Entries can arrive late (an anomaly is logged from the
 * sample it started at, once it has persisted), so they are kept sorted on insert.
 */
import { STAND_STATES, STAND_VALVE_BY_TAG, type StandSnapshot } from '../shared/stand';
import { CHANNELS } from '../shared/channels';
import { FAILURE_MODES } from './failure-modes';
import type { DetectorEvent } from './detect/detector';

export type LogKind = 'state' | 'milestone' | 'diagnosis' | 'warning' | 'error';

export interface LogEntry {
  id: number;
  /** Stream sample it happened at. */
  at: number;
  kind: LogKind;
  text: string;
  detail?: string;
  /** The anomaly it is about, if any. */
  anomaly?: number;
}

/** Most entries kept; the oldest go first. */
export const RUN_LOG_LIMIT = 5000;

export class RunLog {
  readonly entries: LogEntry[] = [];
  /** Bumps on every change, so a view can skip redrawing. */
  version = 0;
  private nextId = 1;

  constructor(private readonly limit = RUN_LOG_LIMIT) {}

  add(at: number, kind: LogKind, text: string, detail?: string, anomaly?: number): LogEntry {
    const e: LogEntry = { id: this.nextId++, at, kind, text, detail, anomaly };
    // usually appended; a late entry slides back to its sample (after entries at the same sample)
    let i = this.entries.length;
    while (i > 0 && this.entries[i - 1].at > at) i--;
    this.entries.splice(i, 0, e);
    if (this.entries.length > this.limit) this.entries.shift();
    this.version++;
    return e;
  }

  clear(): void {
    this.entries.length = 0;
    this.version++;
  }
}

/** Log lines for a change in the stand's reported discretes (firing-control state, valves). */
export function standChanges(prev: StandSnapshot | null, next: StandSnapshot): string[] {
  const out: string[] = [];
  if (next.stand && next.stand !== prev?.stand) out.push(`Firing control: ${STAND_STATES[next.stand].label}`);
  for (const [tag, open] of Object.entries(next.valves)) {
    if (prev && prev.valves[tag] === open) continue;
    if (!prev && !open) continue; // the first report: only what is open is news
    const v = STAND_VALVE_BY_TAG[tag];
    out.push(`${tag} ${v?.name ?? ''}: ${open ? (v?.on ?? 'ON') : (v?.off ?? 'OFF')}`.replace('  ', ' '));
  }
  return out;
}

/** A failure's name, with the channel for a sensor fault: "Calibration error on PC". */
export function causeName(mode: keyof typeof FAILURE_MODES, on?: number): string {
  return FAILURE_MODES[mode].name + (on === undefined ? '' : ` on ${CHANNELS[on].tag}`);
}

/** The log entry for one detector event. */
export function detectorEntry(e: DetectorEvent): { kind: LogKind; text: string; detail?: string; anomaly?: number } {
  switch (e.type) {
    case 'milestone':
      return { kind: 'milestone', text: e.text };
    case 'opened':
      return { kind: e.anomaly.severity, text: e.anomaly.title, detail: e.anomaly.detail, anomaly: e.anomaly.id };
    case 'escalated':
      return { kind: 'error', text: `Now an error: ${e.anomaly.title}`, detail: e.anomaly.detail, anomaly: e.anomaly.id };
    case 'cleared':
      return { kind: 'diagnosis', text: `Cleared: ${e.anomaly.title}`, anomaly: e.anomaly.id };
    case 'likely':
      return { kind: 'diagnosis', text: `Likely cause of “${e.anomaly.title}”: ${causeName(e.candidate.mode, e.candidate.on)}`, detail: e.candidate.why, anomaly: e.anomaly.id };
    case 'ruled-out':
      return { kind: 'diagnosis', text: `Ruled out for “${e.anomaly.title}”: ${causeName(e.candidate.mode, e.candidate.on)}`, detail: e.candidate.why, anomaly: e.anomaly.id };
  }
}
