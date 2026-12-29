/**
 * The stand controller behind the Game Master's operator console.
 *
 * On a real test stand the operator does not open the main valve. They set the
 * stand up (pressurant, tanks, vacuum, purge) while it is SAFE, turn the arm key,
 * and ARM once every permissive is met. Then they press FIRE. The controller
 * runs the countdown and the loaded fire sequence, and it shuts the engine down
 * on its own if a redline is exceeded. ABORT works in every state.
 *
 *   SAFE ──ARM──▶ ARMED ──FIRE──▶ COUNTDOWN ──T−0──▶ FIRING ──end──▶ POST-FIRE PURGE ──3 s──▶ SAFE
 *     ▲            │                 │  HOLD/RESUME      │
 *     └──DISARM────┘                 │                   │ redline, ABORT or key off
 *     └──permissive lost─────────────┘                   ▼
 *     └──────────────RESET──────────────────────────── ABORT (valve shut, purge 3 s)
 *
 * The controller sees only what the DAQ sees: calibrated readings of the 16
 * channels, scan by scan, with any sensor fault applied. A failed sensor can
 * therefore trip a redline, as it would on a real stand.
 *
 * It drives the engine spec's simulation (spec-sim.ts) of a spec with
 * `simulation.console`, scanning once per model step (4 kHz for the example
 * biprop): in the 'console' test mode the simulation takes the main-valve command
 * from `valveCmd()` and hands the stand's plumbing (tank pressurisation, vents,
 * helium, purge, vacuum pumps, regulator setpoints) to the model as `stand`.
 * Its sequences and countdowns are counted in scans.
 */
import { CH, CHANNELS, ENGINE, NUM_RAW } from '../../shared/channels';
import { FEED_MODEL, NOMINAL } from '../../shared/operating-point';
import { STAND_CONSOLE_SENSORS, STAND_STATES, STAND_VALVE_BY_TAG, type StandSnapshot, type StandStateName } from '../../shared/stand';
import type { EngineSpec } from '../../shared/spec/types';
import type { StandDriver } from './spec-sim';

/** The controller's states: the stand's firing-control states (src/shared/stand.ts) except 'auto'. */
export type StandState = Exclude<StandStateName, 'auto'>;

export const STATE_LABEL = Object.fromEntries(Object.entries(STAND_STATES).map(([k, v]) => [k, v.label])) as Record<StandState, string>;
const STATE_INDEX: Record<StandStateName, number> = { safe: 0, armed: 1, countdown: 2, firing: 3, postfire: 4, abort: 5, auto: 6 };

/** The stand's remotely operated valves and the vacuum pumps. The main valve is not here: only the sequencer opens it. */
export type ValveId = 'he-iso' | 'press-ox' | 'press-fu' | 'vent-ox' | 'vent-fu' | 'purge' | 'vac-pumps';

export interface ValveDef {
  id: ValveId;
  tag: string;
  name: string;
  /** What "open" means for this item, e.g. "ON" for the pumps. */
  on: string;
  off: string;
}

/** Tags, names and on/off words come from the stand's shared valve list, which HotFire draws. */
const TAG_OF: Record<ValveId, string> = {
  'he-iso': 'HV-101',
  'press-ox': 'PV-201',
  'vent-ox': 'VV-202',
  'press-fu': 'PV-301',
  'vent-fu': 'VV-302',
  purge: 'PG-401',
  'vac-pumps': 'VP-501',
};
export const VALVES: ValveDef[] = (Object.keys(TAG_OF) as ValveId[]).map((id) => ({ id, ...STAND_VALVE_BY_TAG[TAG_OF[id]] }));

/** The plumbing the automatic sequence runs with (its physics assumes exactly this). */
const AUTO_PLUMBING: Record<ValveId, boolean> = { 'he-iso': true, 'press-ox': true, 'press-fu': true, 'vent-ox': false, 'vent-fu': false, purge: false, 'vac-pumps': true };

export type Profile = 'steady' | 'pulse';

/** The fire sequence the operator loads: one steady burn, or a train of pulses. */
export interface FireSequence {
  profile: Profile;
  /** Steady burn length, s. */
  burnS: number;
  pulseOnMs: number;
  pulseOffMs: number;
  pulses: number;
  /** Countdown from FIRE to the valve opening, s. */
  countdownS: number;
}

