/**
 * Hot-fire stand simulator: the stand-in for a real DAQ.
 *
 * Models a ~100 lbf (445 N) MMH / MON-3 bipropellant thruster on a vacuum
 * test stand and produces 16 channels of raw 16-bit ADC counts at a fixed
 * sample rate. Physics is simplified but shaped like real hot-fire data:
 * valve lag, chamber-pressure rise time, combustion roughness and chug,
 * load-cell ringing at the stand's natural frequency, water hammer on valve
 * close, slow thermocouple response, structural vibration resonances, and
 * vacuum-cell back-pressure. The Game Master's faults (faults.ts) act on this
 * physics, or on what individual sensors report.
 *
 * Everything downstream of `generate()` (calibration, derived values,
 * statistics, plotting, FFT) happens on the GPU.
 */
import { ADC_MAX, CH, CHANNELS, ENGINE, NUM_RAW, euToCounts, evalCal } from '../../shared/channels';
import { FEED_MODEL, NOMINAL } from '../../shared/operating-point';
import { FAULT_BY_KIND, defaultSpec, param, type FaultSnapshot, type FaultSpec, type FaultState, type ParamValue } from './faults';
import { Rng } from './random';
import { STATE_LABEL, StandConsole, type ConsoleCommand } from './console';

export type Anomaly = 'hard-start' | 'fuel-starvation';

export type PhaseId = 'prefire' | 'burn' | 'coast' | 'pulse' | 'purge';
/**
 * 'auto' runs the full sequence on a loop; a phase id holds the stand in that phase;
 * 'console' hands the stand to the operator console (console.ts).
 */
export type TestMode = 'auto' | PhaseId | 'console';

export interface Phase {
  id: PhaseId;
  /** Status-pill text. */
  name: string;
  /** Drop-down text. */
  label: string;
  /** Start and end within the auto sequence, seconds. */
  start: number;
  until: number;
  /** Main valve command, given seconds since the phase began. */
  valve: (tPhase: number) => 0 | 1;
}

/** One 14-second test sequence. In auto mode it repeats forever. */
export const PHASES: Phase[] = [
  { id: 'prefire', name: 'PRE-FIRE · tanks pressurised', label: 'Pre-fire', start: 0, until: 1.5, valve: () => 0 },
  { id: 'burn', name: 'STEADY-STATE BURN', label: 'Steady-state burn', start: 1.5, until: 4.5, valve: () => 1 },
  { id: 'coast', name: 'COAST', label: 'Coast', start: 4.5, until: 6.5, valve: () => 0 },
  { id: 'pulse', name: 'PULSE MODE · 50 ms on / 100 ms off', label: 'Pulse mode', start: 6.5, until: 9.5, valve: (tp) => ((tp % 0.15) < 0.05 ? 1 : 0) },
  { id: 'purge', name: 'PURGE · cool-down', label: 'Purge', start: 9.5, until: 14, valve: () => 0 },
];
export const SEQUENCE_PERIOD_S = 14;

/** Seconds a quick anomaly (the Game Master's one-click buttons) lasts at most (it also ends at shutdown). */
const MAX_ANOMALY_S = 3;

// ── feed-system model, per side: [oxidiser, fuel] ────────────────────────────
const NOM_FLOW = [NOMINAL.ox_gps, NOMINAL.fu_gps];
const NOM_TOTAL = NOMINAL.ox_gps + NOMINAL.fu_gps;
const { tankSet: TANK_SET, droop: TANK_DROOP, tankFiring: TANK_FIRING, injDrop: INJ_DROP, feedDrop: FEED_DROP, leakSagPsiPerGps: LEAK_SAG_PSI_PER_GPS } = FEED_MODEL;
/** Nozzle exit area (area ratio 40), m². Cell back-pressure above normal pushes on it. */
const EXIT_AREA_M2 = 40 * ENGINE.throatArea_m2;
const TORR_TO_PA = 133.322;
/** Atmospheric pressure: where a vented run tank ends up, psia. */
const ATM_PSIA = 14.7;
/** Helium fill rate through the regulator, and its self-relief rate, psi/s. */
const REG_FILL_PSI_S = 60;
const REG_RELIEF_PSI_S = 100;
/** Locked-up tank (no helium feed): pressure falls by this fraction per second at nominal flow as the ullage expands. */
const BLOWDOWN_PER_S = 0.04;
/** GN₂ purge pressure in the injector manifolds with the main valve shut, psia, and the gas it adds to the cell (fraction of nominal engine flow). */
const PURGE_PSIA = 35;
const PURGE_GAS = 0.03;
/** Full-scale span of each raw channel in engineering units, for sensor-noise amplitudes. */
const SPAN = CHANNELS.map((c) => evalCal(c.cal, ADC_MAX) - evalCal(c.cal, 0));

