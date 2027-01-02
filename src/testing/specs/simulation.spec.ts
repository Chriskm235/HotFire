import { suite, test, type TestTools } from '../harness';
import { ChannelSet } from '../../shared/spec/channel-set';
import { validateSpec } from '../../shared/spec/validate';
import type { EngineSpec, FaultTiming } from '../../shared/spec/types';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import type { Anomaly } from '../../hotfire/detect/detector';
import { SpecDetector } from '../../hotfire/detect/spec-detector';
import { RunLog, detectorEntry } from '../../hotfire/run-log';
import { SpecSimulator, checkSimulation } from '../../gamemaster/sim/spec-sim';
import { SOLID_JSON as solidJson } from '../../shared/spec/examples';
import { BIPROP_JSON as bipropJson } from '../../shared/spec/examples';

/**
 * Phase 3 of the engine spec, the Game Master's half: a spec's `simulation` (test sequence and Lua
 * model) and each failure mode's `symptoms` (Lua that changes the engine or what a sensor reports).
 * The solid motor example is simulated from its spec alone, through the GPU pipeline, into HotFire's
 * detector running the same spec's failure library: each failure the Game Master injects must be
 * found, and its true cause judged likely, by rules that never see the simulation. The example biprop
 * is simulated from its spec too: suites 8, 12 and 14 test its physics, its operator console and its
 * diagnoses.
 */
const SOLID_SPEC = validateSpec(solidJson).spec!;
const SOLID = new ChannelSet(SOLID_SPEC);
const FS = SOLID_SPEC.simulation!.sampleRate;
const CHUNK = FS / 10; // 100 ms: one monitor window per chunk
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const verdicts = (a: Anomaly | undefined) => (a ? a.candidates.map((c) => `${c.verdict === 'likely' ? '+' : c.verdict === 'ruled-out' ? '−' : '?'}${c.mode}${c.onTag ? '@' + c.onTag : ''}`).join(' ') : 'no anomaly');

const make = async (spec: EngineSpec = SOLID_SPEC, seed = 11): Promise<SpecSimulator> => {
  const { sim, errors } = await SpecSimulator.create(spec, seed);
  if (!sim) throw new Error(errors.join('; '));
  return sim;
};

interface Inject {
  kind: string;
  params?: Record<string, number | string>;
  timing?: Partial<FaultTiming>;
  /** Seconds into the run. */
  atS: number;
}

/** Simulate `seconds` of the solid motor's sequence through the GPU into its detector, with an optional failure. */
async function runSolid(t: TestTools, seconds: number, inject?: Inject, seed = 11) {
  const sim = await make(SOLID_SPEC, seed);
  const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 16, maxChunk: CHUNK, fftSize: 4096, channels: SOLID });
  const det = (await SpecDetector.create(SOLID)).detector!;
  const log = new RunLog();
  const steps = Math.round((seconds * FS) / CHUNK);
  const at = inject ? Math.round((inject.atS * FS) / CHUNK) : -1;
  for (let k = 0; k < steps; k++) {
    if (k === at) sim.addFault(inject!.kind, inject!.params, inject!.timing);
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
  return { det, log, errors };
}

function errorsOf(spec: unknown): string[] {
  return validateSpec(spec).errors;
}