/** Allowed ranges for the sequence, so a typo cannot load a 10-minute burn. */
export const SEQUENCE_LIMITS = {
  burnS: [0.1, 30],
  pulseOnMs: [10, 1000],
  pulseOffMs: [10, 2000],
  pulses: [1, 200],
  countdownS: [3, 30],
} as const;

/** Regulator setpoints the operator may choose, psia. The tank redlines are 200–300 psia. */
export const SETPOINT_RANGE = [150, 290] as const;

export const DEFAULT_SEQUENCE: FireSequence = { profile: 'steady', burnS: 3, pulseOnMs: 50, pulseOffMs: 100, pulses: 20, countdownS: 5 };

/** Seconds the controller purges the injector after a firing or an abort. */
export const POST_PURGE_S = 3;
/** A tank is "at setpoint" for arming within this many psi. */
export const TANK_BAND_PSI = 10;
/** Cell vacuum needed to arm, torr. */
export const ARM_VACUUM_TORR = 1;
/** Pc must reach this fraction of nominal once the valve has been open this long, or the engine did not light. */
export const PC_LOW_FRACTION = 0.5;
export const PC_LOW_AFTER_S = 0.3;

export type ConsoleCommand =
  | { cmd: 'key'; on: boolean }
  | { cmd: 'area-clear'; on: boolean }
  | { cmd: 'valve'; valve: ValveId; open: boolean }
  | { cmd: 'setpoint'; side: 0 | 1; psia: number }
  | { cmd: 'sequence'; seq: FireSequence }
  | { cmd: 'redline'; id: string; enabled: boolean }
  | { cmd: 'arm' }
  | { cmd: 'disarm' }
  | { cmd: 'fire' }
  | { cmd: 'hold' }
  | { cmd: 'resume' }
  | { cmd: 'abort' }
  | { cmd: 'reset' };

// ── redlines ────────────────────────────────────────────────────────────────

/** Index into the controller's readings: a raw channel, or OF for the mixture ratio it computes itself. */
const OF = NUM_RAW;

export interface RedlineDef {
  id: string;
  /** Channel tag as HotFire shows it. */
  tag: string;
  label: string;
  unit: string;
  /** Index into the readings (0–15 raw channels, 16 = O/F). */
  at: number;
  kind: 'hi' | 'lo';
  limit: number;
  /** How long the reading must stay past the limit before the controller aborts, ms. */
  persistMs: number;
  /** 'peak' compares a peak-hold envelope (20 ms decay), for vibration. */
  measure: 'value' | 'peak';
  /** 'steady' redlines are watched only once the valve has been open PC_LOW_AFTER_S. */
  when: 'firing' | 'steady';
}

const lim = (ch: number) => CHANNELS[ch].limits;
const rl = (ch: number, kind: 'hi' | 'lo', persistMs: number, label: string, extra: Partial<RedlineDef> = {}): RedlineDef => ({
  id: `${CHANNELS[ch].tag}-${kind}`.toLowerCase(),
  tag: CHANNELS[ch].tag,
  label,
  unit: CHANNELS[ch].unit,
  at: ch,
  kind,
  limit: kind === 'hi' ? lim(ch).hi : lim(ch).lo,
  persistMs,
  measure: 'value',
  when: 'firing',
  ...extra,
});

/**
 * The redlines the controller acts on while firing. Their limits are the same ones
 * HotFire marks on its charts (src/shared/channels.ts), plus a low-Pc limit that
 * catches an engine that failed to light or is starved of propellant.
 */
