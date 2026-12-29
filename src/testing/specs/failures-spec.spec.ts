import { suite, test } from '../harness';
import { ChannelSet } from '../../shared/spec/channel-set';
import { expandRules, validateFailures } from '../../shared/spec/failures';
import { validateSpec } from '../../shared/spec/validate';
import type { EngineSpec, FailuresDef } from '../../shared/spec/types';
import type { Anomaly, DetectorEvent } from '../../hotfire/detect/detector';
import type { WindowStats } from '../../hotfire/gpu/kernels/finalize';
import { checkFailures } from '../../hotfire/detect/lua-host';
import { SpecDetector } from '../../hotfire/detect/spec-detector';
import solidJson from '../../shared/spec/examples/solid-motor.hotfire.json';
import { BIPROP } from '../../shared/channels';
import { FEED_MODEL, NOMINAL, nominalPerformance } from '../../shared/operating-point';

/**
 * Phase 3 of the engine spec: the failure library lives in the spec, as failure modes and rules
 * whose checks and tests are Lua. These tests check the library's structure is validated, that
 * per-channel rules expand, that Lua errors are reported by rule, and that the spec-driven detector
 * keeps its bookkeeping (persist, clear, verdict hold, the last cause standing)
 * on the solid motor's example library, fed synthetic GPU window statistics. The biprop example's
 * library (its detector, checked against the Game Master in suite 14) is checked here for its numbers.
 */
const SOLID_SPEC = validateSpec(solidJson).spec!;
const SOLID = new ChannelSet(SOLID_SPEC);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const RATE = 1000;
const WINDOW = 100;

/** A healthy motor at rest, and burning steadily: each channel's mean and σ. */
const REST: Record<string, [number, number]> = {
  PC: [14.7, 0.3], LC_F: [0, 2], TC_FWD: [22, 0.1], TC_AFT: [22, 0.1], TC_NOZ: [22, 0.1], ACC_AX: [0, 0.05], ACC_RAD: [0, 0.05], P_AMB: [101.3, 0.02], IGN_CMD: [0, 0],
};
const BURN: Record<string, [number, number]> = { ...REST, PC: [780, 4], LC_F: [2600, 15], TC_NOZ: [400, 2], ACC_AX: [0, 2], ACC_RAD: [0, 2], IGN_CMD: [1, 0] };

type Scene = Record<string, [number, number]>;

/** One window's statistics: the sensors as given, the derived channels from their means (as the GPU computes them). */
function windowStats(scene: Scene, set: ChannelSet = SOLID): WindowStats[] {
  const means = set.sensors.map((c) => scene[c.id][0]);
  const derived = set.deriveReference(means);
  return set.channels.map((c, k) => {
    const [mean, sd] = k < set.numRaw ? scene[c.id] : [derived[k - set.numRaw], 0];
    return {
      n: WINDOW, mean, variance: sd * sd, std: sd, min: mean - 2 * sd, max: mean + 2 * sd, exceedances: 0, firstExceedance: null, firstExceedanceAgo: null,
      axisLo: 0, axisHi: 1, limitLoFrac: null, limitHiFrac: null, windowSeconds: WINDOW / RATE,
    };
  });
}

/** Feed `seconds` of windows, the scene chosen per window by data time. */
function feed(det: SpecDetector, from: number, seconds: number, scene: (t: number) => Scene, events: DetectorEvent[], absent?: ReadonlySet<number>): number {
  let end = Math.round(from * RATE);
  const stop = Math.round((from + seconds) * RATE);
  while (end < stop) {
    end += WINDOW;
    events.push(...det.update({ end, sampleRate: RATE, stats: windowStats(scene(end / RATE)), peak: null, absent }));
  }
  return end / RATE;
}

const make = async (spec: EngineSpec = SOLID_SPEC): Promise<SpecDetector> => {
  const { detector, errors } = await SpecDetector.create(new ChannelSet(spec));
  if (!detector) throw new Error(errors.join('; '));
  return detector;
};
const verdicts = (a: Anomaly | undefined) => (a ? a.candidates.map((c) => `${c.verdict === 'likely' ? '+' : c.verdict === 'ruled-out' ? '−' : '?'}${c.mode}${c.onTag ? '@' + c.onTag : ''}`).join(' ') : 'no anomaly');
const opened = (det: SpecDetector, rule: string) => det.anomalies.find((a) => a.rule === rule);