/** Second-order resonator (RBJ band-pass biquad), used to colour noise. */
class BandPass {
  private b0: number; private b2: number; private a1: number; private a2: number;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  /** Multiply the output by this to get unit standard deviation from unit white noise. */
  readonly norm: number;
  constructor(f0: number, q: number, fs: number) {
    const w = (2 * Math.PI * f0) / fs;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w)) / a0;
    this.a2 = (1 - alpha) / a0;
    this.norm = 1 / Math.sqrt((Math.PI * f0) / (q * fs));
  }
  step(x: number): number {
    const y = this.b0 * x + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

interface FaultInstance {
  uid: string;
  spec: FaultSpec;
  source: string;
  /** Set for faults added by the one-click anomaly buttons. */
  tag?: Anomaly;
  state: FaultState;
  addedAt: number;
  startedAt: number;
  endedAt: number;
  /** Per-fault memory: oscillator phase, held value, erosion so far, glitch timer. */
  mem: { phase: number; held: number | null; growth: number; glitchUntil: number; glitchHigh: boolean };
}

/** Everything the active faults do to the physics, summed for one sample. */
class Effects {
  flowMul = [1, 1];
  injClog = [false, false];
  leakFeed = [0, 0];
  leakManifold = [0, 0];
  cav = [0, 0];
  /** Gas (helium) volume fraction in each propellant line, 0–0.9. */
  gas = [0, 0];
  regOffset = [0, 0];
  valveMax = 1;
  valveMin = 0;
  valveTau = 0.0025;
  /** Oscillation added to Pc and the injector pressures, as a fraction of nominal Pc. */
  pcOsc = 0;
  injOsc = 0;
  /** Extra acceleration on X and Y, g. */
  acc = [0, 0];
  noLight = 0;
  throatMul = 1;
  coolingExtra = 0;
  mountHz = 110;
  mountZeta = 0.12;
  vacTrip = false;
  reset(): this {
    this.flowMul[0] = this.flowMul[1] = 1;
    this.injClog[0] = this.injClog[1] = false;
    this.leakFeed[0] = this.leakFeed[1] = 0;
    this.leakManifold[0] = this.leakManifold[1] = 0;
    this.cav[0] = this.cav[1] = 0;
    this.gas[0] = this.gas[1] = 0;
    this.regOffset[0] = this.regOffset[1] = 0;
    this.acc[0] = this.acc[1] = 0;
    this.valveMax = 1;
    this.valveMin = 0;
    this.valveTau = 0.0025;
    this.pcOsc = this.injOsc = this.noLight = this.coolingExtra = 0;
    this.throatMul = 1;
    this.mountHz = 110;
    this.mountZeta = 0.12;
    this.vacTrip = false;
    return this;
  }
}

const sides = (v: ParamValue): number[] => (v === 'both' ? [0, 1] : v === 'fu' ? [1] : [0]);

export class HotFireSimulator {
  readonly dt: number;
  /** Simulated time since start, seconds. */
  t = 0;
  private rng: Rng;

  // state
  private valvePos = 0;
  private lastCmd = 0;
  private pTank = [...TANK_SET];
  private flow = [0, 0];
  private meterFrac = 0;
  private chamberFrac = 0;
  private pc = 0;
  private lcPos = 0;
  private lcVel = 0;
  private tWall = 20;
  private tThroat = 20;
  private tOxFeed = 21;
  private tFuFeed = 22;
  private pCell = 0.3;
  private hammerAmp = 0;
  private hammerT0 = 0;
  private hardStartT0 = -1;
  private hardStartPsi = 140;
  private readonly vib: BandPass[][];
  private readonly cavHf: BandPass[];
  private readonly cavLf: BandPass[];
  private readonly cavBurst: BandPass;
  private readonly gasLf: BandPass[];
  /** Gas fraction as the flowmeter sees it (same 4 ms lag as the liquid flow). */
  private gasMeter = [0, 0];

  // faults
  private list: FaultInstance[] = [];
  private nextId = 0;
  private sensorByCh: FaultInstance[][] = Array.from({ length: NUM_RAW }, () => []);
  private readonly fx = new Effects();

  // test mode
  private mode: TestMode = 'auto';
  private modeT0 = 0;
  /** The stand controller the operator console drives. It watches the readings in every mode. */
  readonly stand: StandConsole;
  /** This sample's calibrated readings, exactly as the DAQ reports them. */
  private readonly daq = new Float64Array(NUM_RAW);

  constructor(readonly sampleRate: number, seed = 42) {
    this.dt = 1 / sampleRate;
    this.rng = new Rng(seed);
    this.stand = new StandConsole(sampleRate);
    this.vib = [0, 1].map(() => [
      new BandPass(2100, 12, sampleRate),
      new BandPass(3650, 18, sampleRate),
      new BandPass(420, 6, sampleRate),
    ]);
    this.cavHf = [0, 1].map(() => new BandPass(5500, 2.5, sampleRate));
    this.cavLf = [0, 1].map(() => new BandPass(40, 1.5, sampleRate));
    this.cavBurst = new BandPass(25, 0.7, sampleRate);
    this.gasLf = [0, 1].map(() => new BandPass(25, 0.7, sampleRate));
  }

  // ── faults ────────────────────────────────────────────────────────────────

  /** Add a fault. Returns its id. It is 'armed' until its start condition is met. */
  addFault(spec: FaultSpec, source = 'gm', uid?: string, tag?: Anomaly): string {
    if (!FAULT_BY_KIND[spec.kind]) throw new Error(`Unknown fault "${spec.kind}"`);
    const id = uid ?? `f${++this.nextId}`;
    this.list.push({
      uid: id,
      spec: { kind: spec.kind, params: { ...spec.params }, timing: { ...spec.timing } },
      source,
      tag,
      state: 'armed',
      addedAt: this.t,
      startedAt: -1,
      endedAt: -1,
      mem: { phase: 0, held: null, growth: 0, glitchUntil: -1, glitchHigh: true },
    });
    return id;
  }

  /** End one fault now. */
  clearFault(uid: string): void {
    const f = this.list.find((q) => q.uid === uid);
    if (f && f.state !== 'ended') this.end(f);
  }

  clearAllFaults(): void {
    this.list.filter((f) => f.state !== 'ended').forEach((f) => this.end(f));
  }

  /** Every fault, newest first, in a form that can be sent between pages. */
  get faults(): FaultSnapshot[] {
    return this.list
      .map((f) => ({
        uid: f.uid,
        kind: f.spec.kind,
        params: { ...f.spec.params },
        timing: { ...f.spec.timing },
        source: f.source,
        state: f.state,
        level: f.state === 'active' ? this.level(f, this.t) : 0,
        addedAt: f.addedAt,
        activeFor: f.startedAt >= 0 ? (f.state === 'ended' ? f.endedAt : this.t) - f.startedAt : null,
      }))
      .reverse();
  }

  /** One-click anomalies (Game Master quick buttons): next firing, one firing, at most 3 s. */
  inject(a: Anomaly): string {
    const spec = a === 'hard-start' ? defaultSpec('hard-start') : { ...defaultSpec('clog'), params: { side: 'fu', location: 'filter', severity: 28 } };
    spec.timing = { start: 'firing', delayS: 0, rampS: 0, durationS: MAX_ANOMALY_S, endAtShutdown: true };
    return this.addFault(spec, 'quick', undefined, a);
  }

  /** Legacy anomalies that are armed or active. */
  get armed(): Anomaly[] {
    return this.list.filter((f) => f.tag && f.state !== 'ended').map((f) => f.tag!);
  }

  private level(f: FaultInstance, t: number): number {
    const r = f.spec.timing.rampS;
    return r > 0 ? Math.min(1, Math.max(0, (t - f.startedAt) / r)) : 1;
  }

  private end(f: FaultInstance): void {
    f.state = 'ended';
    f.endedAt = this.t;
    this.rebuildSensorIndex();
    const ended = this.list.filter((q) => q.state === 'ended');
    if (ended.length > 40) this.list.splice(this.list.indexOf(ended[0]), 1);
  }

  private rebuildSensorIndex(): void {
    this.sensorByCh.forEach((l) => (l.length = 0));
    for (const f of this.list) {
      if (f.state === 'active' && f.spec.kind.startsWith('sensor-')) this.sensorByCh[Number(param(f.spec, 'channel'))].push(f);
    }
  }

  /** Start and stop faults at this sample. */
  private lifecycle(t: number, cmd: 0 | 1): void {
    const rising = cmd === 1 && this.lastCmd === 0;
    const shutdown = cmd === 0 && this.lastCmd === 1 && this.valveCmd(t + 0.12) === 0;
    let changed = false;
    for (const f of this.list) {
      const tm = f.spec.timing;
      if (f.state === 'armed') {
        if (t - f.addedAt < tm.delayS) continue;
        const go = tm.start === 'now' || (tm.start === 'firing' && cmd === 1) || (tm.start === 'next-ignition' && rising);
        if (!go) continue;
        f.state = 'active';
        f.startedAt = t;
        changed = true;
        if (f.spec.kind === 'hard-start' && cmd === 1) this.lightHard(f, t);
      } else if (f.state === 'active') {
        if (f.spec.kind === 'hard-start' && rising) this.lightHard(f, t); // every pulse of a train
        if ((tm.durationS > 0 && t - f.startedAt >= tm.durationS) || (tm.endAtShutdown && shutdown)) {
          this.end(f);
          changed = true;
        }
      }
    }
    if (changed) this.rebuildSensorIndex();
  }

  private lightHard(f: FaultInstance, t: number): void {
    this.hardStartT0 = t + Number(param(f.spec, 'delay')) / 1000;
    this.hardStartPsi = Number(param(f.spec, 'spike'));
  }

  /** Sum what the active faults do to the physics at time t. */
  private collect(t: number): Effects {
    const fx = this.fx.reset();
    const dt = this.dt;
    const firing = this.chamberFrac;
    for (const f of this.list) {
      if (f.state !== 'active') continue;
      const lvl = this.level(f, t);
      const s = f.spec;
      const num = (k: string) => Number(param(s, k));
      switch (s.kind) {
        case 'leak':
          for (const i of sides(param(s, 'side'))) {
            if (param(s, 'location') === 'manifold') fx.leakManifold[i] += num('rate') * lvl;
            else fx.leakFeed[i] += num('rate') * lvl;
          }
          break;
        case 'clog':
          for (const i of sides(param(s, 'side'))) {
            fx.flowMul[i] *= 1 - (num('severity') / 100) * lvl;
            if (param(s, 'location') === 'injector') fx.injClog[i] = true;
          }
          break;
        case 'cavitation':
          for (const i of sides(param(s, 'side'))) {
            const k = (num('intensity') / 100) * lvl;
            fx.cav[i] = Math.max(fx.cav[i], k);
            fx.flowMul[i] *= 1 - 0.15 * k;
          }
          break;
        case 'gas-ingestion':
          for (const i of sides(param(s, 'side'))) {
            if (param(s, 'mode') === 'slug') {
              // a slug of ullage gas, 20–60 ms long, 85 % gas by volume, arriving at random
              if (t >= f.mem.glitchUntil && this.rng.next() < num('rate') * lvl * dt) f.mem.glitchUntil = t + this.rng.uniform(0.02, 0.06);
              if (t < f.mem.glitchUntil) fx.gas[i] = Math.max(fx.gas[i], 0.85);
            } else {
              fx.gas[i] = Math.max(fx.gas[i], (num('void') / 100) * lvl);
            }
          }
          break;
        case 'regulator': {
          const sign = param(s, 'mode') === 'droop' ? -1 : 1;
          for (const i of sides(param(s, 'side'))) fx.regOffset[i] += sign * num('magnitude') * lvl;
          break;
        }
        case 'valve': {
          const pos = num('position') / 100;
          const mode = param(s, 'mode');
          if (mode === 'fail-close') fx.valveMin = Math.max(fx.valveMin, pos * lvl);
          else if (mode === 'stuck') fx.valveMax = Math.min(fx.valveMax, 1 + (pos - 1) * lvl);
          else fx.valveTau = Math.max(fx.valveTau, (num('stroke') / 1000 / 3) * lvl);
          break;
        }
        case 'chug': {
          f.mem.phase += 2 * Math.PI * num('hz') * dt;
          const osc = (num('amplitude') / 100) * lvl * Math.sin(f.mem.phase);
          fx.pcOsc += osc;
          fx.injOsc -= 0.6 * osc;
          fx.acc[0] += 10 * osc * firing;
          fx.acc[1] += 6 * osc * firing;
          break;
        }
        case 'acoustic': {
          f.mem.phase += 2 * Math.PI * num('hz') * dt;
          const osc = (num('amplitude') / 100) * lvl * Math.sin(f.mem.phase);
          fx.pcOsc += osc;
          fx.acc[0] += 160 * osc * firing;
          fx.acc[1] += 120 * osc * firing;
          fx.coolingExtra += 15 * num('amplitude') * lvl; // scrubbing raises wall heat flux
          break;
        }
        case 'no-light':
          fx.noLight = Math.max(fx.noLight, lvl);
          break;
        case 'throat-erosion':
          f.mem.growth = Math.min(0.6, f.mem.growth + (num('rate') / 100) * lvl * firing * dt);
          fx.throatMul *= 1 + f.mem.growth;
          break;
        case 'cooling-loss':
          fx.coolingExtra += num('extra') * lvl;
          break;
        case 'loose-mount':
          fx.mountHz = 110 + (num('hz') - 110) * lvl;
          fx.mountZeta = 0.12 - 0.09 * lvl;
          break;
        case 'vibration': {
          const hz = num('hz') * (1 + (num('wander') / 100) * Math.sin(2 * Math.PI * 0.25 * t));
          f.mem.phase += 2 * Math.PI * hz * dt;
          const a = num('amplitude') * lvl * Math.sin(f.mem.phase) * (param(s, 'source') === 'firing' ? firing : 1);
          const axis = param(s, 'axis');
          if (axis !== 'y') fx.acc[0] += a;
          if (axis !== 'x') fx.acc[1] += a;
          break;
        }
        case 'vacuum-pump':
          fx.vacTrip = true;
          break;
        default:
          break; // sensor faults act on the readings, in applySensors(); hard start is an event
      }
    }
    return fx;
  }

  /** Sensor and DAQ faults: change what one channel reports, not the physics. */
  private applySensors(list: FaultInstance[], ch: number, eu: number, t: number): number {
    for (const f of list) {
      const s = f.spec;
      const lvl = this.level(f, t);
      const num = (k: string) => Number(param(s, k));
      switch (s.kind) {
        case 'sensor-open':
          eu = param(s, 'rail') === 'low' ? -Infinity : Infinity; // clamps to 0 or 65535 counts
          break;
        case 'sensor-stuck':
          if (f.mem.held === null) f.mem.held = eu;
          eu = f.mem.held;
          break;
        case 'sensor-drift':
          eu += num('rate') * (t - f.startedAt);
          break;
        case 'sensor-bias':
          eu = eu * (1 + (lvl * num('gain')) / 100) + lvl * num('offset');
          break;
        case 'sensor-noise': {
          const a = ((lvl * num('amplitude')) / 100) * SPAN[ch];
          const w = 2 * Math.PI * num('hz') * t;
          eu += a * (Math.sin(w) + 0.35 * Math.sin(3 * w)) + 0.4 * a * this.rng.gauss();
          break;
        }
        case 'sensor-intermittent':
          if (t >= f.mem.glitchUntil && this.rng.next() < num('rate') * lvl * this.dt) {
            f.mem.glitchUntil = t + this.rng.uniform(0.001, 0.02);
            f.mem.glitchHigh = this.rng.next() < 0.5;
          }
          if (t < f.mem.glitchUntil) eu = f.mem.glitchHigh ? Infinity : -Infinity;
          break;
      }
    }
    return eu;
  }

  // ── test sequence ─────────────────────────────────────────────────────────

  /** Run the full sequence ('auto'), or hold the stand in one phase from now on. */
  setMode(mode: TestMode): void {
    if (mode === 'console' && this.mode !== 'console') this.stand.takeControl(this.t);
    if (mode !== 'console') this.stand.releaseControl(this.t);
    this.mode = mode;
    this.modeT0 = this.t;
  }

  /** An operator command for the stand controller. Ignored unless the console has control. */
  console(c: ConsoleCommand): void {
    this.stand.command(c, this.t);
  }

  /** The main valve is commanded open. */
  get firing(): boolean {
    return this.lastCmd === 1;
  }

  get testMode(): TestMode {
    return this.mode;
  }

  /**
   * The phase at time t, seconds since it began, and whether it is being held.
   * Under the operator console there is no phase: `phase` is null and `name` is the stand state.
   */
  status(t = this.t): { phase: Phase | null; name: string; tPhase: number; held: boolean } {
    if (this.mode === 'auto') {
      const tm = t % SEQUENCE_PERIOD_S;
      const phase = PHASES.find((p) => tm < p.until)!;
      return { phase, name: phase.name, tPhase: tm - phase.start, held: false };
    }
    if (this.mode === 'console') {
      const c = this.stand;
      const name = `OPERATOR · ${STATE_LABEL[c.state]}${c.held ? ' · HOLD' : ''}`;
      return { phase: null, name, tPhase: t - this.modeT0, held: false };
    }
    const phase = PHASES.find((p) => p.id === this.mode)!;
    return { phase, name: phase.name, tPhase: t - this.modeT0, held: true };
  }

  phase(t = this.t): string {
    const s = this.status(t);
    return s.held ? `${s.name} · held` : s.name;
  }

  private valveCmd(t: number): 0 | 1 {
    if (this.mode === 'console') return this.stand.valveCmd(t);
    const s = this.status(t);
    return s.phase!.valve(s.tPhase);
  }

  // ── physics ───────────────────────────────────────────────────────────────

  /**
   * One run tank under the operator console. A vent valve wins: the tank blows down to
   * atmosphere. With helium reaching it, the self-relieving regulator drives it to the
   * setpoint (filling at most REG_FILL_PSI_S, relieving at most REG_RELIEF_PSI_S). With
   * no helium the tank is locked up and loses pressure as propellant leaves it.
   */
  private operatedTank(s: 0 | 1, op: StandConsole, set: number, lag: (x: number, target: number, tau: number) => number): number {
    const p = this.pTank[s];
    const dt = this.dt;
    if (op.vented(s)) return lag(p, ATM_PSIA, 1.5);
    if (op.pressurised(s)) return Math.min(p + REG_FILL_PSI_S * dt, Math.max(p - REG_RELIEF_PSI_S * dt, lag(p, set, 0.08)));
    return Math.max(ATM_PSIA, p - (BLOWDOWN_PER_S * p * (this.flow[s] / NOM_FLOW[s]) + LEAK_SAG_PSI_PER_GPS * this.fx.leakFeed[s]) * dt);
  }

  /**
   * Advance `n` samples. Returns raw ADC counts, channel-major:
   *   out[ch * n + i]  for ch in 0..15, i in 0..n-1
   */
  generate(n: number): Uint32Array {
    const out = new Uint32Array(NUM_RAW * n);
    const dt = this.dt;
    const g = () => this.rng.gauss();
    const lag = (x: number, target: number, tau: number) => x + (target - x) * (1 - Math.exp(-dt / tau));
    const write = (ch: number, i: number, eu: number) => {
      const sensorFaults = this.sensorByCh[ch];
      if (sensorFaults.length) eu = this.applySensors(sensorFaults, ch, eu, this.t);
      const counts = euToCounts(CHANNELS[ch].cal, eu);
      out[ch * n + i] = counts;
      this.daq[ch] = evalCal(CHANNELS[ch].cal, counts);
    };
    const op = this.mode === 'console' ? this.stand : null;
    const PC = NOMINAL.pc_psia;

    for (let i = 0; i < n; i++) {
      const t = this.t;
      const cmd = this.valveCmd(t);
      if (this.list.length) this.lifecycle(t, cmd);

      // valve close: water hammer in the feed lines
      if (cmd === 0 && this.lastCmd === 1) {
        this.hammerAmp = 18;
        this.hammerT0 = t;
      }
      this.lastCmd = cmd;
      const fx = this.collect(t);

      // valve: first-order, 2.5 ms (faults can cap it, hold it open or slow it)
      this.valvePos = lag(this.valvePos, cmd ? fx.valveMax : fx.valveMin, fx.valveTau);
      const v = this.valvePos;

      // run tanks and flows. The regulator holds the tank pressure, which sags with flow and
      // with any feed-line leak; flow follows √ΔP between tank and chamber. Meters lag 4 ms.
      const cavLf = [0, 0];
      for (const s of [0, 1]) {
        const set = (op ? op.setpoint[s] : TANK_SET[s]) - TANK_DROOP[s] * this.meterFrac + fx.regOffset[s] - LEAK_SAG_PSI_PER_GPS * fx.leakFeed[s];
        if (!op) this.pTank[s] = lag(this.pTank[s], set, 0.08);
        else this.pTank[s] = this.operatedTank(s as 0 | 1, op, set, lag);
        const drive = Math.sqrt(Math.max(0, this.pTank[s] - PC) / (TANK_FIRING[s] - PC));
        if (fx.cav[s] > 0) cavLf[s] = this.cavLf[s].step(g()) * this.cavLf[s].norm;
        const flicker = 1 + 0.08 * fx.cav[s] * cavLf[s];
        // Helium in the line takes up volume the orifices would pass as liquid: liquid flow × (1 − gas
        // fraction). Bubbly gas fraction wanders ±30 % at low frequency; slugs arrive whole.
        let gasFrac = fx.gas[s];
        if (gasFrac > 0 && gasFrac < 0.85) gasFrac = Math.min(0.9, Math.max(0, gasFrac * (1 + 0.3 * this.gasLf[s].step(g()) * this.gasLf[s].norm)));
        this.gasMeter[s] = lag(this.gasMeter[s], gasFrac, 0.004);
        this.flow[s] = lag(this.flow[s], NOM_FLOW[s] * v * fx.flowMul[s] * drive * flicker * (1 - gasFrac), 0.004);
      }
      // A turbine flowmeter measures volume and assumes it is all liquid: it reads liquid ÷ (1 − gas
      // fraction), and its rotor over-speeds in gas by a further (1 + 0.6·gas²).
      const metered = [0, 1].map((s) => (this.flow[s] / (1 - this.gasMeter[s])) * (1 + 0.6 * this.gasMeter[s] ** 2));
      const chamberFlow = [0, 1].map((s) => Math.max(0, this.flow[s] - fx.leakManifold[s] * v));
      this.meterFrac = (this.flow[0] + this.flow[1]) / NOM_TOTAL;
      const flowFrac = (chamberFlow[0] + chamberFlow[1]) / NOM_TOTAL;
      this.chamberFrac = flowFrac;

      // chamber pressure follows chamber flow (6 ms) and falls if the throat has grown;
      // plus roughness, the 420 Hz chug, and any instability
      this.pc = lag(this.pc, (PC * flowFrac * (1 - 0.93 * fx.noLight)) / fx.throatMul, 0.006);
      let pc = this.pc * (1 + 0.008 * g()) + 0.9 * flowFrac * Math.sin(2 * Math.PI * 420 * t) + fx.pcOsc * PC * flowFrac;
      if (this.hardStartT0 >= 0 && t >= this.hardStartT0) {
        const age = t - this.hardStartT0;
        pc += this.hardStartPsi * Math.exp(-age / 0.0035) * (1 + 0.3 * Math.sin(2 * Math.PI * 900 * age));
        if (age > 0.05) this.hardStartT0 = -1;
      }
      const hardStartKick = this.hardStartT0 >= 0 ? Math.exp(-(t - this.hardStartT0) / 0.004) : 0;

      // vacuum cell: exhaust and leaks fill it, the pumps hold it near 0.3 torr (unless tripped)
      const purging = op !== null && op.purgeOpen;
      const gas = flowFrac + (fx.leakFeed[0] + fx.leakFeed[1] + (fx.leakManifold[0] + fx.leakManifold[1]) * v) / NOM_TOTAL + (purging ? PURGE_GAS : 0);
      const pCellNormal = 0.3 + 7 * gas;
      if (fx.vacTrip || (op !== null && !op.valves['vac-pumps'])) this.pCell = Math.min(49, this.pCell + (15.6 * gas + 0.05) * dt);
      else this.pCell = lag(this.pCell, pCellNormal, gas > 0.05 ? 0.45 : 3);

      // thrust: F = Cf·Pc·At, less back-pressure above the cell's normal level on the nozzle exit,
      // seen through a load cell that rings at 110 Hz (ζ = 0.12)
      const backPressure = Math.max(0, this.pCell - pCellNormal) * TORR_TO_PA * EXIT_AREA_M2 * Math.min(1, flowFrac * 4);
      const thrustTrue = NOMINAL.cf * Math.max(0, pc) * ENGINE.psiToPa * ENGINE.throatArea_m2 * fx.throatMul - backPressure;
      const wn = 2 * Math.PI * fx.mountHz;
      this.lcVel += (wn * wn * (thrustTrue - this.lcPos) - 2 * fx.mountZeta * wn * this.lcVel) * dt;
      this.lcPos += this.lcVel * dt;

      // feed pressures. Injector manifold = chamber + injector drop, or, if the orifices are
      // clogged, tank − feed-line drop (it rises toward tank pressure).
      const hammer = this.hammerAmp * Math.exp(-(t - this.hammerT0) / 0.08) * Math.sin(2 * Math.PI * 35 * (t - this.hammerT0));
      if (t - this.hammerT0 > 0.6) this.hammerAmp = 0;
      const pInj = [0, 1].map((s) => {
        const manifold = fx.injClog[s]
          ? this.pTank[s] - FEED_DROP[s] * (this.flow[s] / NOM_FLOW[s]) ** 2
          : pc + INJ_DROP[s] * (chamberFlow[s] / NOM_FLOW[s]) ** 2;
        return manifold * Math.min(1, v * 4) + fx.injOsc * PC * flowFrac + (purging ? PURGE_PSIA * (1 - Math.min(1, v * 4)) : 0) + 0.3 * g();
      });
      const pTankOx = this.pTank[0] + hammer + 0.25 * g();
      const pTankFu = this.pTank[1] - 0.8 * hammer + 0.25 * g();

      // thermal (no heat if it did not light; lost film cooling or an instability adds heat)
      const lit = flowFrac * (1 - fx.noLight);
      const hot = flowFrac > 0.05;
      this.tWall = lag(this.tWall, hot ? 20 + 940 * lit + fx.coolingExtra * flowFrac : 20, hot ? 1.3 : 5);
      this.tThroat = lag(this.tThroat, hot ? 20 + 1130 * lit + 1.2 * fx.coolingExtra * flowFrac : 20, hot ? 1.1 : 5);
      this.tOxFeed = lag(this.tOxFeed, 21 - 1.6 * this.meterFrac, 1.0);
      this.tFuFeed = lag(this.tFuFeed, 22 - 1.1 * this.meterFrac, 1.2);

      // vibration: white noise coloured by structural resonances, scaled by combustion intensity,
      // plus cavitation crackle around 5.5 kHz and any tones from faults
      const vibGain = 0.04 + 9 * flowFrac * (1 - 0.8 * fx.noLight) + 30 * hardStartKick;
      const cavK = Math.max(fx.cav[0], fx.cav[1]) * v;
      const burst = cavK > 0 ? 0.5 + Math.abs(this.cavBurst.step(g()) * this.cavBurst.norm) : 0;
      const acc = this.vib.map(([r1, r2, r3], a) => {
        const w = g();
        const crackle = cavK > 0 ? 6 * cavK * burst * this.cavHf[a].step(g()) * this.cavHf[a].norm : 0;
        return vibGain * (r1.step(w) * 1.0 + r2.step(w) * 0.6 + r3.step(w) * 0.5) + 0.02 * g() + crackle + fx.acc[a];
      });

      write(CH.PC, i, pc);
      write(CH.PINJ_OX, i, pInj[0]);
      write(CH.PINJ_FU, i, pInj[1]);
      write(CH.PTANK_OX, i, pTankOx);
      write(CH.PTANK_FU, i, pTankFu);
      write(CH.MDOT_OX, i, (metered[0] + fx.leakFeed[0]) * (1 + 0.006 * g()) + 0.15 * g());
      write(CH.MDOT_FU, i, (metered[1] + fx.leakFeed[1]) * (1 + 0.006 * g()) + 0.15 * g());
      write(CH.THRUST, i, this.lcPos + 0.6 * g());
      write(CH.T_WALL, i, this.tWall + 0.4 * g());
      write(CH.T_THROAT, i, this.tThroat + 0.4 * g());
      write(CH.T_OX_FEED, i, this.tOxFeed + 0.03 * g());
      write(CH.T_FU_FEED, i, this.tFuFeed + 0.03 * g());
      write(CH.ACC_X, i, acc[0]);
      write(CH.ACC_Y, i, acc[1]);
      write(CH.P_CELL, i, this.pCell + 0.01 * g());
      write(CH.VALVE, i, cmd);

      this.stand.observe(this.daq, cmd, t);
      if (op) op.step(t);
      this.t += dt;
    }
    return out;
  }
}