export const REDLINES: RedlineDef[] = [
  rl(CH.PC, 'hi', 0.5, 'Chamber over-pressure (hard start)'),
  rl(CH.PC, 'lo', 50, 'Chamber pressure low (no light or starvation)', { limit: PC_LOW_FRACTION * NOMINAL.pc_psia, when: 'steady' }),
  rl(CH.PTANK_OX, 'lo', 20, 'Ox tank pressure low'),
  rl(CH.PTANK_OX, 'hi', 20, 'Ox tank pressure high'),
  rl(CH.PTANK_FU, 'lo', 20, 'Fuel tank pressure low'),
  rl(CH.PTANK_FU, 'hi', 20, 'Fuel tank pressure high'),
  rl(CH.T_WALL, 'hi', 100, 'Chamber wall over-temperature'),
  rl(CH.T_THROAT, 'hi', 100, 'Throat over-temperature'),
  rl(CH.ACC_X, 'hi', 20, 'Injector vibration, X', { measure: 'peak' }),
  rl(CH.ACC_Y, 'hi', 20, 'Injector vibration, Y', { measure: 'peak' }),
  rl(CH.P_CELL, 'hi', 100, 'Cell back-pressure'),
  { id: 'of-hi', tag: 'O/F', label: 'Mixture ratio high (fuel-lean)', unit: '', at: OF, kind: 'hi', limit: CHANNELS[CH.OF].limits.hi, persistMs: 50, measure: 'value', when: 'firing' },
];

// ── snapshots sent to the page ──────────────────────────────────────────────

export interface Permissive {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface RedlineStatus {
  id: string;
  tag: string;
  label: string;
  unit: string;
  kind: 'hi' | 'lo';
  limit: number;
  enabled: boolean;
  /** Being watched right now. */
  watching: boolean;
  /** Reading as the redline sees it (the envelope for vibration), or null when not watched. */
  value: number | null;
  /** Past its limit now. */
  over: boolean;
  /** This redline caused the last abort. */
  tripped: boolean;
}

export interface ConsoleEvent {
  /** Simulation time, s. */
  t: number;
  level: 'info' | 'cmd' | 'warn' | 'crit';
  text: string;
}

export interface ConsoleSnapshot {
  /** True when the console, not the automatic sequence, is driving the stand. */
  inControl: boolean;
  state: StandState;
  /** Seconds in this state. */
  inState: number;
  /** "T−3.2 s", "T+1.25 s", or "" when there is no clock. */
  clock: string;
  held: boolean;
  key: boolean;
  areaClear: boolean;
  valves: Record<ValveId, boolean>;
  /** The controller is purging on its own (after a firing or an abort). */
  purgeAuto: boolean;
  mainValve: 0 | 1;
  setpoint: [number, number];
  seq: FireSequence;
  /** Seconds from the valve's first opening to its last closing. */
  seqLength: number;
  permissives: Permissive[];
  armable: boolean;
  /** Smoothed readings (100 ms): 16 raw channels in EU, then O/F. Vibration is RMS. */
  readouts: number[];
  redlines: RedlineStatus[];
  abortReason: string | null;
  /** Newest first. */
  events: ConsoleEvent[];
}

const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));

/**
 * The sequencer counts whole scans, so a 2 s burn at 4 kHz is exactly 8,000 open
 * scans and every pulse of a train is the same length.
 */
function sequenceSamples(s: FireSequence, rate: number) {
  const r = (sec: number) => Math.round(sec * rate);
  const on = r(s.pulseOnMs / 1000);
  const period = on + r(s.pulseOffMs / 1000);
  const length = s.profile === 'steady' ? r(s.burnS) : (s.pulses - 1) * period + on;
  return { on, period, length };
}

/** Seconds from the valve's first opening to its last closing. */
export function sequenceLength(s: FireSequence, rate: number): number {
  return sequenceSamples(s, rate).length / rate;
}

/** Valve command `k` samples after the sequence started (k = 0 is the first open sample). */
export function sequenceCmd(s: FireSequence, k: number, rate: number): 0 | 1 {
  const q = sequenceSamples(s, rate);
  if (k < 0 || k >= q.length) return 0;
  return s.profile === 'steady' || k % q.period < q.on ? 1 : 0;
}

export function describeSequence(s: FireSequence): string {
  return s.profile === 'steady'
    ? `${s.burnS} s steady burn`
    : `${s.pulses} pulses, ${s.pulseOnMs} ms on / ${s.pulseOffMs} ms off`;
}

