/**
 * The stand controller behind the Game Master's operator console.
 *
 * On a real test stand the operator does not open the main valve. They set the
 * stand up (pressurant, tanks, chill-down, purge) while it is SAFE, turn the arm key,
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
 * What varies from stand to stand comes from the engine spec's `simulation.console`: the valves the
 * operator works, the setpoints, what ARM needs, the redlines and the readings. The controller sees only
 * what the DAQ sees: calibrated readings of the spec's sensors, scan by scan, with any sensor fault
 * applied, and the derived channels it computes from them with the spec's own formulas. A failed
 * sensor can therefore trip a redline, as it would on a real stand.
 *
 * It drives the engine spec's simulation (spec-sim.ts), scanning once per model step: in the 'console'
 * test mode the simulation takes the firing command from `valveCmd()` and hands the stand's plumbing
 * (each valve by tag, 1 open, and the setpoints) to the model as `stand`. Its sequences and countdowns
 * are counted in scans.
 */
import { STAND_STATES, standValves, type StandSnapshot, type StandStateName, type StandValve } from '../../shared/stand';
import { evaluate, parse, type Node } from '../../shared/spec/expr';
import { consoleVar } from '../../shared/spec/simulation';
import type { ConsoleDef, ConsoleRedlineDef, EngineSpec, PermissiveDef, SetpointDef } from '../../shared/spec/types';
import type { StandDriver } from './spec-sim';

/** The controller's states: the stand's firing-control states (src/shared/stand.ts) except 'auto'. */
export type StandState = Exclude<StandStateName, 'auto'>;

export const STATE_LABEL = Object.fromEntries(Object.entries(STAND_STATES).map(([k, v]) => [k, v.label])) as Record<StandState, string>;

/** A valve the operator works, with its words and where the automatic sequence keeps it. */
export interface ConsoleValve extends StandValve {
  auto: boolean;
  purge: boolean;
  closeAtFire: boolean;
}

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

/** Allowed ranges for the sequence, so a typo cannot load a 10-minute burn (the burn's upper limit is the spec's). */
export const SEQUENCE_LIMITS = {
  burnS: [0.1, 30],
  pulseOnMs: [10, 1000],
  pulseOffMs: [10, 2000],
  pulses: [1, 200],
  countdownS: [3, 30],
} as const;

export const DEFAULT_SEQUENCE: FireSequence = { profile: 'steady', burnS: 3, pulseOnMs: 50, pulseOffMs: 100, pulses: 20, countdownS: 5 };

/** Seconds the controller purges after a firing or an abort, unless the spec says otherwise. */
export const POST_PURGE_S = 3;
/** Seconds the valve must be open before the 'steady' redlines are watched, unless the spec says otherwise. */
export const STEADY_AFTER_S = 0.3;

export type ConsoleCommand =
  | { cmd: 'key'; on: boolean }
  | { cmd: 'area-clear'; on: boolean }
  | { cmd: 'valve'; valve: string; open: boolean }
  | { cmd: 'setpoint'; id: string; value: number }
  | { cmd: 'sequence'; seq: FireSequence }
  | { cmd: 'redline'; id: string; enabled: boolean }
  | { cmd: 'arm' }
  | { cmd: 'disarm' }
  | { cmd: 'fire' }
  | { cmd: 'hold' }
  | { cmd: 'resume' }
  | { cmd: 'abort' }
  | { cmd: 'reset' };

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
  decimals: number;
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
  /** The operator's valves by tag (the purge as commanded; purgeAuto says the controller is purging). */
  valves: Record<string, boolean>;
  purgeAuto: boolean;
  mainValve: 0 | 1;
  setpoints: Record<string, number>;
  seq: FireSequence;
  /** Seconds from the valve's first opening to its last closing. */
  seqLength: number;
  permissives: Permissive[];
  armable: boolean;
  /** Smoothed readings (100 ms) by channel id, the rms channels as RMS. */
  readouts: Record<string, number>;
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

/** A redline as the controller runs it: its channel's index, limit and display. */
interface Redline extends Required<Pick<ConsoleRedlineDef, 'kind' | 'persistMs' | 'label'>> {
  id: string;
  at: number;
  tag: string;
  unit: string;
  limit: number;
  decimals: number;
  peak: boolean;
  steady: boolean;
}

/** A channel of the spec as the console reads it. */
interface Chan {
  id: string;
  tag: string;
  unit: string;
  decimals: number;
  rms: boolean;
}

const decimalsOf = (step: number | undefined) => (step === undefined || step >= 1 ? 0 : Math.min(6, Math.ceil(-Math.log10(step) - 1e-9)));

