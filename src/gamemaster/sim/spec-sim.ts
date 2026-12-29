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
 */
import type { LuaEngine } from 'wasmoon';
import { newLuaEngine } from '../../shared/lua-engine';
import { DEFAULT_MODEL_RATE, channelOptions, defaultParams, timingOf } from '../../shared/spec/simulation';
import type { EngineSpec, FailureModeDef, FaultTiming, SensorDef } from '../../shared/spec/types';
import { BandPass } from './band-pass';
import { Rng } from './random';
import PRELUDE from './sim-prelude.lua?raw';

export type SpecMode = 'auto' | string;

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
    this.synth = spec.sensors.map(() => ({ prev: NaN, phases: [], bands: [] }));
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
      (g.get('hf_setup') as (dt: number, seed: number) => void)(1 / (def.modelRate ?? DEFAULT_MODEL_RATE), seed);
      for (const c of spec.constants) g.set(c.id, c.value);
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

  /** Loop the sequence ('auto') or hold one phase, by id. */
  setMode(mode: SpecMode): void {
    this.mode = mode;
    (this.lua.global.get('hf_mode') as (m: string) => void)(mode);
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
    const raw = (this.lua.global.get('hf_run') as (k: number) => string)(steps).split(',');
    const e = (this.lua.global.get('hf_errors') as () => string)();
    if (e) this.errs.push(...e.split('\x1f'));
    const fs = this.sampleRate;
    const rng = this.rng;
    let r = 0;
    for (let k = 0; k < steps; k++) {
      for (let c = 0; c < this.sensors.length; c++) {
        const sy = this.synth[c];
        const v = num(raw[r++]);
        const sd = num(raw[r++]);
        const nt = Number(raw[r++]);
        const tones = raw.slice(r, r + 2 * nt).map(num);
        r += 2 * nt;
        const nb = Number(raw[r++]);
        const bands = raw.slice(r, r + 3 * nb).map(num);
        r += 3 * nb;
        for (let j = sy.bands.length; j < nb; j++) sy.bands.push(new BandPass(bands[3 * j], bands[3 * j + 1], fs));
        for (let j = 0; j < nb; j++) {
          const b = sy.bands[j];
          if (b.f0 !== bands[3 * j] || b.q !== bands[3 * j + 1]) b.tune(bands[3 * j], bands[3 * j + 1]);
        }
        while (sy.phases.length < nt) sy.phases.push(0);
        const { lo, hi } = this.sensors[c].range;
        const base = k * per;
        // the firing command and a value that steps (a held or pinned reading) are written as they are
        const from = c === this.firing || !Number.isFinite(sy.prev) || !Number.isFinite(v) ? v : sy.prev;
        for (let j = 0; j < per; j++) {
          let x = from + (v - from) * ((j + 1) / per);
          if (sd > 0) x += sd * rng.gauss();
          for (let q = 0; q < nt; q++) {
            x += tones[2 * q + 1] * Math.sin(sy.phases[q]);
            sy.phases[q] += (2 * Math.PI * tones[2 * q]) / fs;
          }
          for (let q = 0; q < nb; q++) {
            const b = sy.bands[q];
            x += bands[3 * q + 2] * b.norm * b.step(rng.gauss());
          }
          out[c * n + base + j] = x < lo ? lo : x > hi ? hi : x;
        }
        for (let q = 0; q < nt; q++) sy.phases[q] %= 2 * Math.PI;
        sy.prev = v;
      }
    }
    this.steps += steps;
    return out;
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