export class StandConsole implements StandDriver {
  private readonly dt: number;
  private readonly rate: number;
  inControl = false;
  state: StandState = 'safe';
  private since = 0;
  key = false;
  areaClear = false;
  /** Set by the worker: a HotFire viewer is showing (and so recording) the stream. */
  daqLinked = true;
  readonly valves: Record<ValveId, boolean> = { ...AUTO_PLUMBING };
  /** Discretes changes not yet collected by the worker, with the simulation time they apply from. */
  private changes: Array<{ t: number; state: StandSnapshot }> = [];
  private lastKey = -1;
  purgeAuto = false;
  setpoint: [number, number] = [FEED_MODEL.tankSet[0], FEED_MODEL.tankSet[1]];
  seq: FireSequence = { ...DEFAULT_SEQUENCE };
  /** The sequence copied at FIRE, so edits cannot change a firing in progress. */
  private running: FireSequence = { ...DEFAULT_SEQUENCE };
  /** Countdown left, in samples, so T−0 falls on an exact sample. */
  private countdownLeft = 0;
  held = false;
  /** Time the sequence started, i.e. the first sample with the valve open. */
  private fireT0 = 0;
  private openSince = -1;
  private lastCmd: 0 | 1 = 0;
  abortReason: string | null = null;
  private trippedId: string | null = null;
  private readonly enabled = new Map<string, boolean>(REDLINES.map((r) => [r.id, true]));
  private readonly overFor = new Float64Array(REDLINES.length);

  /** Latest reading per channel (+ O/F), the 100 ms smoothed reading, and peak envelopes. */
  private readonly now = new Float64Array(NUM_RAW + 1);
  private readonly smooth = new Float64Array(NUM_RAW + 1);
  private readonly peak = new Float64Array(NUM_RAW + 1);
  private readonly kSmooth: number;
  private readonly kPeak: number;
  private primed = false;

  private readonly log: ConsoleEvent[] = [];
  private t = 0;

  /**
   * `scanRate`: scans per second (the simulation's model rate). `index[c]`: where raw channel c of the
   * stand (PC, PINJ-OX, … in src/shared/channels.ts order) is in the readings `observe` is given.
   */
  constructor(
    scanRate: number,
    private readonly index: readonly number[] = Array.from({ length: NUM_RAW }, (_, c) => c),
  ) {
    this.dt = 1 / scanRate;
    this.rate = scanRate;
    this.kSmooth = 1 - Math.exp(-this.dt / 0.1);
    this.kPeak = Math.exp(-this.dt / 0.02);
  }

  /** Hand the stand to the operator: SAFE, key out, plumbing as it was left by the automatic sequence. */
  takeControl(t: number): void {
    this.t = t;
    this.inControl = true;
    this.key = false;
    this.areaClear = false;
    this.held = false;
    this.purgeAuto = false;
    this.abortReason = null;
    this.trippedId = null;
    this.enter('safe');
    this.event('info', 'Operator took control of the stand. State SAFE.');
    this.noteChange(t);
  }

  /** The automatic sequence runs the stand with its standard plumbing, so the console's valves and setpoints go back to it. */
  releaseControl(t: number): void {
    if (!this.inControl) return;
    this.t = t;
    this.inControl = false;
    Object.assign(this.valves, AUTO_PLUMBING);
    this.purgeAuto = false;
    this.setpoint = [FEED_MODEL.tankSet[0], FEED_MODEL.tankSet[1]];
    this.event('info', 'Control returned to the automatic sequence.');
    this.noteChange(t);
  }

  // ── discretes, as the stand's DAQ records them ────────────────────────────

  /** Firing-control state and valve positions now (purge counts as open while the controller purges). */
  discretes(): StandSnapshot {
    const valves: Record<string, boolean> = {};
    for (const id of Object.keys(TAG_OF) as ValveId[]) valves[TAG_OF[id]] = id === 'purge' ? this.purgeOpen : this.valves[id];
    return { stand: this.inControl ? this.state : 'auto', valves };
  }

  /** Record a change in the discretes, effective from simulation time t. Cheap enough to call every sample. */
  private noteChange(t: number): void {
    let key = STATE_INDEX[this.inControl ? this.state : 'auto'];
    let bit = 8;
    for (const id of Object.keys(TAG_OF) as ValveId[]) {
      if (id === 'purge' ? this.purgeOpen : this.valves[id]) key |= bit;
      bit <<= 1;
    }
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.changes.push({ t, state: this.discretes() });
  }

  /** Changes since the last call, oldest first. */
  takeChanges(): Array<{ t: number; state: StandSnapshot }> {
    return this.changes.splice(0);
  }