export class StandConsole implements StandDriver {
  private readonly dt: number;
  private readonly rate: number;
  readonly def: ConsoleDef;
  /** The operator's valves, in the plumbing table's order. */
  readonly valveList: ConsoleValve[];
  readonly setpointList: SetpointDef[];
  /** Every channel the console reads: the spec's sensors, then its derived channels. */
  readonly channels: Chan[];
  private readonly index = new Map<string, number>();
  private readonly nSensors: number;
  private readonly derived: Array<{ at: number; expr: Node; when: Node | null }>;
  private readonly constants: Map<string, number>;
  private readonly redlines: Redline[];
  private readonly perms: Array<{ def: PermissiveDef; ok: Node }>;
  private readonly steadyAfter: number;
  private readonly purgeS: number;
  private readonly maxBurnS: number;
  private readonly purgeTags: string[];

  inControl = false;
  state: StandState = 'safe';
  private since = 0;
  key = false;
  areaClear = false;
  /** Set by the worker: a HotFire viewer is showing (and so recording) the stream. */
  daqLinked = true;
  /** The operator's valves by tag, as commanded. */
  readonly valves: Record<string, boolean> = {};
  /** Discretes changes not yet collected by the worker, with the simulation time they apply from. */
  private changes: Array<{ t: number; state: StandSnapshot }> = [];
  private lastKey = '';
  purgeAuto = false;
  readonly setpoints: Record<string, number> = {};
  seq: FireSequence;
  /** The sequence copied at FIRE, so edits cannot change a firing in progress. */
  private running: FireSequence;
  /** Countdown left, in samples, so T−0 falls on an exact sample. */
  private countdownLeft = 0;
  held = false;
  /** Time the sequence started, i.e. the first sample with the valve open. */
  private fireT0 = 0;
  private openSince = -1;
  private lastCmd: 0 | 1 = 0;
  abortReason: string | null = null;
  private trippedId: string | null = null;
  private readonly enabled: Map<string, boolean>;
  private readonly overFor: Float64Array;

  /** Latest reading per channel, the 100 ms smoothed reading (of x² for rms channels), and peak envelopes. */
  private readonly now: Float64Array;
  private readonly smooth: Float64Array;
  private readonly peak: Float64Array;
  private readonly kSmooth: number;
  private readonly kPeak: number;
  private primed = false;

  private readonly log: ConsoleEvent[] = [];
  private t = 0;

  /** `spec`: an engine spec with `simulation.console`; `scanRate`: scans per second (the simulation's model rate). */
  constructor(spec: EngineSpec, scanRate: number) {
    const def = spec.simulation!.console!;
    this.def = def;
    this.dt = 1 / scanRate;
    this.rate = scanRate;
    this.kSmooth = 1 - Math.exp(-this.dt / 0.1);
    this.kPeak = Math.exp(-this.dt / 0.02);
    const words = standValves(spec);
    this.valveList = def.valves.map((v) => ({ ...words[v.tag], auto: v.auto, purge: !!v.purge, closeAtFire: !!v.closeAtFire }));
    this.purgeTags = this.valveList.filter((v) => v.purge).map((v) => v.tag);
    this.setpointList = def.setpoints ?? [];
    const rms = new Set(def.rms ?? []);
    const all = [...spec.sensors, ...spec.derived];
    this.channels = all.map((c) => ({ id: c.id, tag: c.tag ?? c.id, unit: c.unit, decimals: c.display?.decimals ?? 1, rms: rms.has(c.id) }));
    all.forEach((c, i) => this.index.set(c.id, i));
    this.nSensors = spec.sensors.length;
    this.derived = spec.derived.map((d, k) => ({ at: this.nSensors + k, expr: parse(d.expression), when: d.when ? parse(d.when) : null }));
    this.constants = new Map(spec.constants.map((c) => [c.id, c.value]));
    this.redlines = def.redlines.map((r) => {
      const at = this.index.get(r.channel)!;
      const c = all[at];
      const ch = this.channels[at];
      return {
        id: r.id ?? `${ch.tag.replace(/[^A-Za-z0-9-]+/g, '')}-${r.kind}`.toLowerCase(),
        at,
        tag: ch.tag,
        unit: ch.unit,
        label: r.label,
        kind: r.kind,
        limit: r.limit ?? (r.kind === 'hi' ? c.redline!.hi! : c.redline!.lo!),
        decimals: ch.decimals,
        persistMs: r.persistMs,
        peak: !!r.peak,
        steady: !!r.steady,
      };
    });
    this.perms = def.permissives.map((p) => ({ def: p, ok: parse(p.ok) }));
    this.steadyAfter = def.steadyAfter ?? STEADY_AFTER_S;
    this.purgeS = def.purgeSeconds ?? POST_PURGE_S;
    this.maxBurnS = def.sequence?.maxBurnS ?? SEQUENCE_LIMITS.burnS[1];
    this.seq = {
      ...DEFAULT_SEQUENCE,
      burnS: def.sequence?.burnS ?? DEFAULT_SEQUENCE.burnS,
      countdownS: def.sequence?.countdownS ?? DEFAULT_SEQUENCE.countdownS,
    };
    this.running = { ...this.seq };
    this.enabled = new Map(this.redlines.map((r) => [r.id, true]));
    this.overFor = new Float64Array(this.redlines.length);
    const n = all.length;
    this.now = new Float64Array(n);
    this.smooth = new Float64Array(n);
    this.peak = new Float64Array(n);
    this.resetPlumbing();
  }

