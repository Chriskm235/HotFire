import { suite, test, type TestTools } from '../harness';
import { ChannelSet } from '../../shared/spec/channel-set';
import { validateSpec } from '../../shared/spec/validate';
import type { FaultTiming } from '../../shared/spec/types';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import type { Anomaly } from '../../hotfire/detect/detector';
import { SpecDetector } from '../../hotfire/detect/spec-detector';
import { RunLog, detectorEntry } from '../../hotfire/run-log';
import { SpecSimulator } from '../../gamemaster/sim/spec-sim';
import { DEFAULT_SEQUENCE, consoleFor, type ConsoleCommand, type FireSequence, type StandConsole } from '../../gamemaster/sim/console';
import { CRYO_JSON } from '../../shared/spec/examples';

/**
 * The example cryogenic engine (examples/expander-25kn/): a 25 kN LOX/LH2 closed expander cycle, where the
 * heat the hydrogen picks up in the chamber's cooling jacket drives the turbopump, and a turbine bypass valve
 * holds chamber pressure. Everything about it is in its spec: the Lua model, the stand's valves and console,
 * the schematic and the failure library. These tests check the model against its design point through the
 * GPU pipeline, fire it from the generic operator console (chill-down permissives, bleeds that close at T−0,
 * a redline abort), and close the loop between the Game Master's failures and HotFire's rules.
 */
const SPEC = validateSpec(CRYO_JSON).spec!;
const SET = new ChannelSet(SPEC);
const FS = SPEC.simulation!.sampleRate;
const CHUNK = FS / 10; // 100 ms: one monitor window per chunk
/** The auto sequence: chill-down, then the firing command at this time. */
const FIRE_AT = SPEC.simulation!.phases[0].seconds;
const FIRE_S = SPEC.simulation!.phases[1].seconds;
const verdicts = (a: Anomaly | undefined) => (a ? a.candidates.map((c) => `${c.verdict === 'likely' ? '+' : c.verdict === 'ruled-out' ? '−' : '?'}${c.mode}${c.onTag ? '@' + c.onTag : ''}`).join(' ') : 'no anomaly');

// The design point, from the engine's own numbers (constants.json), not from a run.
const PC0 = 40;
const MF0 = 1.05;
const MO0 = 5.75;
const AT = 0.0039;
const THRUST0 = 25; // kN
const DESIGN = {
  mr: MO0 / MF0,
  isp: (THRUST0 * 1000) / ((MF0 + MO0) * 9.80665),
  cstar: (PC0 * 1e5 * AT) / (MF0 + MO0),
  // 21.3 K at the pump inlet to 233 K at the jacket exit, cp 14.3 kJ/kg/K
  qJacket: (MF0 * 14.3 * (233 - 21.3)) / 1000,
  // the fuel pump inlet (2.46 bar) less hydrogen's vapour pressure at 21.3 K
  npspF: 2.46 - Math.exp(5.948 - 120.3 / 21.3),
  npspO: 3.42 - Math.exp(9.382 - 845 / 91),
};

async function make(seed = 7): Promise<SpecSimulator> {
  const { sim, errors } = await SpecSimulator.create(SPEC, seed);
  if (!sim) throw new Error(errors.join('; '));
  return sim;
}

interface Inject {
  kind: string;
  params?: Record<string, number | string>;
  timing?: Partial<FaultTiming>;
  /** Seconds into the run. */
  atS: number;
}

/** Simulate `seconds` of the auto sequence through the GPU into the spec's detector, with an optional failure. */
async function runCryo(t: TestTools, seconds: number, inject?: Inject, seed = 7) {
  const sim = await make(seed);
  const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 17, maxChunk: CHUNK, fftSize: 4096, channels: SET });
  const det = (await SpecDetector.create(SET)).detector!;
  const log = new RunLog();
  const steps = Math.round((seconds * FS) / CHUNK);
  const at = inject ? Math.round((inject.atS * FS) / CHUNK) : -1;
  for (let k = 0; k < steps; k++) {
    if (k === at) sim.addFault(inject!.kind, inject!.params, { start: 'now', ...inject!.timing });
    const enc = t.gpu.device.createCommandEncoder();
    engine.ingest(enc, sim.generate(CHUNK), CHUNK, 'eu');
    engine.analyze(enc, CHUNK, 1000, 64);
    t.gpu.ctx.submit(enc);
    await engine.afterSubmit();
    const m = engine.latest!.monitor!;
    for (const e of det.update({ end: m.end, sampleRate: FS, stats: m.stats, peak: m.peak })) {
      const d = detectorEntry(e);
      log.add(e.at, d.kind, d.text, d.detail, d.anomaly);
    }
  }
  const errors = sim.takeErrors();
  sim.close();
  return { det, log, errors, engine };
}