  /** Effective valve states for the physics. */
  get purgeOpen(): boolean {
    return this.valves.purge || this.purgeAuto;
  }
  /** A tank is fed by the regulator when its pressurisation valve and the helium isolation valve are both open. */
  pressurised(side: 0 | 1): boolean {
    return this.valves['he-iso'] && this.valves[side === 0 ? 'press-ox' : 'press-fu'];
  }
  vented(side: 0 | 1): boolean {
    return this.valves[side === 0 ? 'vent-ox' : 'vent-fu'];
  }

  /**
   * The plumbing for the model, packed for the simulation: each valve by tag (1 open), the purge counting
   * the controller's own, and the regulator setpoints.
   */
  inputs(): string {
    const parts: Array<string | number> = [];
    for (const id of Object.keys(TAG_OF) as ValveId[]) parts.push(TAG_OF[id], (id === 'purge' ? this.purgeOpen : this.valves[id]) ? 1 : 0);
    parts.push('setOx', this.setpoint[0], 'setFu', this.setpoint[1]);
    return parts.join('\x1f');
  }

  /** Main-valve command at time t. Only the sequencer opens the valve. */
  valveCmd(t: number): 0 | 1 {
    return this.state === 'firing' ? sequenceCmd(this.running, Math.round((t - this.fireT0) * this.rate), this.rate) : 0;
  }

  // ── once per sample ───────────────────────────────────────────────────────

  /** Take one scan of calibrated readings (EU). Runs in every mode, so the readouts always work. */
  observe(eu: ArrayLike<number>, cmd: 0 | 1, t: number): void {
    const n = this.now;
    for (let c = 0; c < NUM_RAW; c++) n[c] = eu[this.index[c]];
    const ox = n[CH.MDOT_OX];
    const fu = n[CH.MDOT_FU];
    n[OF] = ox > ENGINE.minFlow_gps && fu > ENGINE.minFlow_gps ? ox / fu : 0;
    if (!this.primed) {
      this.smooth.set(n);
      this.primed = true;
    }
    const k = this.kSmooth;
    for (let c = 0; c <= NUM_RAW; c++) {
      const isAcc = c === CH.ACC_X || c === CH.ACC_Y;
      const x = isAcc ? n[c] * n[c] : n[c];
      this.smooth[c] += (x - this.smooth[c]) * k;
      this.peak[c] = Math.max(Math.abs(n[c]), this.peak[c] * this.kPeak);
    }
    if (cmd === 1 && this.lastCmd === 0) this.openSince = t;
    if (cmd === 0) this.openSince = -1;
    this.lastCmd = cmd;
  }

  /** Advance the state machine by one sample, after `observe`. `t` is the time of that sample. */
  step(t: number): void {
    this.t = t;
    switch (this.state) {
      case 'armed':
      case 'countdown': {
        if (!this.key) {
          this.event('warn', 'Arm key switched off. Stand safed.');
          this.enter('safe');
          break;
        }
        const lost = this.permissives().find((p) => !p.ok);
        if (lost) {
          this.event('crit', `Permissive lost: ${lost.label} (${lost.detail}). ${this.state === 'countdown' ? 'Countdown recycled.' : 'Stand disarmed.'}`);
          this.enter('safe');
          break;
        }
        if (this.state === 'countdown' && !this.held) {
          this.countdownLeft--;
          if (this.countdownLeft <= 0) {
            this.fireT0 = t + this.dt; // the next sample is T+0, the valve's first open sample
            this.overFor.fill(0);
            this.trippedId = null;
            this.enter('firing');
            this.event('info', `T−0: main valve open. ${describeSequence(this.running)}.`);
          }
        }
        break;
      }
      case 'firing': {
        if (!this.key) {
          this.abort('Arm key switched off during the firing');
          break;
        }
        this.checkRedlines(t);
        if (this.state !== 'firing') break;
        const next = Math.round((t + this.dt - this.fireT0) * this.rate);
        if (next >= sequenceLength(this.running, this.rate) * this.rate - 0.5) {
          this.event('info', `Sequence complete at T+${sequenceLength(this.running, this.rate).toFixed(2)} s. Main valve closed. Purging.`);
          this.purgeAuto = true;
          this.enter('postfire');
        }
        break;
      }
      case 'postfire':
        if (t - this.since >= POST_PURGE_S) {
          this.purgeAuto = false;
          this.event('info', 'Post-fire purge complete. Stand SAFE.');
          this.enter('safe');
        }
        break;
      case 'abort':
        if (this.purgeAuto && t - this.since >= POST_PURGE_S) {
          this.purgeAuto = false;
          this.event('info', 'Abort purge complete. Press RESET to return the stand to SAFE.');
        }
        break;
    }
    this.noteChange(t + this.dt); // a change decided at this sample takes effect at the next
  }