  /** Pulse trains are offered for this stand. */
  get pulses(): boolean {
    return this.def.sequence?.pulse ?? true;
  }

  /** The plumbing and setpoints the automatic sequence runs with (its physics assumes exactly this). */
  private resetPlumbing(): void {
    for (const v of this.valveList) this.valves[v.tag] = v.auto;
    for (const s of this.setpointList) this.setpoints[s.id] = s.value;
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
    this.resetPlumbing();
    this.purgeAuto = false;
    this.event('info', 'Control returned to the automatic sequence.');
    this.noteChange(t);
  }

  // ── discretes, as the stand's DAQ records them ────────────────────────────

  /** A valve's effective position: a purge valve counts as open while the controller purges. */
  isOpen(tag: string): boolean {
    return this.valves[tag] || (this.purgeAuto && this.purgeTags.includes(tag));
  }

  /** The controller is purging, or a purge valve is open. */
  get purgeOpen(): boolean {
    return this.purgeTags.some((t) => this.isOpen(t));
  }

  /** Firing-control state and valve positions now. */
  discretes(): StandSnapshot {
    const valves: Record<string, boolean> = {};
    for (const v of this.valveList) valves[v.tag] = this.isOpen(v.tag);
    return { stand: this.inControl ? this.state : 'auto', valves };
  }

  /** Record a change in the discretes, effective from simulation time t. Cheap enough to call every sample. */
  private noteChange(t: number): void {
    let key = this.inControl ? this.state : 'auto';
    for (const v of this.valveList) key += this.isOpen(v.tag) ? '1' : '0';
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.changes.push({ t, state: this.discretes() });
  }

  /** Changes since the last call, oldest first. */
  takeChanges(): Array<{ t: number; state: StandSnapshot }> {
    return this.changes.splice(0);
  }

  /** The plumbing for the model, packed for the simulation: each valve by tag (1 open), then the setpoints. */
  inputs(): string {
    const parts: Array<string | number> = [];
    for (const v of this.valveList) parts.push(v.tag, this.isOpen(v.tag) ? 1 : 0);
    for (const s of this.setpointList) parts.push(s.id, this.setpoints[s.id]);
    return parts.join('\x1f');
  }

  /** Main-valve command at time t. Only the sequencer opens the valve. */
  valveCmd(t: number): 0 | 1 {
    return this.state === 'firing' ? sequenceCmd(this.running, Math.round((t - this.fireT0) * this.rate), this.rate) : 0;
  }

  // ── once per sample ───────────────────────────────────────────────────────

