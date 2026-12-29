/**
 * The stand's discrete states: its firing-control state and the open/closed state
 * of the valves and pumps a sequencer drives. A real DAQ records these as digital
 * channels beside the analog ones (the arm relay, valve position switches).
 *
 * They reach HotFire in the ingest protocol's `state` message, which is optional:
 * a source that has no discretes simply does not send it. The main propellant valve
 * is not here: its command is analog channel FV-CMD, recorded at the full sample rate.
 */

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

export interface StandValveDef {
  /** Tag as on the P&ID and in the `state` message. */
  tag: string;
  name: string;
  /** Words for true / false. */
  on: string;
  off: string;
}

export const STAND_VALVES: StandValveDef[] = [
  { tag: 'HV-101', name: 'Helium isolation', on: 'OPEN', off: 'CLOSED' },
  { tag: 'PV-201', name: 'Ox tank pressurisation', on: 'OPEN', off: 'CLOSED' },
  { tag: 'VV-202', name: 'Ox tank vent', on: 'OPEN', off: 'CLOSED' },
  { tag: 'PV-301', name: 'Fuel tank pressurisation', on: 'OPEN', off: 'CLOSED' },
  { tag: 'VV-302', name: 'Fuel tank vent', on: 'OPEN', off: 'CLOSED' },
  { tag: 'PG-401', name: 'GN₂ injector purge', on: 'OPEN', off: 'CLOSED' },
  { tag: 'VP-501', name: 'Cell vacuum pumps', on: 'ON', off: 'OFF' },
];

export const STAND_VALVE_BY_TAG = Object.fromEntries(STAND_VALVES.map((v) => [v.tag, v])) as Record<string, StandValveDef>;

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

/**
 * The sensors the stand's operator console reads, in the order of its readouts: an engine spec with
 * `simulation.console` must have every one. They are the example biprop stand's analog channels.
 */
export const STAND_CONSOLE_SENSORS = ['PC', 'PINJ_OX', 'PINJ_FU', 'PT_OX', 'PT_FU', 'FM_OX', 'FM_FU', 'LC_F', 'TC_WALL', 'TC_THR', 'TC_OXF', 'TC_FUF', 'ACC_X', 'ACC_Y', 'P_CELL', 'FV_CMD'] as const;