  private checkRedlines(t: number): void {
    const steady = this.openSince >= 0 && t - this.openSince >= PC_LOW_AFTER_S;
    for (let i = 0; i < REDLINES.length; i++) {
      const r = REDLINES[i];
      if (!this.enabled.get(r.id) || (r.when === 'steady' && !steady)) {
        this.overFor[i] = 0;
        continue;
      }
      const v = r.measure === 'peak' ? this.peak[r.at] : this.now[r.at];
      const over = r.kind === 'hi' ? v > r.limit : v < r.limit;
      if (!over) {
        this.overFor[i] = 0;
        continue;
      }
      this.overFor[i] += this.dt;
      if (this.overFor[i] >= r.persistMs / 1000 - this.dt / 2) {
        this.trippedId = r.id;
        const shown = r.measure === 'peak' ? `${v.toFixed(1)} ${r.unit} peak` : `${v.toFixed(r.at === OF ? 2 : 1)}${r.unit ? ' ' + r.unit : ''}`;
        this.abort(`REDLINE ${r.tag} ${r.kind === 'hi' ? '>' : '<'} ${r.limit}${r.unit ? ' ' + r.unit : ''}: ${r.label} (${shown} for ${r.persistMs} ms)`);
        return;
      }
    }
  }

  private abort(reason: string): void {
    const tf = this.state === 'firing' ? ` at T+${(this.t - this.fireT0).toFixed(3)} s` : '';
    this.abortReason = reason;
    this.held = false;
    this.purgeAuto = true;
    this.enter('abort');
    this.event('crit', `ABORT${tf}. ${reason}. Main valve closed, purge on.`);
  }

  private enter(s: StandState): void {
    this.state = s;
    this.since = this.t;
    if (s !== 'countdown') this.held = false;
    if (s !== 'firing') this.overFor.fill(0);
  }

  private event(level: ConsoleEvent['level'], text: string): void {
    this.log.push({ t: this.t, level, text });
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
  }

  // ── operator commands ─────────────────────────────────────────────────────

  /** Act on an operator command. Refused commands are logged with the reason, as a real console would. */
  command(c: ConsoleCommand, t: number): void {
    this.t = t;
    if (!this.inControl) return;
    this.apply(c);
    this.noteChange(t);
  }

