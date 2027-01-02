/**
 * The stand's discrete states: its firing-control state and the open/closed state
 * of the valves and pumps a sequencer drives. A real DAQ records these as digital
 * channels beside the analog ones (the arm relay, valve position switches).
 *
 * They reach HotFire in the ingest protocol's `state` message, which is optional:
 * a source that has no discretes simply does not send it. The main propellant valve
 * is not here: its command is an analog channel, recorded at the full sample rate. Which valves a stand
 * has is in its engine spec (`stand.valves`).
 */
import type { EngineSpec } from './spec/types';

/**
 * Firing-control state.
 *  - 'auto': an automatic test sequence is running the stand; there is no operator arm state.
 *  - the rest follow a stand controller: SAFE → ARMED → COUNTDOWN → FIRING → POST-FIRE PURGE → SAFE, or ABORT.
 */
export type StandStateName = 'safe' | 'armed' | 'countdown' | 'firing' | 'postfire' | 'abort' | 'auto';

export const STAND_STATES: Record<StandStateName, { label: string; icon: string; meaning: string }> = {
  safe: { label: 'SAFE', icon: '●', meaning: 'The main valve cannot open. The plumbing may be changed.' },
  armed: { label: 'ARMED', icon: '▲', meaning: 'Every permissive was met and the stand is armed. FIRE starts the countdown.' },
  countdown: { label: 'COUNTDOWN', icon: '◔', meaning: 'The countdown to opening the main valve is running.' },
  firing: { label: 'FIRING', icon: '✹', meaning: 'The sequencer is running the fire sequence; every redline is watched.' },
  postfire: { label: 'POST-FIRE PURGE', icon: '◌', meaning: 'The sequence ended; the controller purges the injector before returning to SAFE.' },
  abort: { label: 'ABORT', icon: '■', meaning: 'The firing was stopped (redline or operator): main valve shut, purge on.' },
  auto: { label: 'AUTO SEQUENCE', icon: '↻', meaning: 'An automatic test sequence is running the stand. There is no operator arm state.' },
};

export const STAND_STATE_NAMES = Object.keys(STAND_STATES) as StandStateName[];

/** A stand valve with its words for open and shut filled in. */
export interface StandValve {
  tag: string;
  name: string;
  on: string;
  off: string;
}

/** A spec's stand valves by tag (none for a spec without a stand). */
export function standValves(spec: Pick<EngineSpec, 'stand'>): Record<string, StandValve> {
  const out: Record<string, StandValve> = {};
  for (const v of spec.stand?.valves ?? []) out[v.tag] = { tag: v.tag, name: v.name, on: v.on ?? 'OPEN', off: v.off ?? 'CLOSED' };
  return out;
}

/** The stand's discretes at one moment. Valves the source did not report are absent. */
export interface StandSnapshot {
  /** null: the source has reported valves but no firing-control state. */
  stand: StandStateName | null;
  valves: Record<string, boolean>;
}

export const sameSnapshot = (a: StandSnapshot | null, b: StandSnapshot | null): boolean => {
  if (a === b) return true;
  if (!a || !b || a.stand !== b.stand) return false;
  const ka = Object.keys(a.valves);
  return ka.length === Object.keys(b.valves).length && ka.every((k) => a.valves[k] === b.valves[k]);
};