export const simulationSuite = suite('18 · Game Master simulation from an engine spec', 'src/shared/spec/simulation.ts, src/gamemaster/sim/spec-sim.ts, src/gamemaster/sim/sim-prelude.lua', [
  test(
    'The simulation and each failure’s symptoms are validated with the rest of the spec',
    'A model or a symptom that names a sensor the spec does not have, or a knob with no sensible default, would make the Game Master inject something no one can find. Each mistake must be reported where it is.',
    async (t) => {
      t.equal('the solid motor: problems', errorsOf(solidJson).join(' | ') || 'none', 'none');
      t.equal('failure modes with symptoms', String(SOLID_SPEC.failures!.modes.filter((m) => m.symptoms).length), '9');
      const cases: Array<[string, (s: EngineSpec) => void, string]> = [
        ['a sample rate that is not a whole multiple of the model rate', (s) => (s.simulation!.sampleRate = 4321), 'whole multiple of the model rate'],
        ['no phases', (s) => (s.simulation!.phases = []), 'must list at least one phase'],
        ['two phases with one id', (s) => (s.simulation!.phases[1].id = 'pad'), 'duplicate phase id "pad"'],
        ['a phase of no length', (s) => (s.simulation!.phases[0].seconds = 0), 'seconds must be a number above 0'],
        ['a pulse with no off time', (s) => (s.simulation!.phases[1].pulse = { on: 0.05, off: 0 }), 'pulse must give on and off times'],
        ['an empty model', (s) => (s.simulation!.model = ' '), 'needs Lua that defines step()'],
        ['a symptom with neither script', (s) => { const y = s.failures!.modes[4].symptoms!; delete y.physics; delete y.sensors; }, 'needs a physics or a sensors script'],
        ['a symptom without clues', (s) => (s.failures!.modes[4].symptoms!.clues = ''), 'needs clues'],
        ['a sensor knob naming no sensor', (s) => ((s.failures!.modes[0].symptoms!.params![0] as { default: string }).default = 'TC_NOWHERE'), '"TC_NOWHERE" is not a sensor id'],
        ['a number knob whose default is out of its range', (s) => ((s.failures!.modes[6].symptoms!.params![0] as { default: number }).default = 99), 'default must be between min and max'],
        ['a choice knob whose default is not an option', (s) => ((s.failures!.modes[0].symptoms!.params![1] as { default: string }).default = 'sideways'), 'default must be one of the options'],
        ['an unknown start', (s) => (s.failures!.modes[4].symptoms!.timing = { start: 'whenever' as 'now' }), 'start must be now, next-ignition or firing'],
        ['an empty phase label', (s) => (s.simulation!.phases[0].label = ''), 'label must be text'],
        ['an operator console naming a valve the stand does not have', (s) => (s.simulation!.console = { mainValve: { tag: 'FV-1', name: 'Igniter relay' }, valves: [{ tag: 'HV-101', auto: true }], permissives: [], redlines: [], readouts: ['PC'] }), '"HV-101" is not one of the stand\'s valves (stand.valves: none)'],
        ['a console permissive naming a channel that does not exist', (s) => (s.simulation!.console = { mainValve: { tag: 'FV-1', name: 'Igniter relay' }, valves: [], permissives: [{ id: 'p', label: 'P', ok: 'PX > 1' }], redlines: [], readouts: ['PC'] }), 'ok uses "PX", which is not a channel, a constant, a stand valve or a setpoint'],
        ['a console redline on a channel with no redline of its own, and no limit', (s) => (s.simulation!.console = { mainValve: { tag: 'FV-1', name: 'Igniter relay' }, valves: [], permissives: [], redlines: [{ channel: 'P_AMB', kind: 'hi', persistMs: 10, label: 'x' }], readouts: ['PC'] }), 'P_AMB has no hi redline of its own: give a limit'],
        ['a preset of a mode that does not exist', (s) => (s.simulation!.presets = [{ id: 'x', label: 'X', mode: 'meltdown' }]), 'mode "meltdown" is not a failure mode with symptoms'],
        ['a preset setting a knob its mode does not have', (s) => (s.simulation!.presets = [{ id: 'x', label: 'X', mode: 'loadcell', params: { colour: 'red' } }]), 'mode loadcell has no knob "colour"'],
      ];
      t.equal('the example biprop: problems', errorsOf(bipropJson).join(' | ') || 'none', 'none');
      const biprop = validateSpec(bipropJson).spec!;
      t.equal('the biprop: failure modes with symptoms (all of its library)', `${biprop.failures!.modes.filter((m) => m.symptoms).length} of ${biprop.failures!.modes.length}`, '21 of 21');
      t.equal('the biprop: its presets and console', `${biprop.simulation!.presets!.map((p) => p.id).join(', ')}; console ${biprop.simulation!.console ? `with ${biprop.simulation!.console.valves.length} valves` : 'none'}`, 'hard-start, fuel-starvation; console with 7 valves');
      for (const [label, edit, needle] of cases) {
        const s = clone(solidJson) as unknown as EngineSpec;
        edit(s);
        const errs = errorsOf(s);
        const hit = errs.find((e) => e.includes(needle));
        t.isTrue(`${label} → “${needle}”`, !!hit, hit ?? (errs.join(' | ') || 'accepted'));
      }
    },
  ),
  test(
    'Lua errors in the model and in symptom scripts name their place; an error at run time is reported once',
    'The model and the symptoms are code someone typed. A syntax error must say where and refuse the simulation; an error while it runs must be reported, not stop the data.',
    async (t) => {
      t.equal('the solid motor’s Lua compiles', (await checkSimulation(SOLID_SPEC)).join('; ') || 'none', 'none');
      t.equal('the biprop’s Lua compiles', (await checkSimulation(validateSpec(bipropJson).spec!)).join('; ') || 'none', 'none');
      const bad = clone(SOLID_SPEC);
      bad.simulation!.model = bad.simulation!.model.replace('function step()', 'function step(');
      const e1 = await checkSimulation(bad);
      t.isTrue('a syntax error in the model names simulation.model', e1.some((e) => e.startsWith('simulation.model:')), e1.join(' | '));
      const noStep = clone(SOLID_SPEC);
      noStep.simulation!.model = 'x = 1';
      const e2 = await checkSimulation(noStep);
      t.isTrue('a model without step() is refused', e2.some((e) => e.includes('must define a function step()')), e2.join(' | '));
      const badSym = clone(SOLID_SPEC);
      badSym.failures!.modes[6].symptoms!.physics = 'if burning then\nmem.g = (mem.g or 0) +\nend';
      const e3 = await checkSimulation(badSym);
      t.isTrue('a syntax error in a symptom names the mode, the script and line 3', e3.some((e) => /^failures\.modes\[6\] \(throat-erosion\)\.symptoms\.physics:3:/.test(e)), e3.join(' | '));
      const runtime = clone(SOLID_SPEC);
      runtime.failures!.modes[7].symptoms!.sensors = "out('LC_X', 1)";
      const sim = await make(runtime);
      sim.addFault('loadcell');
      sim.generate(FS); // a second: a thousand steps that each fail
      const errs = sim.takeErrors();
      t.equal('a run-time error is reported once (not every step)', String(errs.length), '1');
      t.isTrue('… naming the mode and the sensor', /^failures\.modes\[7\] \(loadcell\)\.symptoms\.sensors:1: no sensor "LC_X"/.test(errs[0] ?? ''), errs[0] ?? 'none');
      const out = sim.generate(CHUNK);
      t.isTrue('… and the data keeps coming', out.length === SOLID.numRaw * CHUNK, `${out.length} values`);
      sim.close();
    },
  ),
  test(
    'The sequence and the samples: the firing command on its exact sample, readings in range, tones at their frequency, the same run from the same seed',
    'The Game Master writes the firing command from the spec’s phases and fills in the samples between model steps. The command must change on the sample its phase starts, a reading must never leave its transducer’s range, a tone must come out at its frequency, and a run must be reproducible.',
    async (t) => {
      const sim = await make();
      const n = Math.round(6 * FS);
      const out = sim.generate(n);
      const ign = SOLID.index('IGN_CMD');
      const at = (c: number, i: number) => out[c * n + i];
      const firstOn = Array.from({ length: n }, (_, i) => at(ign, i)).findIndex((v) => v > 0.5);
      t.equal('IGN_CMD first on: sample (1.5 s × 5 kHz)', String(firstOn), String(1.5 * FS));
      const onAll = Array.from({ length: 3.7 * FS }, (_, i) => at(ign, firstOn + i)).every((v) => v === 1);
      t.isTrue('… and exactly 1 for the whole 3.7 s fire phase', onAll, String(onAll));
      t.equal('… then 0', String(at(ign, firstOn + 3.7 * FS)), '0');
      let outside = 0;
      SOLID_SPEC.sensors.forEach((s, c) => {
        for (let i = 0; i < n; i++) if (at(c, i) < s.range.lo || at(c, i) > s.range.hi) outside++;
      });
      t.equal('samples outside their sensor’s range', String(outside), '0');
      // the 180 Hz case tone on ACC_RAD in the burn: correlate with sin and cos at 180 Hz over 1 s
      const rad = SOLID.index('ACC_RAD');
      const from = Math.round(2.5 * FS);
      const amp = (hz: number) => {
        let si = 0;
        let co = 0;
        for (let i = 0; i < FS; i++) {
          const w = (2 * Math.PI * hz * i) / FS;
          si += at(rad, from + i) * Math.sin(w);
          co += at(rad, from + i) * Math.cos(w);
        }
        return (2 / FS) * Math.hypot(si, co);
      };
      t.isTrue('ACC_RAD in the burn: a tone at 180 Hz (amplitude about 4 g)', amp(180) > 3.5 && amp(180) < 4.6, `${amp(180).toFixed(2)} g`);
      t.isTrue('… and not at 200 Hz', amp(200) < 0.3, `${amp(200).toFixed(2)} g`);
      sim.close();
      const a = await make(SOLID_SPEC, 5);
      const b = await make(SOLID_SPEC, 5);
      const x = a.generate(FS);
      const y = b.generate(FS);
      t.isTrue('the same seed gives the same samples', x.every((v, i) => v === y[i]), 'identical');
      a.close();
      b.close();
    },
  ),
  test(
    'A failure starts and ends when its timing says',
    'The Game Master can start a failure now, when the engine is firing, or at the next ignition, after a delay, ramp it in, and end it after a time or at shutdown. The lifecycle runs in Lua, step by step, so the start lands on the model step the firing command turns on.',
    async (t) => {
      const sim = await make();
      const id = sim.addFault('loadcell', {}, { start: 'next-ignition' });
      sim.generate(FS); // 1 s: still on the pad
      t.equal('at 1 s, next ignition: armed', sim.faults.find((f) => f.uid === id)?.state ?? 'missing', 'armed');
      sim.generate(FS); // 2 s: fired at 1.5 s
      const f = sim.faults.find((x) => x.uid === id)!;
      t.near('active since the command came on: 0.5 s', f.activeFor ?? -1, 0.5, 1e-9);
      const r = sim.addFault('throat-erosion', {}, { rampS: 2 });
      sim.generate(FS / 2);
      t.near('a 2 s ramp, 0.5 s in: level 0.25', sim.faults.find((x) => x.uid === r)!.level, 0.25, 1e-9);
      const d = sim.addFault('sensor-frozen', {}, { durationS: 1 });
      sim.generate(FS + sim.perStep); // 1 s of steps, then the step at 1 s ends it
      t.equal('lasting 1 s: ended after 1 s', sim.faults.find((x) => x.uid === d)!.state, 'ended');
      const s = sim.addFault('igniter', {}, { endAtShutdown: true });
      sim.generate(2 * FS); // added at 3.501 s; the command goes off at 5.2 s
      t.equal('ending at shutdown: ended when the command went off', sim.faults.find((x) => x.uid === s)!.state, 'ended');
      t.near('… after 1.699 s (from 3.501 s to 5.2 s)', sim.faults.find((x) => x.uid === s)!.activeFor ?? -1, 1.699, 1e-6);
      sim.clearAllFaults();
      t.equal('clear all: none left live', sim.faults.filter((x) => x.state !== 'ended').map((x) => x.kind).join(', ') || 'none', 'none');
      sim.close();
    },
  ),
  test(
    'Two healthy firings raise no anomaly in the detector',
    'The model alone, simulated from the spec through the GPU into the spec’s failure library, must look healthy to it: two passes of the sequence, a fresh motor each, with the thermocouples still warm from the first.',
    async (t) => {
      const { det, log, errors } = await runSolid(t, 20);
      t.equal('anomalies', det.anomalies.map((a) => `${a.rule} at ${(a.start / FS).toFixed(1)} s`).join(', ') || 'none', 'none');
      t.equal('Lua errors', errors.join(' | ') || 'none', 'none');
      const ms = log.entries.filter((e) => e.kind === 'milestone').map((e) => e.text);
      t.equal('firings logged', String(ms.filter((m) => m.startsWith('Steady firing')).length), '2');
      t.note(`Milestones: ${ms.join(' · ')}`);
    },
  ),
  test(
    'Every failure the Game Master injects is found, and its cause judged, by the spec’s own rules',
    'This closes the loop the spec promises: the symptoms the Game Master produces are what the failure library looks for. Each failure is injected into a simulated run; the rule must open, and the true cause must come out likely, or, where the sensors cannot tell it from another, possible and never ruled out.',
    async (t) => {
      // [label, injection, rule that must open, the true candidate, expected verdict]
      const cases: Array<[string, Inject, string, string, 'likely' | 'possible']> = [
        ['TC-NOZ open circuit (burn-out to full scale)', { kind: 'sensor-open', atS: 2.5 }, 'rail:TC_NOZ', 'sensor-open@TC-NOZ', 'likely'],
        ['P-AMB open circuit to the bottom of its range', { kind: 'sensor-open', params: { channel: 'P_AMB', rail: 'low' }, atS: 0.5 }, 'rail:P_AMB', 'sensor-open@P-AMB', 'likely'],
        ['PC frozen in the burn', { kind: 'sensor-frozen', atS: 2.5 }, 'frozen:PC', 'sensor-frozen@PC', 'likely'],
        ['the DAQ stalls in the burn', { kind: 'daq-fault', atS: 2.5 }, 'frozen:LC_F', 'daq-fault', 'likely'],
        ['the DAQ drops out', { kind: 'daq-fault', params: { mode: 'dropout' }, atS: 0.5 }, 'rail:TC_FWD', 'daq-fault', 'likely'],
        ['a dud igniter', { kind: 'igniter', atS: 0.5 }, 'hang-fire', 'igniter', 'likely'],
        ['an open firing circuit', { kind: 'firing-circuit', atS: 0.5 }, 'hang-fire', 'firing-circuit', 'possible'],
        ['a PC transducer reading 98 % low', { kind: 'sensor-bias', atS: 0.5 }, 'hang-fire', 'sensor-bias@PC', 'likely'],
        ['a load cell reading 30 % high', { kind: 'loadcell', atS: 0.5 }, 'cf-high', 'loadcell@LC-F', 'likely'],
        ['throat erosion', { kind: 'throat-erosion', atS: 0.5 }, 'cf-high', 'throat-erosion', 'likely'],
        ['an insulation breach in the burn', { kind: 'insulation-breach', atS: 2.2 }, 'case-heating', 'insulation-breach', 'likely'],
      ];
      for (const [label, inj, rule, truth, want] of cases) {
        const { det, errors, log } = await runSolid(t, 6, inj);
        // a firing that never lit must not be logged with a burn's peak
        if (want === 'likely' && inj.kind === 'igniter') {
          const off = log.entries.find((e) => e.kind === 'milestone' && e.text.startsWith('IGN-CMD off'));
          t.isTrue('… and the log’s peak PC is the igniter’s pop, not a burn', /peak PC [1-4]\d psia/.test(off?.text ?? ''), off?.text ?? 'none');
        }
        const a = det.anomalies.find((x) => x.rule === rule);
        const c = a?.candidates.find((x) => `${x.mode}${x.onTag ? '@' + x.onTag : ''}` === truth);
        const got = c ? c.verdict : a ? 'not a candidate' : 'no anomaly';
        t.equal(`${label}: ${rule} opens, ${truth} is`, got, want);
        if (want === 'possible') t.isTrue('… and nothing else is judged likely', !a!.candidates.some((x) => x.verdict === 'likely'), verdicts(a));
        t.note(`${label}: ${verdicts(a)}${c?.why ? ` (${c.why})` : ''}${errors.length ? ` · errors: ${errors.join('; ')}` : ''}`);
      }
    },
  ),
  test(
    'The model’s helpers: bandnoise() wanders with unit σ, and scale() multiplies everything a sensor reports',
    'bandnoise(hz, q) is the model’s source of slow random wander (the biprop’s cavitation flicker and helium bubbles), and scale(id, k) is how a gain error reaches a sensor’s noise, tones and resonances as well as its value. Both are measured on the solid motor’s simulation.',
    async (t) => {
      const wander = clone(SOLID_SPEC);
      wander.simulation!.model = "local w = bandnoise(25, 0.7)\nfunction step() out('PC', 500 + 10 * w(), 0) end";
      const a = await make(wander, 5);
      const n = 40 * FS;
      const pc = SOLID.index('PC');
      const v = a.generate(n).subarray(pc * n, (pc + 1) * n);
      a.close();
      let s1 = 0, s2 = 0;
      for (const x of v) { s1 += x; s2 += x * x; }
      const sd = Math.sqrt(s2 / n - (s1 / n) ** 2);
      t.near('PC mean over 40 s (500 + 10 × wander)', s1 / n, 500, 1.5);
      t.relNear('PC σ = 10 × the wander’s unit σ', sd, 10, 0.04);
      // the same run twice from one seed, once with every reading of ACC_RAD scaled ×2 (noise, tone and resonance)
      const scaled = clone(SOLID_SPEC);
      scaled.failures!.modes[7].symptoms!.sensors = "scale('ACC_RAD', 2)";
      const runs: Float32Array[] = [];
      for (const spec of [SOLID_SPEC, scaled]) {
        const sim = await make(spec, 9);
        sim.setMode('fire');
        sim.addFault('loadcell');
        sim.generate(FS);
        runs.push(sim.generate(FS));
        sim.close();
      }
      const acc = SOLID.index('ACC_RAD');
      let worst = 0;
      for (let i = 0; i < FS; i++) worst = Math.max(worst, Math.abs(runs[1][acc * FS + i] - 2 * runs[0][acc * FS + i]));
      t.near('ACC_RAD scaled ×2: largest |scaled − 2 × plain| over a second of the burn (g)', worst, 0, 1e-3);
    },
  ),
  test(
    'The simulation runs far faster than real time',
    'The Game Master runs in a worker and streams live. A second of the solid motor (9 channels at 5 kHz, 1,000 Lua model steps) must take a small part of a second to make, and a second of the biprop well under one.',
    async (t) => {
      const sim = await make();
      sim.addFault('throat-erosion');
      sim.generate(FS); // warm up
      const t0 = performance.now();
      sim.generate(5 * FS);
      const per = (performance.now() - t0) / 5;
      t.note(`${per.toFixed(1)} ms of work per simulated second`);
      t.isTrue('under 100 ms per simulated second', per < 100, `${per.toFixed(1)} ms`);
      sim.close();
      const bp = await make(validateSpec(bipropJson).spec!, 3);
      bp.generate(20_000);
      const b0 = performance.now();
      bp.generate(5 * 20_000);
      const bper = (performance.now() - b0) / 5;
      t.note(`The biprop (16 channels at 20 kHz, 4,000 Lua model steps a second): ${bper.toFixed(1)} ms of work per simulated second`);
      t.isTrue('the biprop: under 300 ms per simulated second', bper < 300, `${bper.toFixed(1)} ms`);
      bp.close();
    },
  ),
]);