  private apply(c: ConsoleCommand): void {
    const locked = this.state !== 'safe' && this.state !== 'abort';
    const refuse = (why: string) => this.event('warn', `Refused: ${why}`);
    switch (c.cmd) {
      case 'key':
        if (c.on === this.key) return;
        this.key = c.on;
        this.event('cmd', `Arm key ${c.on ? 'ON' : 'OFF'}.`);
        return; // leaving armed or firing is handled in step()
      case 'area-clear':
        this.areaClear = c.on;
        this.event('cmd', c.on ? 'Test cell confirmed clear of personnel.' : 'Test cell no longer confirmed clear.');
        return;
      case 'valve': {
        if (locked) return refuse(`valves are locked out while the stand is ${STATE_LABEL[this.state]}.`);
        const v = VALVES.find((x) => x.id === c.valve)!;
        if (this.valves[c.valve] === c.open) return;
        this.valves[c.valve] = c.open;
        this.event('cmd', `${v.tag} ${v.name} ${c.open ? v.on : v.off}.`);
        return;
      }
      case 'setpoint': {
        if (locked) return refuse(`setpoints are locked out while the stand is ${STATE_LABEL[this.state]}.`);
        const p = Math.round(clamp(c.psia, SETPOINT_RANGE));
        this.setpoint[c.side] = p;
        this.event('cmd', `${c.side === 0 ? 'Ox' : 'Fuel'} regulator setpoint ${p} psia.`);
        return;
      }
      case 'sequence': {
        if (locked) return refuse(`the sequence cannot be changed while the stand is ${STATE_LABEL[this.state]}.`);
        const s = c.seq;
        const L = SEQUENCE_LIMITS;
        this.seq = {
          profile: s.profile === 'pulse' ? 'pulse' : 'steady',
          burnS: Math.round(clamp(s.burnS, L.burnS) * 100) / 100,
          pulseOnMs: Math.round(clamp(s.pulseOnMs, L.pulseOnMs)),
          pulseOffMs: Math.round(clamp(s.pulseOffMs, L.pulseOffMs)),
          pulses: Math.round(clamp(s.pulses, L.pulses)),
          countdownS: Math.round(clamp(s.countdownS, L.countdownS)),
        };
        this.event('cmd', `Sequence loaded: ${describeSequence(this.seq)}, T−${this.seq.countdownS} s countdown.`);
        return;
      }
      case 'redline': {
        const r = REDLINES.find((x) => x.id === c.id);
        if (!r) return;
        if (this.state === 'firing') return refuse('redlines cannot be inhibited during a firing.');
        this.enabled.set(r.id, c.enabled);
        this.event(c.enabled ? 'cmd' : 'warn', `Redline ${r.tag} ${r.kind.toUpperCase()} ${c.enabled ? 'enabled' : 'INHIBITED'}.`);
        return;
      }
      case 'arm': {
        if (this.state !== 'safe') return refuse(`ARM needs the stand SAFE (it is ${STATE_LABEL[this.state]}).`);
        const missing = this.permissives().filter((p) => !p.ok);
        if (missing.length) return refuse(`ARM. Permissives not met: ${missing.map((p) => p.label).join('; ')}.`);
        this.enter('armed');
        this.event('cmd', `Stand ARMED. Loaded: ${describeSequence(this.seq)}.`);
        return;
      }
      case 'disarm':
        if (this.state !== 'armed') return refuse('DISARM is only for an ARMED stand.');
        this.enter('safe');
        this.event('cmd', 'Stand disarmed. State SAFE.');
        return;
      case 'fire':
        if (this.state !== 'armed') return refuse('FIRE needs the stand ARMED.');
        this.running = { ...this.seq };
        this.countdownLeft = Math.round(this.running.countdownS / this.dt);
        this.enter('countdown');
        this.event('cmd', `FIRE. Countdown T−${this.running.countdownS} s started.`);
        return;
      case 'hold':
        if (this.state !== 'countdown' || this.held) return refuse('HOLD is only for a running countdown.');
        this.held = true;
        this.event('cmd', `Countdown HOLD at T−${(this.countdownLeft * this.dt).toFixed(1)} s.`);
        return;
      case 'resume':
        if (this.state !== 'countdown' || !this.held) return refuse('RESUME is only for a held countdown.');
        this.held = false;
        this.event('cmd', `Countdown resumed at T−${(this.countdownLeft * this.dt).toFixed(1)} s.`);
        return;
      case 'abort':
        this.abort('Operator ABORT');
        return;
      case 'reset':
        if (this.state !== 'abort') return refuse('RESET is only needed after an abort.');
        this.purgeAuto = false;
        this.abortReason = null;
        this.enter('safe');
        this.event('cmd', 'Abort reset. State SAFE.');
        return;
    }
  }

  // ── what the operator sees ────────────────────────────────────────────────