/** The cryo stand under its operator console, recording the channels asked for. */
class Bench {
  readonly rec = new Map<string, number[]>();
  private constructor(
    readonly sim: SpecSimulator,
    readonly stand: StandConsole,
    watch: string[],
  ) {
    for (const id of watch) this.rec.set(id, []);
  }
  static async make(seed: number, watch: string[] = []): Promise<Bench> {
    const sim = await make(seed);
    const stand = consoleFor(SPEC)!;
    sim.setDriver(stand);
    return new Bench(sim, stand, ['FIRE_CMD', ...watch]);
  }
  get n(): number {
    return this.rec.get('FIRE_CMD')!.length;
  }
  run(seconds: number): void {
    for (let left = Math.round(seconds * FS); left > 0; left -= CHUNK) {
      const n = Math.min(CHUNK, left);
      const v = this.sim.generate(n);
      for (const [id, out] of this.rec) {
        const c = SET.index(id);
        for (let i = 0; i < n; i++) out.push(v[c * n + i]);
      }
    }
  }
  cmd(c: ConsoleCommand): void {
    this.stand.command(c, this.sim.t);
  }
  /** Take control, turn the key, confirm the area is clear, load a sequence. */
  ready(seq: Partial<FireSequence> = {}): void {
    this.stand.takeControl(this.sim.t);
    this.sim.setMode('console');
    this.cmd({ cmd: 'key', on: true });
    this.cmd({ cmd: 'area-clear', on: true });
    this.cmd({ cmd: 'sequence', seq: { ...DEFAULT_SEQUENCE, ...seq } });
  }
  mean(id: string, from: number, to: number): number {
    const a = this.rec.get(id)!;
    let s = 0;
    for (let i = from; i < to; i++) s += a[i];
    return s / (to - from);
  }
  firstOpen(from = 0): number {
    return this.rec.get('FIRE_CMD')!.findIndex((v, i) => i >= from && v > 0.5);
  }
  openCount(): number {
    return this.rec.get('FIRE_CMD')!.filter((v) => v > 0.5).length;
  }
  get events(): string[] {
    return this.stand.events.map((e) => e.text);
  }
  get lastEvent(): string {
    const e = this.stand.events;
    return e[e.length - 1]?.text ?? '';
  }
}

