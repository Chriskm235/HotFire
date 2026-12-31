/**
 * Suite 21: per-sample rule triggers.
 *
 * A rule's trigger is a formula the GPU evaluates on every sample. Its tally (the first and last
 * sample it held on, and on how many) must match a float64 evaluation of the same formula sample
 * by sample, across chunk, workgroup and ring-wrap boundaries, with derived channels and constants
 * in it. It must count every sample between two readouts and none twice. The detector must open
 * the rule's anomaly at exactly the first sample, with no persist time, and run its tests.
 */
import { suite, test } from '../harness';
import { ChannelSet } from '../../shared/spec/channel-set';
import { tallyReference, triggersOf, triggerWgsl, type TriggerHit } from '../../shared/spec/triggers';
import type { EngineSpec, RuleDef } from '../../shared/spec/types';
import { validateSpec } from '../../shared/spec/validate';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import { SpecDetector } from '../../hotfire/detect/spec-detector';
import type { DetectorEvent } from '../../hotfire/detect/detector';
import type { WindowStats } from '../../hotfire/gpu/kernels/finalize';
import solidJson from '../../shared/spec/examples/solid-motor.hotfire.json';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const problems = (spec: unknown) => validateSpec(spec).errors.join(' | ') || 'none';

/** The solid motor with four trigger rules added after its own. */
function withTriggers(): EngineSpec {
  const spec = clone(solidJson) as unknown as EngineSpec;
  const mode = spec.failures!.modes[0].id;
  const rule = (r: Partial<RuleDef> & Pick<RuleDef, 'id' | 'channels'>): RuleDef => ({ title: r.id, check: 'return 0', candidates: [], ...r });
  spec.failures!.rules.push(
    rule({ id: 'spike', channels: ['PC'], trigger: 'PC > 1000', hold: 0, candidates: [{ mode, because: 'it would spike', test: "if now then return likely('the trigger held') end" }] }),
    rule({ id: 'hot:{ch}', each: ['TC_FWD', 'TC_AFT'], channels: ['{ch}'], trigger: '{ch} > 500 and PC > minPc' }),
    rule({ id: 'thrust-lbf', channels: ['LC_F'], trigger: 'F_LBF > 1000' }),
    rule({ id: 'never', channels: ['PC'], trigger: 'PC < -1000' }),
  );
  return spec;
}

const show = (h: TriggerHit | null | undefined) => (h ? `${h.first}–${h.last} ×${h.count}` : 'none');