function errorsOf(def: unknown, spec: EngineSpec = SOLID_SPEC): string[] {
  const errors: string[] = [];
  const parts = new Set(spec.schematic!.parts.filter((p) => !p.partOf).map((p) => p.id));
  validateFailures(def, new Set([...spec.sensors, ...spec.derived].map((c) => c.id)), parts, (where, msg) => errors.push(`${where}: ${msg}`));
  return errors;
}

export const failuresSpecSuite = suite('17 · Engine spec failure library and Lua detector', 'src/shared/spec/failures.ts, src/hotfire/detect/lua-host.ts, src/hotfire/detect/spec-detector.ts', [
  test(
    'The failure library is validated with the rest of the spec, and each-rules expand per channel',
    'A library that names a mode, channel or part that does not exist would open anomalies no one can act on. Each mistake must be reported where it is, before anything runs.',
    async (t) => {
      const lib = SOLID_SPEC.failures!;
      t.equal('the solid motor\'s library: no errors', errorsOf(lib).join('; ') || 'none', 'none');
      const rules = expandRules(lib, (id) => ({ tag: SOLID.channels[SOLID.index(id)].tag, unit: SOLID.channels[SOLID.index(id)].unit }));
      t.equal('rules after expansion (8 rail + 2 frozen + 3 single)', String(rules.length), '13');
      const pc = rules.find((r) => r.id === 'rail:PC');
      t.equal('rail:PC: title with the tag filled in', pc?.title ?? 'missing', 'PC pinned to a rail');
      t.equal('rail:PC: its channel and the sensor-open candidate\'s channel', `${pc?.channels.join(',')} / ${pc?.candidates[0].on}`, 'PC / PC');
      const cases: Array<[string, (f: FailuresDef) => void, string]> = [
        ['a candidate with an unknown mode', (f) => (f.rules[3].candidates[0].mode = 'gremlins'), 'mode "gremlins" is not a failure mode id'],
        ['a rule on an unknown channel', (f) => (f.rules[2].channels = ['IGN_CMD', 'PC_TYPO']), '"PC_TYPO" is not a channel id'],
        ['{ch} in a rule with no each list', (f) => delete f.rules[0].each, 'the id uses {ch} but the rule has no each list'],
        ['an each rule without {ch} in its id', (f) => (f.rules[1].id = 'frozen'), 'an each rule needs {ch} in its id'],
        ['a part not on the schematic', (f) => (f.rules[2].part = 'launch-pad'), 'is not a part of the schematic'],
        ['a duplicate mode id', (f) => f.modes.push({ ...f.modes[0] }), 'duplicate failure mode id "sensor-open"'],
        ['a candidate without a because', (f) => (f.rules[2].candidates[0].because = ''), 'needs a because'],
        ['a negative persist time', (f) => (f.rules[2].persist = -1), 'persist must be a number of seconds ≥ 0'],
        ['an empty check', (f) => (f.rules[4].check = '  '), 'needs a check'],
        ['an unknown category', (f) => ((f.modes[0] as { category: string }).category = 'Gremlins'), 'category must be one of'],
        // per-channel placeholders (vars), the channels a rule needs, and the firing-episode log lines
        ['vars that leave out an each channel', (f) => (f.rules[1].vars = { PC: { what: 'chamber' } }), 'vars has nothing for "LC_F"'],
        ['a part filled in from vars, checked per channel', (f) => Object.assign(f.rules[1], { vars: { PC: { home: 'motor' }, LC_F: { home: 'test-cell' } }, part: '{home}' }), 'part "test-cell" is not a part of the schematic'],
        ['vars on a rule with no each list', (f) => (f.rules[2].vars = { PC: { x: 'y' } }), 'vars needs an each list'],
        ['a needs channel that does not exist', (f) => (f.rules[2].needs = ['LC_F', 'TC_NOWHERE']), 'needs: "TC_NOWHERE" is not a channel id'],
        ['an episode steady list with an unknown channel', (f) => (f.episodes = { steady: ['PC', 'THRUST'] }), 'failures.episodes.steady: no channel "THRUST"'],
      ];
      for (const [label, edit, needle] of cases) {
        const f = clone(lib);
        edit(f);
        const errs = errorsOf(f);
        t.isTrue(`${label} → “${needle}”`, errs.some((e) => e.includes(needle)), errs.join(' | ') || 'no errors');
      }
      const whole = clone(solidJson) as unknown as EngineSpec;
      whole.failures!.rules[2].channels = ['NOPE'];
      t.isTrue('validateSpec reports failure-library errors with the rest of the spec', validateSpec(whole).errors.some((e) => e.includes('"NOPE"')), validateSpec(whole).errors.join(' | '));
      const parts = clone(solidJson) as unknown as EngineSpec;
      parts.schematic!.parts.find((p) => p.id === 'nozzle')!.faults = ['throat-erosion', 'clog'];
      const pe = validateSpec(parts).errors;
      t.isTrue('a part naming a failure the library does not have → “"clog" is not a failure mode”', pe.some((e) => e.includes('(nozzle)') && e.includes('"clog" is not a failure mode')), pe.join(' | ') || 'no errors');
    },
  ),
  test(
    'Lua errors name the rule they are in',
    'Checks and tests are code someone typed in a browser. A syntax error must say which rule and line, and refuse the whole library; an error at run time must be logged, not stop the detector.',
    async (t) => {
      t.equal('the solid motor\'s Lua compiles', (await checkFailures(SOLID, SOLID_SPEC.failures!)).join('; ') || 'none', 'none');
      const bad = clone(SOLID_SPEC.failures!);
      bad.rules[2].check = "if command == 'on' then\n  return 2 +\nend";
      const errs = await checkFailures(SOLID, bad);
      t.isTrue('a syntax error in hang-fire\'s check names the rule and line 3', errs.some((e) => e.startsWith('failures.rules[2] (hang-fire) check:3:')), errs.join(' | '));
      const badTest = clone(SOLID_SPEC.failures!);
      badTest.rules[3].candidates[1].test = 'return likely(';
      const e2 = await checkFailures(SOLID, badTest);
      t.isTrue('a syntax error in a test names the candidate', e2.some((e) => e.startsWith('failures.rules[3] (cf-high) candidates[1] test:')), e2.join(' | '));
      const badLib = clone(SOLID_SPEC.failures!);
      badLib.library = 'function burning(\n';
      const e3 = await checkFailures(SOLID, badLib);
      t.isTrue('a syntax error in the library names it', e3.some((e) => e.startsWith('failures.library:')), e3.join(' | '));
      const { detector } = await SpecDetector.create(new ChannelSet({ ...SOLID_SPEC, failures: bad }));
      t.equal('a library with a compile error gives no detector', detector ? 'a detector' : 'none', 'none');

      const runtime = clone(SOLID_SPEC);
      runtime.failures!.rules[4].check = "if m('TC_AFTT') > 0 then return 1 end return 0";
      const det = await make(runtime);
      const events: DetectorEvent[] = [];
      feed(det, 0, 3, () => REST, events);
      const se = events.filter((e) => e.type === 'script-error');
      t.equal('a run-time error is reported once (not every window)', String(se.length), '1');
      t.isTrue('… naming the rule and the missing channel', se[0]?.type === 'script-error' && se[0].text.includes('case-heating') && se[0].text.includes('no channel "TC_AFTT"'), se[0]?.type === 'script-error' ? se[0].text : 'none');
      t.equal('… and the other rules keep running (nothing opened on a healthy motor)', String(det.anomalies.length), '0');
    },
  ),
  test(
    'A healthy firing raises nothing and is logged from the firing command',
    'The firing command (the spec\'s roles.firingCommand) drives the stand state the rules see, for any engine. A healthy run must open no anomalies, and the log must show it start, settle and end.',
    async (t) => {
      const det = await make();
      const ev: DetectorEvent[] = [];
      let at = feed(det, 0, 3, () => REST, ev);
      at = feed(det, at, 4, () => BURN, ev);
      feed(det, at, 3, () => REST, ev);
      t.equal('anomalies over rest, a 4 s burn and rest', det.anomalies.map((a) => `${a.rule}: ${a.detail}`).join(' | ') || 'none', 'none');
      const ms = ev.filter((e) => e.type === 'milestone').map((e) => (e.type === 'milestone' ? e.text : ''));
      // a solid motor burns out with the fire command still on: no chamber pressure then is not a hang-fire
      const det2 = await make();
      let at2 = feed(det2, 0, 2, () => REST, ev);
      at2 = feed(det2, at2, 3, () => BURN, ev);
      at2 = feed(det2, at2, 1.5, () => ({ ...REST, IGN_CMD: [1, 0] }), ev);
      feed(det2, at2, 2, () => REST, ev);
      t.equal('burnout with the fire command still on: anomalies', det2.anomalies.map((a) => a.rule).join(', ') || 'none', 'none');
      t.equal('milestones', ms.join(' | '), 'IGN-CMD on: firing | Steady firing: PC 780 psia, LC-F 2600 N, F (lbf) 585 lbf | IGN-CMD off: firing lasted 4.00 s, peak PC 788 psia');
      // the spec's own wording, as the Engine spec tab writes it
      const worded = clone(SOLID_SPEC);
      worded.failures!.episodes = { on: 'Igniter fired', off: 'Igniter safed', steady: ['F_LBF', 'PC'] };
      const det3 = await make(worded);
      const ev3: DetectorEvent[] = [];
      let at3 = feed(det3, 0, 3, () => REST, ev3);
      at3 = feed(det3, at3, 4, () => BURN, ev3);
      feed(det3, at3, 3, () => REST, ev3);
      const ms3 = ev3.filter((e) => e.type === 'milestone').map((e) => (e.type === 'milestone' ? e.text : ''));
      t.equal('… in the spec\'s own words', ms3.join(' | '), 'Igniter fired: firing | Steady firing: F (lbf) 585 lbf, PC 780 psia | Igniter safed: firing lasted 4.00 s, peak PC 788 psia');
    },
  ),
  test(
    'A pinned sensor: the anomaly opens, the DAQ is ruled out, the sensor is left as the cause, and it clears',
    'The detector\'s bookkeeping: a check holds `persist` before an anomaly opens, a verdict holds `hold` (0.5 s) before it changes, the one cause left standing becomes likely, and the anomaly closes after `clear` (1 s) of healthy data.',
    async (t) => {
      const det = await make();
      const ev: DetectorEvent[] = [];
      let at = feed(det, 0, 2, () => REST, ev);
      at = feed(det, at, 0.2, () => ({ ...REST, PC: [2000, 0] }), ev);
      t.equal('two windows pinned (0.1 s apart): not yet open', opened(det, 'rail:PC') ? 'open' : 'not yet', 'not yet');
      at = feed(det, at, 0.1, () => ({ ...REST, PC: [2000, 0] }), ev);
      t.equal('a third window, 0.2 s after the first: open (persist 0.2 s)', opened(det, 'rail:PC') ? 'open' : 'not yet', 'open');
      const a = opened(det, 'rail:PC')!;
      t.equal('severity and title', `${a?.severity} · ${a?.title}`, 'error · PC pinned at the top of its range');
      t.equal('channels and part', `${a?.channelIds.join(',')} · ${a?.comp}`, 'PC · motor');
      t.equal('verdicts at once', verdicts(a), '?sensor-open@PC ?daq-fault');
      at = feed(det, at, 0.5, () => ({ ...REST, PC: [2000, 0] }), ev);
      t.equal('verdicts after the hold', verdicts(a), '+sensor-open@PC −daq-fault');
      t.isTrue('the DAQ is ruled out by a live channel', /on the same DAQ is reading live/.test(a.candidates[1].why), a.candidates[1].why);
      t.equal('the sensor is the last cause standing', a.candidates[0].why, 'every other cause has been ruled out');
      at = feed(det, at, 0.9, () => REST, ev);
      t.equal('0.9 s back to normal: still open (clear 1 s)', a.end === null ? 'open' : 'cleared', 'open');
      feed(det, at, 0.2, () => REST, ev);
      t.equal('after 1 s: cleared', a.end === null ? 'open' : 'cleared', 'cleared');
      t.equal('events in order', ev.filter((e) => e.type !== 'milestone').map((e) => e.type).join(', '), 'opened, ruled-out, likely, cleared');
    },
  ),
  test(
    'Tests weigh the other channels: no ignition, a Pc transducer reading low, a load cell reading high, throat erosion',
    'Each candidate\'s test is evidence from other channels. The same symptom must point at different causes depending on what thrust, Pc and their history say.',
    async (t) => {
      const run = async (label: string, rule: string, scene: (t: number) => Scene, seconds: number, want: string) => {
        const det = await make();
        const ev: DetectorEvent[] = [];
        const at = feed(det, 0, 2, () => REST, ev);
        feed(det, at, seconds, (s) => scene(s - at), ev);
        const a = opened(det, rule);
        t.equal(label, verdicts(a), want);
        return a;
      };
      await run('fire command on, no Pc and no thrust', 'hang-fire', () => ({ ...REST, IGN_CMD: [1, 0] }), 2, '?igniter ?firing-circuit −sensor-bias@PC');
      const pcLow = await run('fire command on, no Pc but full thrust', 'hang-fire', () => ({ ...BURN, PC: [14.7, 0.3] }), 2, '−igniter −firing-circuit +sensor-bias@PC');
      t.isTrue('… with the thrust as the evidence', /thrust reads 2600\.0 N/.test(pcLow?.candidates[2].why ?? ''), pcLow?.candidates[2].why ?? 'none');
      await run('Cf high from a load cell reading 3300 N with Pc in its band', 'cf-high', () => ({ ...BURN, LC_F: [3300, 15] }), 3, '−throat-erosion +loadcell@LC-F −sensor-bias@PC');
      // Pc sags 780 → 680 psia over 3 s while thrust holds: Cf rises, and Pc fell over the last 2 s
      const erosion = await run('Cf high as Pc sags with thrust steady', 'cf-high', (s) => ({ ...BURN, PC: [780 - Math.min(100, 50 * s), 4] }), 3, '+throat-erosion ?loadcell@LC-F ?sensor-bias@PC');
      t.isTrue('… with the Pc history as the evidence', /PC fell \d+ % in 2 s/.test(erosion?.candidates[0].why ?? ''), erosion?.candidates[0].why ?? 'none');
    },
  ),
  test(
    'Rules on a channel the source does not send are skipped',
    'A source that sends a subset of the spec\'s sensors must not raise anomalies from the zeros where the rest would be.',
    async (t) => {
      const det = await make();
      const ev: DetectorEvent[] = [];
      feed(det, 0, 2, () => ({ ...REST, PC: [0, 0] }), ev, new Set([SOLID.index('PC'), SOLID.index('CF')]));
      t.equal('PC absent, reading 0: anomalies', det.anomalies.map((a) => a.rule).join(', ') || 'none', 'none');
      const det2 = await make();
      feed(det2, 0, 2, () => ({ ...REST, PC: [0, 0] }), ev);
      t.equal('PC sent, reading 0: anomalies', det2.anomalies.map((a) => a.rule).join(', ') || 'none', 'rail:PC');
    },
  ),
  test(
    'The biprop example\'s library is valid and quotes the stand\'s datasheet numbers',
    'The biprop thruster\'s detector is Lua in its spec, ported from HotFire\'s original TypeScript rules. Its numbers are typed into the library text, so this test reads them back and compares them with the operating point the Game Master\'s simulator is built on: if the stand\'s design changes, the library must change with it.',
    async (t) => {
      const lib = BIPROP.spec.failures!;
      t.equal('the biprop library: no errors', errorsOf(lib, BIPROP.spec).join('; ') || 'none', 'none');
      t.equal('its Lua compiles', (await checkFailures(BIPROP, lib)).join('; ') || 'none', 'none');
      const rules = expandRules(lib, (id) => ({ tag: BIPROP.channels[BIPROP.index(id)].tag, unit: BIPROP.channels[BIPROP.index(id)].unit }));
      t.equal('failure modes', String(lib.modes.length), '21');
      t.equal('rules after expansion', String(rules.length), '83');
      const flow = rules.find((r) => r.id === 'flow-low:FM_FU');
      t.equal('flow-low:FM_FU: title and part filled in from its vars', `${flow?.title} · ${flow?.part}`, 'Fuel flow low · feed-fu');
      t.equal('… and a candidate\'s because', flow?.candidates[0].because ?? 'missing', 'debris or frozen propellant restricts the fuel side');
      const num = (re: RegExp) => Number(re.exec(lib.library ?? '')?.[1] ?? NaN);
      const nominal = /NOMINAL = \{ pc = ([\d.]+), ox = ([\d.]+), fu = ([\d.]+) \}/.exec(lib.library ?? '');
      t.equal('NOMINAL: Pc, ox and fuel flow', nominal ? nominal.slice(1).join(' / ') : 'missing', `${NOMINAL.pc_psia} / ${NOMINAL.ox_gps} / ${NOMINAL.fu_gps}`);
      t.near('THRUST_PER_PSIA: nominal thrust ÷ nominal Pc', num(/THRUST_PER_PSIA = ([\d.]+)/), nominalPerformance().thrust_N / NOMINAL.pc_psia, 1e-9);
      const sides = [...(lib.library ?? '').matchAll(/name = '(Ox|Fuel)'.*?set = ([\d.]+), firing = ([\d.]+)/g)].map((m) => `${m[1]} ${m[2]}/${m[3]}`);
      t.equal('SIDES: tank set and firing pressure, psia', sides.join(', '), `Ox ${FEED_MODEL.tankSet[0]}/${FEED_MODEL.tankFiring[0]}, Fuel ${FEED_MODEL.tankSet[1]}/${FEED_MODEL.tankFiring[1]}`);
    },
  ),
  test(
    'One Lua call per window is fast enough to run live',
    'The detector runs once per 100 ms monitor window on the main thread. All of a window\'s rules run in one call into Lua; it must take a small part of a frame.',
    async (t) => {
      const det = await make();
      const ev: DetectorEvent[] = [];
      const scene = windowStats(BURN);
      for (let i = 1; i <= 20; i++) det.update({ end: i * WINDOW, sampleRate: RATE, stats: scene, peak: null }); // warm up
      const n = 300;
      const t0 = performance.now();
      for (let i = 21; i < 21 + n; i++) ev.push(...det.update({ end: i * WINDOW, sampleRate: RATE, stats: scene, peak: null }));
      const per = (performance.now() - t0) / n;
      t.note(`${per.toFixed(3)} ms per window for ${det.rules.length} rules and ${SOLID.numCh} channels`);
      t.isTrue('the solid motor: under 2 ms per window', per < 2, `${per.toFixed(3)} ms`);
      // the biprop, firing steadily at its nominal point: its 83 rules and their tests
      const big = (await SpecDetector.create(BIPROP)).detector!;
      const firing: Scene = Object.fromEntries(BIPROP.sensors.map((c) => [c.id, [c.expected?.firing?.value ?? 0, (c.expected?.firing?.tolerance ?? 1) / 6] as [number, number]]));
      Object.assign(firing, { TC_WALL: [600, 0.4], TC_THR: [800, 0.4], ACC_X: [0, 1.5], ACC_Y: [0, 1.5], FV_CMD: [1, 0] });
      const bs = windowStats(firing, BIPROP);
      for (let i = 1; i <= 40; i++) big.update({ end: i * WINDOW * 20, sampleRate: RATE * 20, stats: bs, peak: null });
      const t1 = performance.now();
      for (let i = 41; i < 41 + n; i++) big.update({ end: i * WINDOW * 20, sampleRate: RATE * 20, stats: bs, peak: null });
      const bper = (performance.now() - t1) / n;
      t.note(`${bper.toFixed(3)} ms per window for the biprop's ${big.rules.length} rules and ${BIPROP.numCh} channels`);
      t.isTrue('the biprop: under 2 ms per window', bper < 2, `${bper.toFixed(3)} ms`);
    },
  ),
]);
