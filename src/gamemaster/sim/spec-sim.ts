/**
 * The Game Master's simulator for any engine spec with a `simulation` section.
 *
 * The spec's Lua model (and every active failure's symptom scripts) runs in a Lua 5.4 state at the
 * model rate, 1 kHz by default: one call into Lua per chunk of steps, which returns each sensor's
 * true value, noise, tones and resonances for every step as one string. This class then makes the
 * samples at the full rate: the value interpolated across the step, Gaussian noise, each tone with
 * its phase carried on, and each resonance as noise through a band-pass filter. Readings are
 * clamped to the transducer's range, as an ADC would. The firing command is written exactly.
 *
 * Output is engineering units, channel-major (sensor order of the spec), ready to stream.
 *
 * A spec with `simulation.console` can also be driven by a stand controller (the Game Master's
 * operator console, console.ts) in the 'console' test mode: the controller scans once per model step,
 * reading the newest sample of every sensor, and gives the firing command and the stand's plumbing
 * for the next step. Each step is then its own call into Lua.
 */
import type { LuaEngine } from 'wasmoon';
import { newLuaEngine } from '../../shared/lua-engine';
import { DEFAULT_MODEL_RATE, channelOptions, defaultParams, timingOf } from '../../shared/spec/simulation';
import { modulesFor, preloadModules } from '../../shared/spec/lua-modules';
import type { EngineSpec, FailureModeDef, FaultTiming, SensorDef } from '../../shared/spec/types';
import { BandPass } from './band-pass';
import { Rng } from './random';
import PRELUDE from './sim-prelude.lua?raw';

export type SpecMode = 'auto' | string;

/** The source of a failure a preset injected: this, then the preset's id. */
export const PRESET_SOURCE = 'preset:';

/** A stand controller that drives the simulation in the 'console' test mode (scanning at the model rate). */
export interface StandDriver {
  /** The firing command at time t. */
  valveCmd(t: number): 0 | 1;
  /** The plumbing for the model's `stand` global, packed "key\x1fvalue\x1f…". The same string while nothing changes. */
  inputs(): string;
  /** One scan: the newest sample of every sensor (in the spec's order), the firing command, the time. Called in every mode. */
  observe(eu: ArrayLike<number>, cmd: 0 | 1, t: number): void;
  /** Run the controller's logic after a scan. Called only in the 'console' mode. */
  step(t: number): void;
}

export interface SpecFaultSnapshot {
  uid: string;
  kind: string;
  params: Record<string, number | string>;
  timing: FaultTiming;
  state: 'armed' | 'active' | 'ended';
  level: number;
  addedAt: number;
  activeFor: number | null;
  source: string;
}

interface Synth {
  prev: number;
  phases: number[];
  bands: BandPass[];
  /** The noise, tones (hz, amplitude) and resonances (hz, q, rms) Lua last sent: they hold until it sends new ones. */
  sd: number;
  nt: number;
  tones: number[];
  nb: number;
  rms: number[];
}

const num = (s: string) => (s === 'inf' ? Infinity : s === '-inf' ? -Infinity : Number(s));

export class SpecSimulator {
  readonly sampleRate: number;
  readonly modelRate: number;
  /** Samples per model step. */
  readonly perStep: number;
  readonly sensors: SensorDef[];
  /** Failure modes the Game Master can inject (those with symptoms). */
  readonly modes: FailureModeDef[];
  private readonly synth: Synth[];
  private readonly rng: Rng;
  private readonly firing: number;
  private steps = 0;
  private mode: SpecMode = 'auto';
  /** What was injected, for snapshots (Lua keeps the live state). */
  private readonly injected = new Map<string, { kind: string; params: Record<string, number | string>; timing: FaultTiming; source: string }>();
  private nextId = 0;
  private readonly errs: string[] = [];
  private driver: StandDriver | null = null;
  private lastInputs = '';
  /** The newest sample of each sensor, for the driver. */
  private readonly scan: Float64Array;
  private readonly run: (k: number, cmd?: number, ahead?: number) => string;