  /** Take one scan of calibrated readings (EU, the spec's sensor order). Runs in every mode, so the readouts always work. */
  observe(eu: ArrayLike<number>, cmd: 0 | 1, t: number): void {
    const n = this.now;
    for (let c = 0; c < this.nSensors; c++) n[c] = eu[c];
    // the derived channels, as the GPU computes them: 0 where the condition fails or the result is not finite
    const env = (id: string) => {
      const at = this.index.get(id);
      return at !== undefined ? n[at] : (this.constants.get(id) ?? 0);
    };
    for (const d of this.derived) {
      const v = d.when && !evaluate(d.when, env) ? 0 : (evaluate(d.expr, env) as number);
      n[d.at] = Number.isFinite(v) ? v : 0;
    }
    if (!this.primed) {
      for (let c = 0; c < n.length; c++) this.smooth[c] = this.channels[c].rms ? n[c] * n[c] : n[c];
      this.primed = true;
    }
    const k = this.kSmooth;
    for (let c = 0; c < n.length; c++) {
      const x = this.channels[c].rms ? n[c] * n[c] : n[c];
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
          this.event('crit', `Permissive lost: ${lost.label}${lost.detail ? ` (${lost.detail})` : ''}. ${this.state === 'countdown' ? 'Countdown recycled.' : 'Stand disarmed.'}`);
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
            this.event('info', `T−0: ${this.def.mainValve.tag} ${this.def.mainValve.name} open. ${describeSequence(this.running)}.`);
            const shut = this.valveList.filter((v) => v.closeAtFire && this.valves[v.tag]);
            for (const v of shut) this.valves[v.tag] = false;
            if (shut.length) this.event('info', `Sequencer closed ${shut.map((v) => `${v.tag} ${v.name}`).join(', ')}.`);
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
          this.event('info', `Sequence complete at T+${sequenceLength(this.running, this.rate).toFixed(2)} s. ${this.def.mainValve.tag} closed.${this.purgeTags.length ? ' Purging.' : ''}`);
          this.purgeAuto = this.purgeTags.length > 0;
          this.enter('postfire');
        }
        break;
      }
      case 'postfire':
        if (t - this.since >= this.purgeS) {
          this.purgeAuto = false;
          this.event('info', `${this.purgeTags.length ? 'Post-fire purge complete' : 'Post-fire hold complete'}. Stand SAFE.`);
          this.enter('safe');
        }
        break;
      case 'abort':
        if (this.purgeAuto && t - this.since >= this.purgeS) {
          this.purgeAuto = false;
          this.event('info', 'Abort purge complete. Press RESET to return the stand to SAFE.');
        }
        break;
    }
    this.noteChange(t + this.dt); // a change decided at this sample takes effect at the next
  }

  private checkRedlines(t: number): void {
    const steady = this.openSince >= 0 && t - this.openSince >= this.steadyAfter;
    for (let i = 0; i < this.redlines.length; i++) {
      const r = this.redlines[i];
      if (!this.enabled.get(r.id) || (r.steady && !steady)) {
        this.overFor[i] = 0;
        continue;
      }
      const v = r.peak ? this.peak[r.at] : this.now[r.at];
      const over = r.kind === 'hi' ? v > r.limit : v < r.limit;
      if (!over) {
        this.overFor[i] = 0;
        continue;
      }
      this.overFor[i] += this.dt;
      if (this.overFor[i] >= r.persistMs / 1000 - this.dt / 2) {
        this.trippedId = r.id;
        const u = r.unit ? ' ' + r.unit : '';
        const shown = r.peak ? `${v.toFixed(1)}${u} peak` : `${v.toFixed(Math.max(1, r.decimals))}${u}`;
        this.abort(`REDLINE ${r.tag} ${r.kind === 'hi' ? '>' : '<'} ${r.limit}${u}: ${r.label} (${shown} for ${r.persistMs} ms)`);
        return;
      }
    }
  }

  private abort(reason: string): void {
    const tf = this.state === 'firing' ? ` at T+${(this.t - this.fireT0).toFixed(3)} s` : '';
    this.abortReason = reason;
    this.held = false;
    this.purgeAuto = this.purgeTags.length > 0;
    this.enter('abort');
    this.event('crit', `ABORT${tf}. ${reason}. ${this.def.mainValve.tag} closed${this.purgeTags.length ? ', purge on' : ''}.`);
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
        const v = this.valveList.find((x) => x.tag === c.valve);
        if (!v) return;
        if (locked) return refuse(`valves are locked out while the stand is ${STATE_LABEL[this.state]}.`);
        if (this.valves[v.tag] === c.open) return;
        this.valves[v.tag] = c.open;
        this.event('cmd', `${v.tag} ${v.name} ${c.open ? v.on : v.off}.`);
        return;
      }
      case 'setpoint': {
        const s = this.setpointList.find((x) => x.id === c.id);
        if (!s) return;
        if (locked) return refuse(`setpoints are locked out while the stand is ${STATE_LABEL[this.state]}.`);
        const step = s.step ?? 1;
        const v = Math.round(clamp(c.value, [s.min, s.max]) / step) * step;
        this.setpoints[s.id] = Number(v.toFixed(decimalsOf(step)));
        this.event('cmd', `${s.label} ${this.setpoints[s.id]}${s.unit ? ' ' + s.unit : ''}.`);
        return;
      }
      case 'sequence': {
        if (locked) return refuse(`the sequence cannot be changed while the stand is ${STATE_LABEL[this.state]}.`);
        const s = c.seq;
        const L = SEQUENCE_LIMITS;
        this.seq = {
          profile: s.profile === 'pulse' && this.pulses ? 'pulse' : 'steady',
          burnS: Math.round(clamp(s.burnS, [L.burnS[0], this.maxBurnS]) * 100) / 100,
          pulseOnMs: Math.round(clamp(s.pulseOnMs, L.pulseOnMs)),
          pulseOffMs: Math.round(clamp(s.pulseOffMs, L.pulseOffMs)),
          pulses: Math.round(clamp(s.pulses, L.pulses)),
          countdownS: Math.round(clamp(s.countdownS, L.countdownS)),
        };
        this.event('cmd', `Sequence loaded: ${describeSequence(this.seq)}, T−${this.seq.countdownS} s countdown.`);
        return;
      }
      case 'redline': {
        const r = this.redlines.find((x) => x.id === c.id);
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

  /** The value a permissive's formula or detail sees for a name. */
  private look = (id: string): number => {
    const at = this.index.get(id);
    if (at !== undefined) return this.readoutAt(at);
    if (id in this.setpoints) return this.setpoints[id];
    const c = this.constants.get(id);
    if (c !== undefined) return c;
    const v = this.valveList.find((x) => consoleVar(x.tag) === id);
    return v && this.isOpen(v.tag) ? 1 : 0;
  };

  /** A detail template with each {name} as its value. */
  private fill(text: string): string {
    return text.replace(/\{([^}]*)\}/g, (_, id: string) => {
      const at = this.index.get(id);
      if (at !== undefined) return this.readoutAt(at).toFixed(this.channels[at].decimals);
      const s = this.setpointList.find((x) => x.id === id);
      return s ? this.setpoints[id].toFixed(decimalsOf(s.step ?? 1)) : '';
    });
  }

  permissives(): Permissive[] {
    const own: Permissive[] = [
      { id: 'key', label: 'Arm key switch ON', ok: this.key, detail: this.key ? '' : 'key is OFF' },
      { id: 'area', label: 'Test cell clear of personnel', ok: this.areaClear, detail: this.areaClear ? '' : 'not confirmed' },
      { id: 'daq', label: 'DAQ recording', ok: this.daqLinked, detail: this.daqLinked ? 'HotFire is showing the stream' : 'no HotFire viewer is showing the stream' },
    ];
    return own.concat(
      this.perms.map(({ def, ok }) => {
        const met = evaluate(ok, this.look) === true;
        const text = !met && def.failing !== undefined ? def.failing : (def.detail ?? '');
        return { id: def.id, label: def.label, ok: met, detail: this.fill(text) };
      }),
    );
  }

  private readoutAt(at: number): number {
    return this.channels[at].rms ? Math.sqrt(Math.max(0, this.smooth[at])) : this.smooth[at];
  }

  /** A channel's reading as shown: its 100 ms average, or RMS for the rms channels. */
  readout(id: string): number {
    const at = this.index.get(id);
    return at === undefined ? NaN : this.readoutAt(at);
  }

  clock(t: number): string {
    if (this.state === 'countdown') return `T−${Math.max(0, this.countdownLeft * this.dt).toFixed(1)} s`;
    if (this.state === 'firing') return `T+${Math.max(0, t - this.fireT0).toFixed(2)} s`;
    return '';
  }

  snapshot(t: number, maxEvents = 60): ConsoleSnapshot {
    const permissives = this.permissives();
    const steady = this.openSince >= 0 && t - this.openSince >= this.steadyAfter;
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
      setpoints: { ...this.setpoints },
      seq: { ...this.seq },
      seqLength: sequenceLength(this.seq, this.rate),
      permissives,
      armable: this.state === 'safe' && permissives.every((p) => p.ok),
      readouts: Object.fromEntries(this.def.readouts.map((id) => [id, this.readout(id)])),
      redlines: this.redlines.map((r, i) => {
        const enabled = this.enabled.get(r.id)!;
        const watching = this.state === 'firing' && enabled && (!r.steady || steady);
        const v = watching ? (r.peak ? this.peak[r.at] : this.readoutAt(r.at)) : null;
        return {
          id: r.id,
          tag: r.tag,
          label: r.label,
          unit: r.unit,
          kind: r.kind,
          limit: r.limit,
          decimals: r.decimals,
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

/** A console for a spec whose simulation has one. */
export function consoleFor(spec: EngineSpec): StandConsole | null {
  const sim = spec.simulation;
  if (!sim?.console) return null;
  return new StandConsole(spec, sim.modelRate ?? 1000);
}