export const triggersSuite = suite('21 · Per-sample rule triggers', 'src/shared/spec/triggers.ts, src/hotfire/gpu/kernels/trigger.ts, src/hotfire/detect/spec-detector.ts', [
  test(
    'The GPU counts every sample a trigger holds on, exactly as float64 does',
    "Five triggers (one rule, an each rule's two copies, one on a derived channel, one that never holds) over 5,000 samples sent in chunks of 1,234 into a ring of 4,096, so a chunk ends inside a workgroup and the ring wraps. Each spike is far from its threshold, so float32 and float64 agree on every sample. The tally must give the same first and last sample and the same count as a float64 evaluation, and a readout must empty it: the next only counts what came after.",
    async (t) => {
      const spec = validateSpec(withTriggers()).spec!;
      const set = new ChannelSet(spec);
      const trig = triggersOf(set);
      t.equal('triggers, each rule expanded', trig.map((x) => x.id).join(', '), 'spike, hot:TC_FWD, hot:TC_AFT, thrust-lbf, never');
      t.equal('… one test each in the shader', (triggerWgsl(set, trig).match(/hit\(\d+u, idx\)/g) ?? []).length, 5);
      const fs = 5000;
      const rest: Record<string, number> = { PC: 14.7, LC_F: 0, TC_FWD: 22, TC_AFT: 22, TC_NOZ: 22, ACC_AX: 0, ACC_RAD: 0, P_AMB: 101.3, IGN_CMD: 0 };
      const sample = (i: number): number[] => {
        const v = { ...rest };
        if (i === 257 || i === 258 || i === 4999) v.PC = 1500; // a workgroup boundary, and the last sample
        if (i >= 1000 && i <= 1100) v.PC = 800;
        if (i >= 1000 && i <= 1009) v.TC_FWD = 600; // hot while burning: holds
        if (i === 300) v.TC_AFT = 600; // hot at rest (PC below minPc): does not
        if (i >= 2047 && i <= 2049) v.LC_F = 5000; // 1124 lbf
        if (i >= 4094 && i <= 4100) v.LC_F = 5000; // across the ring's wrap
        return set.sensors.map((c) => Math.fround(v[c.id]));
      };
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 12, maxChunk: 1234, fftSize: 1024, channels: set });
      const send = (from: number, to: number) => {
        for (let a = from; a < to; a += 1234) {
          const n = Math.min(1234, to - a);
          const chunk = new Float32Array(set.numRaw * n);
          for (let i = 0; i < n; i++) sample(a + i).forEach((x, ch) => (chunk[ch * n + i] = x));
          const enc = t.gpu.device.createCommandEncoder();
          engine.ingest(enc, chunk, n, 'eu');
          t.gpu.ctx.submit(enc);
        }
      };
      const readout = async () => {
        const enc = t.gpu.device.createCommandEncoder();
        engine.analyze(enc, 1000, 50, 64);
        t.gpu.ctx.submit(enc);
        await engine.afterSubmit();
        return engine.latest!.monitor!.triggers;
      };
      send(0, 5000);
      const got = await readout();
      const rows = Array.from({ length: 5000 }, (_, i) => {
        const s = sample(i);
        return [...s, ...set.deriveReference(s)];
      });
      const want = tallyReference(set, trig, rows);
      trig.forEach((tr, k) => t.equal(`${tr.id}: ${tr.text}`, show(got.get(tr.rule)), show(want[k])));
      t.equal('… a spike on the last sample is counted', show(got.get(trig[0].rule)), '257–4999 ×3');
      send(5000, 5600);
      t.equal('the next readout: only what came after (nothing held)', [...(await readout()).keys()].length, 0);
      engine.reset();
      const spike = (i: number) => (i === 5 ? { ...rest, PC: 1500 } : rest);
      const chunk = new Float32Array(set.numRaw * 100);
      for (let i = 0; i < 100; i++) set.sensors.forEach((c, ch) => (chunk[ch * 100 + i] = spike(i)[c.id]));
      const enc = t.gpu.device.createCommandEncoder();
      engine.ingest(enc, chunk, 100, 'eu');
      t.gpu.ctx.submit(enc);
      t.equal('after a reset, sample numbers start again', show((await readout()).get(trig[0].rule)), '5–5 ×1');
    },
  ),
  test(
    'A trigger opens its anomaly at the very sample, with no persist time, and its tests run',
    "The rule's check never holds (return 0), so only the trigger can open it. A hit on samples 1,037 to 1,042 in the window ending at 1,100 must open an error that starts at sample 1,037, not at the window, and not after the default 0.2 s persist time. The candidate's test, which reads now, must run in that same window. With no more hits and the check clear, it must close after the rule's clear time (1 s).",
    async (t) => {
      const spec = validateSpec(withTriggers()).spec!;
      const set = new ChannelSet(spec);
      const det = (await SpecDetector.create(set)).detector!;
      const k = det.rules.findIndex((r) => r.id === 'spike');
      const RATE = 1000;
      const stats: WindowStats[] = set.channels.map(() => ({ n: 100, mean: 0, variance: 0, std: 0, min: 0, max: 0, exceedances: 0, firstExceedance: null, firstExceedanceAgo: null, axisLo: 0, axisHi: 1, limitLoFrac: null, limitHiFrac: null, windowSeconds: 0.1 }));
      set.sensors.forEach((c, i) => {
        const v = c.id === 'P_AMB' ? 101.3 : c.id.startsWith('TC') ? 22 : c.id === 'PC' ? 14.7 : 0;
        Object.assign(stats[i], { mean: v, min: v, max: v });
      });
      const events: DetectorEvent[] = [];
      for (let end = 100; end <= 3000; end += 100)
        events.push(...det.update({ end, sampleRate: RATE, stats, peak: null, triggers: end === 1100 ? new Map([[k, { first: 1037, last: 1042, count: 6 }]]) : undefined }));
      const mine = events.filter((e) => 'anomaly' in e && e.anomaly.rule === 'spike');
      t.equal('events', mine.map((e) => `${e.type}@${e.at}`).join(' '), 'opened@1037 likely@1100 cleared@2200');
      const a = (mine[0] as { anomaly: import('../../hotfire/detect/detector').Anomaly }).anomaly;
      t.equal('… an error', a.severity, 'error');
      t.equal('… saying what held', a.detail, 'PC > 1000 on 6 samples from 1.0370 s');
      t.equal('… the test, run with now', a.candidates[0].why, 'the trigger held');
      t.equal('no other rule opened', events.filter((e) => e.type === 'opened' && 'anomaly' in e && (e as { anomaly: { rule: string } }).anomaly.rule !== 'spike').length, 0);
    },
  ),
  test(
    'A trigger must be a formula that gives true or false, over channels and constants',
    'A trigger is checked like a derived channel: it must parse, give true or false, and name only channels and constants. {ch} needs an each list, and is filled in for each copy.',
    async (t) => {
      const bad = (trigger: string, each?: string[]) => {
        const spec = clone(solidJson) as unknown as EngineSpec;
        spec.failures!.rules = [{ id: each ? 'r:{ch}' : 'r', title: 'r', channels: [each ? '{ch}' : 'PC'], ...(each ? { each } : {}), check: 'return 0', candidates: [], trigger }];
        return problems(spec);
      };
      t.equal('a comparison over a sensor, a derived channel and a constant', bad('PC > minPc and F_LBF > 10'), 'none');
      t.equal('{ch} in an each rule', bad('{ch} > 500', ['TC_FWD', 'TC_AFT']), 'none');
      t.equal('a number, not true or false', bad('PC + 1'), 'failures.rules[0] (r): trigger "PC + 1" must give true or false (a comparison)');
      t.equal('a name that is not a channel', bad('PCX > 1'), 'failures.rules[0] (r): trigger "PCX > 1" uses "PCX", which is not a channel or a constant');
      t.equal('{ch} with no each list', bad('{ch} > 1'), 'failures.rules[0] (r): the trigger uses {ch} but the rule has no each list');
      t.isTrue('a formula that does not parse', bad('PC >').startsWith('failures.rules[0] (r): trigger "PC >": '), bad('PC >'));
    },
  ),
]);