  private constructor(
    readonly spec: EngineSpec,
    private readonly lua: LuaEngine,
    seed: number,
  ) {
    const sim = spec.simulation!;
    this.sampleRate = sim.sampleRate;
    this.modelRate = sim.modelRate ?? DEFAULT_MODEL_RATE;
    this.perStep = Math.round(this.sampleRate / this.modelRate);
    this.sensors = spec.sensors;
    this.modes = (spec.failures?.modes ?? []).filter((m) => m.symptoms);
    this.firing = spec.roles.firingCommand ? spec.sensors.findIndex((s) => s.id === spec.roles.firingCommand) : -1;
    this.rng = new Rng(seed);
    this.synth = spec.sensors.map(() => ({ prev: NaN, phases: [], bands: [], sd: 0, nt: 0, tones: [], nb: 0, rms: [] }));
    this.scan = new Float64Array(spec.sensors.length);
    this.run = lua.global.get('hf_run') as (k: number, cmd?: number, ahead?: number) => string;
  }

  /**
   * Load the spec's model and symptom scripts. Compile errors come back naming the place
   * (simulation.model, failures.modes[3] (igniter).symptoms.physics:2), and no simulator.
   */
  static async create(spec: EngineSpec, seed = 42): Promise<{ sim: SpecSimulator | null; errors: string[] }> {
    const def = spec.simulation;
    if (!def) return { sim: null, errors: [`${spec.name} has no simulation`] };
    const lua = await newLuaEngine();
    const errors: string[] = [];
    try {
      lua.doStringSync(PRELUDE);
      const g = lua.global;
      const sensor = g.get('hf_sensor') as (id: string, lo: number, hi: number) => void;
      for (const s of spec.sensors) sensor(s.id, s.range.lo, s.range.hi);
      if (spec.roles.firingCommand) (g.get('hf_firing') as (id: string) => void)(spec.roles.firingCommand);
      const phase = g.get('hf_phase') as (...a: unknown[]) => void;
      for (const p of def.phases) phase(p.id, p.name, p.seconds, p.command, p.pulse?.on ?? false, p.pulse?.off ?? false, p.hold !== false);
      (g.get('hf_setup') as (dt: number, seed: number, rate: number) => void)(1 / (def.modelRate ?? DEFAULT_MODEL_RATE), seed, def.sampleRate);
      if (def.console) (g.get('hf_console') as () => void)();
      for (const c of spec.constants) g.set(c.id, c.value);
      errors.push(...preloadModules(lua, modulesFor(spec, 'simulation')));
      const e = (g.get('hf_model') as (src: string) => string)(def.model);
      if (e) errors.push(e);
      const sym = g.get('hf_symptoms') as (...a: unknown[]) => string;
      (spec.failures?.modes ?? []).forEach((m, i) => {
        if (!m.symptoms) return;
        const err = sym(m.id, m.symptoms.physics ?? false, m.symptoms.sensors ?? false, `failures.modes[${i}] (${m.id}).symptoms`);
        if (err) errors.push(err);
      });
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
    if (errors.length) {
      lua.global.close();
      return { sim: null, errors };
    }
    return { sim: new SpecSimulator(spec, lua, seed), errors };
  }

  /** Simulated time, seconds. */
  get t(): number {
    return this.steps / this.modelRate;
  }

  // ── failures ──────────────────────────────────────────────────────────────

  /** Inject a failure (a mode with symptoms). Missing params take their defaults, missing timing the mode's. */
  addFault(kind: string, params: Record<string, number | string> = {}, timing: Partial<FaultTiming> = {}, source = 'gm', uid?: string): string {
    const m = this.modes.find((x) => x.id === kind);
    if (!m) throw new Error(`${kind} is not a failure the simulation can inject`);
    const id = uid ?? `f${++this.nextId}`;
    const p = { ...defaultParams(m), ...params };
    const tm = { ...timingOf(m), ...timing };
    const packed = Object.entries(p).map(([k, v]) => {
      const def = m.symptoms!.params?.find((q) => q.key === k);
      return `${k}\x1f${def?.type === 'number' ? 'n:' + Number(v) : 's:' + String(v)}`;
    });
    (this.lua.global.get('hf_add') as (...a: unknown[]) => void)(id, kind, packed.join('\x1f'), tm.start, tm.delayS, tm.rampS, tm.durationS, tm.endAtShutdown);
    this.injected.set(id, { kind, params: p, timing: tm, source });
    return id;
  }

  /** One of the spec's presets, by id: its failure with the preset's knobs and timing. Its source is `preset:<id>`. */
  inject(presetId: string): string {
    const p = this.spec.simulation!.presets?.find((x) => x.id === presetId);
    if (!p) throw new Error(`${this.spec.name} has no preset "${presetId}"`);
    return this.addFault(p.mode, p.params ?? {}, p.timing ?? {}, PRESET_SOURCE + p.id);
  }

  clearFault(uid: string): void {
    (this.lua.global.get('hf_clear') as (uid: string) => void)(uid);
  }

  clearAllFaults(): void {
    (this.lua.global.get('hf_clear_all') as () => void)();
  }

  /** Every failure, newest first. */
  get faults(): SpecFaultSnapshot[] {
    const raw = (this.lua.global.get('hf_faults') as () => string)();
    if (!raw) return [];
    const f = raw.split('\x1f');
    const out: SpecFaultSnapshot[] = [];
    for (let i = 0; i + 5 < f.length; i += 6) {
      const inj = this.injected.get(f[i]);
      if (!inj) continue;
      const active = Number(f[i + 5]);
      out.push({ uid: f[i], kind: f[i + 1], params: inj.params, timing: inj.timing, source: inj.source, state: f[i + 2] as SpecFaultSnapshot['state'], level: Number(f[i + 3]), addedAt: Number(f[i + 4]), activeFor: active < 0 ? null : active });
    }
    return out.reverse();
  }

  // ── the sequence ──────────────────────────────────────────────────────────

  /** Loop the sequence ('auto'), hold one phase (by id), or hand the stand to the driver ('console'). */
  setMode(mode: SpecMode): void {
    if (mode === 'console' && !(this.spec.simulation!.console && this.driver)) return;
    this.mode = mode;
    (this.lua.global.get('hf_mode') as (m: string) => void)(mode);
    this.lastInputs = '';
  }

  /** The stand controller: it sees every scan in every mode, and drives the 'console' mode. */
  setDriver(d: StandDriver | null): void {
    this.driver = d;
    if (!d && this.mode === 'console') this.setMode('auto');
  }

  get testMode(): SpecMode {
    return this.mode;
  }

  status(): { name: string; tPhase: number; held: boolean; command: number } {
    const s = (this.lua.global.get('hf_status') as () => string)().split('\x1f');
    return { name: s[0], tPhase: Number(s[1]), held: s[2] === '1', command: Number(s[3]) };
  }

  // ── samples ───────────────────────────────────────────────────────────────

  /**
   * Advance `n` samples (a whole number of model steps). Returns engineering units, channel-major:
   * out[ch * n + i] for each sensor of the spec.
   */
  generate(n: number): Float32Array {
    const per = this.perStep;
    if (n % per) throw new Error(`generate() takes whole model steps: a multiple of ${per} samples`);
    const steps = n / per;
    const out = new Float32Array(this.sensors.length * n);
    if (!steps) return out;
    const d = this.driver;
    if (this.mode === 'console' && d) {
      // the controller decides each step's command from the samples before it
      for (let k = 0; k < steps; k++) {
        const t = this.t;
        const inputs = d.inputs();
        if (inputs !== this.lastInputs) {
          (this.lua.global.get('hf_stand') as (p: string) => void)(inputs);
          this.lastInputs = inputs;
        }
        const cmd = d.valveCmd(t);
        this.synthesize(this.run(1, cmd, d.valveCmd(t + 0.12)), 1, out, n, k);
        this.observe(out, n, k, t);
        d.step(t);
        this.steps++;
      }
    } else {
      const t0 = this.t;
      this.synthesize(this.run(steps), steps, out, n, 0);
      if (d) for (let k = 0; k < steps; k++) this.observe(out, n, k, t0 + k / this.modelRate);
      this.steps += steps;
    }
    const e = (this.lua.global.get('hf_errors') as () => string)();
    if (e) this.errs.push(...e.split('\x1f'));
    return out;
  }

  /** Hand the driver the newest sample of every sensor in step k. */
  private observe(out: Float32Array, n: number, k: number, t: number): void {
    const i = (k + 1) * this.perStep - 1;
    for (let c = 0; c < this.sensors.length; c++) this.scan[c] = out[c * n + i];
    const cmd = this.firing >= 0 && this.scan[this.firing] > 0.5 ? 1 : 0;
    this.driver!.observe(this.scan, cmd, t);
  }

  /** Make the samples of `steps` model steps from what Lua returned, into out from step `at`. */
  private synthesize(rawStr: string, steps: number, out: Float32Array, n: number, at: number): void {
    const raw = rawStr.split(',');
    const per = this.perStep;
    const fs = this.sampleRate;
    const rng = this.rng;
    let r = 0;
    for (let k = 0; k < steps; k++) {
      for (let c = 0; c < this.sensors.length; c++) {
        const sy = this.synth[c];
        const v = num(raw[r++]);
        if (raw[r] === '*') {
          r++;
          sy.sd = num(raw[r++]);
          const nt = (sy.nt = Number(raw[r++]));
          for (let q = 0; q < 2 * nt; q++) sy.tones[q] = num(raw[r++]);
          while (sy.phases.length < nt) sy.phases.push(0);
          const nb = (sy.nb = Number(raw[r++]));
          for (let q = 0; q < nb; q++) {
            const hz = num(raw[r++]);
            const qq = num(raw[r++]);
            sy.rms[q] = num(raw[r++]);
            if (q >= sy.bands.length) sy.bands.push(new BandPass(hz, qq, fs));
            else if (sy.bands[q].f0 !== hz || sy.bands[q].q !== qq) sy.bands[q].tune(hz, qq);
          }
        }
        const { sd, nt, nb } = sy;
        const tn = sy.tones;
        const rms = sy.rms;
        const { lo, hi } = this.sensors[c].range;
        const base = c * n + (at + k) * per;
        // the firing command and a value that steps (a held or pinned reading) are written as they are
        const from = c === this.firing || !Number.isFinite(sy.prev) || !Number.isFinite(v) ? v : sy.prev;
        for (let j = 0; j < per; j++) {
          let x = from + (v - from) * ((j + 1) / per);
          if (sd > 0) x += sd * rng.gauss();
          for (let q = 0; q < nt; q++) {
            x += tn[2 * q + 1] * Math.sin(sy.phases[q]);
            sy.phases[q] += (2 * Math.PI * tn[2 * q]) / fs;
          }
          for (let q = 0; q < nb; q++) {
            const bp = sy.bands[q];
            x += rms[q] * bp.norm * bp.step(rng.gauss());
          }
          out[base + j] = x < lo ? lo : x > hi ? hi : x;
        }
        for (let q = 0; q < nt; q++) sy.phases[q] %= 2 * Math.PI;
        sy.prev = v;
      }
    }
  }

  /** Run-time errors in the spec's Lua since the last call (each message once). */
  takeErrors(): string[] {
    return this.errs.splice(0);
  }

  close(): void {
    this.lua.global.close();
  }
}

/** The Lua of a spec's simulation compiled, without running it: the errors, or none. */
export async function checkSimulation(spec: EngineSpec): Promise<string[]> {
  const { sim, errors } = await SpecSimulator.create(spec);
  sim?.close();
  return errors;
}

/** The sensors a 'channel' knob of a mode offers. */
export function knobChannels(spec: EngineSpec, key: string, m: FailureModeDef): string[] {
  const p = m.symptoms?.params?.find((q) => q.key === key);
  return p?.type === 'channel' ? channelOptions(p, spec.sensors.map((s) => s.id), spec.roles.firingCommand) : [];
}