export const cryoSuite = suite('23 · The cryogenic expander-cycle engine', 'src/shared/spec/examples/expander-25kn/, src/gamemaster/sim/console.ts, src/shared/stand.ts', [
  test(
    'The spec validates, and its model, symptoms and rules compile',
    'The engine is a spec like any other: 26 DAQ channels, 7 derived ones, 8 stand valves under a console with 3 setpoints and 9 permissives, and a library of 14 failures and 15 rules. It must pass the same checks, and all its Lua must compile, for the Game Master and for HotFire.',
    async (t) => {
      t.equal('spec problems', validateSpec(CRYO_JSON).errors.join(' | ') || 'none', 'none');
      t.equal('measured channels', String(SPEC.sensors.length), '26');
      t.equal('derived channels', String(SPEC.derived.length), '7');
      t.equal('stand valves', SPEC.stand!.valves.map((v) => v.tag).join(' '), 'HV-101 PV-201 VV-202 BV-210 PV-301 VV-302 BV-310 PG-401');
      const c = SPEC.simulation!.console!;
      t.equal('console: setpoints, permissives, redlines', `${c.setpoints!.length}, ${c.permissives.length}, ${c.redlines.length}`, '2, 9, 13');
      t.equal('failure modes, rules', `${SPEC.failures!.modes.length}, ${SPEC.failures!.rules.length}`, '14, 15');
      const { sim, errors } = await SpecSimulator.create(SPEC);
      t.equal('the Game Master: model and symptom scripts compile', errors.join(' | ') || 'none', 'none');
      sim?.close();
      const d = await SpecDetector.create(SET);
      t.equal('HotFire: library, checks and tests compile', d.errors.join(' | ') || 'none', 'none');
      const symbols = new Set<string>(SPEC.schematic!.parts.map((p) => p.symbol));
      t.isTrue('the schematic draws a turbine, a gearbox, pumps and a heat exchanger', ['turbine', 'gearbox', 'pump', 'heat-exchanger'].every((s) => symbols.has(s)), [...symbols].join(', '));
    },
  ),
  test(
    'Chill-down, start, rated point and shutdown through the GPU',
    'The auto sequence bleeds propellant through both pumps until they are near the tanks’ temperature, then opens the valves. Tank head spins the turbopump on the still-warm jacket, the spark lights it, and the heat of combustion bootstraps it to full speed. At the rated point the GPU’s derived channels must agree with the design numbers worked out from the spec’s constants: MR = 5.75 / 1.05, Isp = 25 kN ÷ (6.8 kg/s × g0), c* = Pc·At ÷ ṁ, the jacket’s heat = ṁ·cp·ΔT, and each pump’s suction margin from its vapour-pressure fit.',
    async (t) => {
      const sim = await make(3);
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 17, maxChunk: CHUNK, fftSize: 4096, channels: SET });
      const mean = (id: string) => engine.latest!.window[SET.index(id)].mean;
      const feed = async (seconds: number, windowS = seconds) => {
        const steps = Math.round((seconds * FS) / CHUNK);
        for (let k = 0; k < steps; k++) {
          const enc = t.gpu.device.createCommandEncoder();
          engine.ingest(enc, sim.generate(CHUNK), CHUNK, 'eu');
          if (k === steps - 1) engine.analyze(enc, Math.round(windowS * FS), 1000, 512);
          t.gpu.ctx.submit(enc);
          await engine.afterSubmit();
        }
      };
      await feed(FIRE_AT, 0.2);
      t.isTrue('end of chill-down: LH2 pump inlet below 23 K', mean('T_FPI') < 23, `${mean('T_FPI').toFixed(2)} K`);
      t.isTrue('… LOX pump inlet below 95 K', mean('T_OPI') < 95, `${mean('T_OPI').toFixed(2)} K`);
      t.near('… turbopump at rest (rpm)', mean('N_TP'), 0, 20);
      await feed(1.5, 0.2);
      t.isTrue('1.3–1.5 s after the command: Pc within 5 % of 40 bar', Math.abs(mean('PC') / PC0 - 1) < 0.05, `${mean('PC').toFixed(2)} bar`);
      await feed(FIRE_S - 1.5 - 2, 0.2);
      await feed(2); // the last 2 s of the firing
      t.relNear('rated point: Pc (bar)', mean('PC'), PC0, 0.005);
      t.relNear('thrust (kN)', mean('LC_F'), THRUST0, 0.01);
      t.relNear('turbopump speed (rpm)', mean('N_TP'), 42000, 0.01);
      t.near('turbine bypass (%): the controller’s margin', mean('TBV_POS'), 30, 2);
      t.relNear('LH2 flow (kg/s)', mean('FM_LH2'), MF0, 0.01);
      t.relNear('LOX flow (kg/s)', mean('FM_LOX'), MO0, 0.01);
      t.relNear('jacket exit temperature (K): the hydrogen leaves as a warm gas', mean('T_JKT_OUT'), 233, 0.01);
      t.relNear('GPU MR', mean('MR'), DESIGN.mr, 0.01);
      t.relNear('GPU Isp (s)', mean('ISP'), DESIGN.isp, 0.01);
      t.relNear('GPU c* (m/s)', mean('CSTAR'), DESIGN.cstar, 0.01);
      t.relNear('GPU heat into the jacket (MW)', mean('Q_JKT'), DESIGN.qJacket, 0.02);
      t.near('GPU fuel pump NPSP (bar)', mean('NPSP_F'), DESIGN.npspF, 0.03);
      t.near('GPU LOX pump NPSP (bar)', mean('NPSP_O'), DESIGN.npspO, 0.03);
      await feed(1.5, 0.2);
      t.near('1.3–1.5 s after shutdown: Pc (bar), the purge on', mean('PC'), 1.31, 0.05);
      t.near('… the fuel injector manifold at the purge pressure (bar)', mean('P_INJ_F'), 6, 0.2);
      t.isTrue('… TBV wide open', mean('TBV_POS') > 98, `${mean('TBV_POS').toFixed(1)} %`);
      t.isTrue('… the turbopump running down', mean('N_TP') < 0.5 * 42000, `${mean('N_TP').toFixed(0)} rpm`);
      t.equal('Lua errors', sim.takeErrors().join(' | ') || 'none', 'none');
      sim.close();
    },
  ),
  test(
    'Two healthy firings raise no anomaly in the detector',
    'The model alone, through the GPU into the spec’s failure library, must look healthy: two passes of the sequence, the second starting with the jacket still warm from the first.',
    async (t) => {
      const cycle = SPEC.simulation!.phases.reduce((s, p) => s + p.seconds, 0);
      const { det, log, errors } = await runCryo(t, cycle + FIRE_AT + FIRE_S + 1);
      t.equal('anomalies', det.anomalies.map((a) => `${a.rule} at ${(a.start / FS).toFixed(1)} s`).join(', ') || 'none', 'none');
      t.equal('Lua errors', errors.join(' | ') || 'none', 'none');
      const ms = log.entries.filter((e) => e.kind === 'milestone').map((e) => e.text);
      t.equal('firings logged', String(ms.filter((m) => m.startsWith('Steady firing')).length), '2');
      t.note(`Milestones: ${ms.join(' · ')}`);
    },
  ),
  test(
    'The console: chill-down permissives, bleeds closed at T−0, a firing at the rated point, the purge',
    'Under the generic operator console the stand’s valves and setpoints come from the spec. ARM must be refused while a pump is warm (here after closing the LH2 bleed), and allowed once it is chilled again. At T−0 the sequencer closes both bleeds (closeAtFire), the engine reaches its rated point, and after the burn the helium purge sweeps the manifolds.',
    async (t) => {
      const b = await Bench.make(41, ['PC', 'T_FPI', 'P_INJ_F']);
      b.run(FIRE_AT); // the auto sequence's chill-down
      b.ready({ profile: 'steady', burnS: 4, countdownS: 3 });
      b.cmd({ cmd: 'valve', valve: 'BV-310', open: false });
      b.run(1);
      b.cmd({ cmd: 'arm' });
      t.equal('ARM with the LH2 bleed shut for 1 s', b.stand.state, 'safe');
      t.isTrue('… refused, naming the warm pump', /LH2 pump chilled/.test(b.lastEvent), b.lastEvent);
      b.cmd({ cmd: 'valve', valve: 'BV-310', open: true });
      b.run(6);
      b.cmd({ cmd: 'arm' });
      t.equal('ARM after 6 s with the bleed open again', b.stand.state, 'armed');
      b.cmd({ cmd: 'fire' });
      const fire = b.n;
      b.run(3.5);
      t.equal('first open sample − FIRE sample (3 s countdown)', String(b.firstOpen() - fire), String(3 * FS));
      t.equal('bleeds after T−0', `BV-210 ${b.stand.valves['BV-210']}, BV-310 ${b.stand.valves['BV-310']}`, 'BV-210 false, BV-310 false');
      t.isTrue('… logged by the sequencer', b.events.some((e) => /Sequencer closed BV-210 .*BV-310/.test(e)), b.events.filter((e) => /Sequencer/.test(e)).join(' | ') || 'none');
      b.run(3.6);
      const open = b.firstOpen();
      t.relNear('PC, 2.5–4 s into the burn (bar)', b.mean('PC', open + 2.5 * FS, open + 4 * FS), PC0, 0.01);
      b.run(2.5);
      t.equal('open samples = 4 s × 10 kHz', String(b.openCount()), String(4 * FS));
      t.equal('purge commanded after the burn', String(b.stand.purgeOpen), 'true');
      t.near('P-INJ-F 1–2 s after shutdown (bar): the purge', b.mean('P_INJ_F', open + 5 * FS, open + 6 * FS), 6, 0.3);
      t.isTrue('… the LH2 pump warming with its bleed shut', b.mean('T_FPI', b.n - CHUNK, b.n) > 23, `${b.mean('T_FPI', b.n - CHUNK, b.n).toFixed(1)} K`);
      b.sim.close();
    },
  ),
  test(
    'A redline aborts the firing: the fuel pump runs out of suction margin',
    'A warm fuel-pump inlet, 3 s into a console firing, drives NPSP-F below its 0.5 bar redline. The console scans the derived channel like any other and must abort within its 100 ms persistence, naming it.',
    async (t) => {
      const b = await Bench.make(42, ['NPSP_F']);
      b.run(FIRE_AT);
      b.ready({ profile: 'steady', burnS: 8, countdownS: 3 });
      b.cmd({ cmd: 'arm' });
      b.cmd({ cmd: 'fire' });
      b.run(3 + 3.5);
      b.sim.addFault('warm-inlet', { warming: 3 }, { start: 'now', rampS: 3 });
      b.run(3);
      t.equal('state', b.stand.state, 'abort');
      const abort = b.events.find((e) => e.startsWith('ABORT')) ?? 'none';
      t.isTrue('the abort names NPSP-F and its redline', /REDLINE NPSP-F < 0\.5 bar: Fuel pump cavitating/.test(abort), abort);
      const open = b.openCount() / FS;
      t.isTrue('the valves were open for less than the loaded 8 s', open < 7, `${open.toFixed(2)} s`);
      b.sim.close();
    },
  ),
  test(
    'Every failure the Game Master injects is found, and its cause judged, by the spec’s own rules',
    'Each failure is injected 2 s into a firing (3 s for those that need the controller settled); the rule must open, and the true cause must come out likely, or, where the sensors cannot tell it from another, possible and never ruled out.',
    async (t) => {
      const at = FIRE_AT + 2;
      // [label, injection, seconds to run, rule that must open, the true candidate, expected verdict]
      const cases: Array<[string, Inject, number, string, string, 'likely' | 'possible']> = [
        ['jacket exit thermocouple open circuit', { kind: 'sensor-open', atS: at }, 12, 'rail:T_JKT_OUT', 'sensor-open@T-JKT-OUT', 'likely'],
        ['PC frozen', { kind: 'sensor-frozen', atS: at }, 12, 'frozen:PC', 'sensor-frozen@PC', 'likely'],
        ['LH2 flowmeter reading 15 % high', { kind: 'sensor-bias', atS: at }, 12, 'mr-off', 'sensor-bias@FM-LH2', 'likely'],
        ['a warm fuel pump inlet', { kind: 'warm-inlet', atS: at }, 13, 'npsp-low:NPSP_F', 'warm-inlet', 'likely'],
        ['LH2 tank pressurisation lost', { kind: 'lh2-press-loss', atS: at }, 15, 'tank-low:PT_LH2', 'lh2-press-loss', 'likely'],
        ['a blocked LOX filter', { kind: 'lox-clog', atS: at }, 13, 'npsp-low:NPSP_O', 'lox-clog', 'likely'],
        ['the main LOX valve at 75 % travel', { kind: 'ox-valve', atS: at }, 12, 'mr-off', 'ox-valve', 'likely'],
        ['the TBV stuck at 60 %', { kind: 'tbv-stuck', atS: at }, 12, 'pc-low', 'tbv-stuck', 'likely'],
        ['the TBV stuck shut', { kind: 'tbv-stuck', params: { position: 0 }, atS: at }, 12, 'pc-high', 'tbv-stuck', 'likely'],
        ['blocked jacket passages', { kind: 'jacket-blockage', atS: at }, 13, 'jacket-dp', 'jacket-blockage', 'likely'],
        ['a jacket leak into the chamber', { kind: 'jacket-leak', atS: at + 1 }, 14, 'tbv-low', 'jacket-leak', 'likely'],
        ['turbine blade damage', { kind: 'turbine-damage', atS: at + 1 }, 14, 'tbv-low', 'turbine-damage', 'likely'],
        ['a worn turbopump bearing', { kind: 'bearing-wear', atS: at }, 14, 'bearing-hot', 'bearing-wear', 'likely'],
        ['no ignition', { kind: 'no-light', atS: 1 }, FIRE_AT + 3, 'no-ignition', 'no-light', 'likely'],
        ['combustion instability', { kind: 'instability', atS: at }, 12, 'chamber-rough', 'instability', 'likely'],
      ];
      for (const [label, inj, seconds, rule, truth, want] of cases) {
        const { det, errors } = await runCryo(t, seconds, inj);
        const a = det.anomalies.find((x) => x.rule === rule);
        const c = a?.candidates.find((x) => `${x.mode}${x.onTag ? '@' + x.onTag : ''}` === truth);
        const got = c ? c.verdict : a ? 'not a candidate' : 'no anomaly';
        t.equal(`${label}: ${rule} opens, ${truth} is`, got, want);
        t.note(`${label}: ${verdicts(a)}${c?.why ? ` (${c.why})` : ''} · open: ${det.anomalies.map((x) => x.rule).join(', ')}${errors.length ? ` · errors: ${errors.join('; ')}` : ''}`);
      }
    },
  ),
]);