  permissives(): Permissive[] {
    const r = this.smooth;
    const tank = (side: 0 | 1): Permissive => {
      const v = r[side === 0 ? CH.PTANK_OX : CH.PTANK_FU];
      const set = this.setpoint[side];
      return {
        id: side === 0 ? 'tank-ox' : 'tank-fu',
        label: `${side === 0 ? 'Ox' : 'Fuel'} tank at setpoint ±${TANK_BAND_PSI} psi`,
        ok: Math.abs(v - set) <= TANK_BAND_PSI,
        detail: `${v.toFixed(1)} psia, set ${set}`,
      };
    };
    const vac = r[CH.P_CELL];
    return [
      { id: 'key', label: 'Arm key switch ON', ok: this.key, detail: this.key ? '' : 'key is OFF' },
      { id: 'area', label: 'Test cell clear of personnel', ok: this.areaClear, detail: this.areaClear ? '' : 'not confirmed' },
      { id: 'daq', label: 'DAQ recording', ok: this.daqLinked, detail: this.daqLinked ? 'HotFire is showing the stream' : 'no HotFire viewer is showing the stream' },
      { id: 'vac', label: `Cell vacuum below ${ARM_VACUUM_TORR} torr`, ok: vac < ARM_VACUUM_TORR, detail: `${vac.toFixed(2)} torr` },
      { id: 'he', label: 'Helium isolation open', ok: this.valves['he-iso'], detail: this.valves['he-iso'] ? '' : 'HV-101 is closed' },
      tank(0),
      tank(1),
      {
        id: 'vents',
        label: 'Tank vents closed',
        ok: !this.valves['vent-ox'] && !this.valves['vent-fu'],
        detail: [this.valves['vent-ox'] && 'VV-202 is open', this.valves['vent-fu'] && 'VV-302 is open'].filter(Boolean).join(', '),
      },
      { id: 'purge', label: 'Purge closed', ok: !this.purgeOpen, detail: this.purgeOpen ? (this.purgeAuto ? 'PG-401 open (controller purge)' : 'PG-401 is open') : '' },
    ];
  }

  /** Readings as shown: 100 ms average, and RMS for vibration. */
  readout(at: number): number {
    return at === CH.ACC_X || at === CH.ACC_Y ? Math.sqrt(Math.max(0, this.smooth[at])) : this.smooth[at];
  }

  clock(t: number): string {
    if (this.state === 'countdown') return `T−${Math.max(0, this.countdownLeft * this.dt).toFixed(1)} s`;
    if (this.state === 'firing') return `T+${Math.max(0, t - this.fireT0).toFixed(2)} s`;
    return '';
  }

  snapshot(t: number, maxEvents = 60): ConsoleSnapshot {
    const permissives = this.permissives();
    const steady = this.openSince >= 0 && t - this.openSince >= PC_LOW_AFTER_S;
    return {
      inControl: this.inControl,
      state: this.state,
      inState: t - this.since,
      clock: this.clock(t),
      held: this.held,
      key: this.key,
      areaClear: this.areaClear,
      valves: { ...this.valves },
      purgeAuto: this.purgeAuto,
      mainValve: this.lastCmd,
      setpoint: [this.setpoint[0], this.setpoint[1]],
      seq: { ...this.seq },
      seqLength: sequenceLength(this.seq, this.rate),
      permissives,
      armable: this.state === 'safe' && permissives.every((p) => p.ok),
      readouts: Array.from({ length: NUM_RAW + 1 }, (_, c) => this.readout(c)),
      redlines: REDLINES.map((r, i) => {
        const enabled = this.enabled.get(r.id)!;
        const watching = this.state === 'firing' && enabled && (r.when === 'firing' || steady);
        const v = watching ? (r.measure === 'peak' ? this.peak[r.at] : this.readout(r.at)) : null;
        return {
          id: r.id,
          tag: r.tag,
          label: r.label,
          unit: r.unit,
          kind: r.kind,
          limit: r.limit,
          enabled,
          watching,
          value: v,
          over: this.state === 'firing' && this.overFor[i] > 0,
          tripped: this.trippedId === r.id,
        };
      }),
      abortReason: this.abortReason,
      events: this.log.slice(-maxEvents).reverse(),
    };
  }

  /** Every event so far, oldest first (tests read this). */
  get events(): readonly ConsoleEvent[] {
    return this.log;
  }
}

/** A console for a spec's simulation: it reads the stand's sensors wherever the spec lists them. */
export function consoleFor(spec: EngineSpec): StandConsole | null {
  const sim = spec.simulation;
  if (!sim?.console) return null;
  const index = STAND_CONSOLE_SENSORS.map((id) => spec.sensors.findIndex((x) => x.id === id));
  if (index.some((i) => i < 0)) return null;
  if (CHANNELS.slice(0, NUM_RAW).some((c, i) => c.id !== STAND_CONSOLE_SENSORS[i])) throw new Error('the stand console sensor list is out of step with src/shared/channels.ts');
  return new StandConsole(sim.modelRate ?? 1000, index);
}
