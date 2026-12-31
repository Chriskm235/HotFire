/**
 * Suite 19: the failure library and simulation editor on the Edit tab.
 *
 * The page edits the spec in place: every add, move, rename and delete must leave a spec that passes
 * its checks, or exactly the one problem a person has to fix. Scripts are plain Lua; the editor checks
 * them with real Lua 5.4 (wasmoon) as they are typed.
 */
import { suite, test } from '../harness';
import { luaSyntaxError, scriptsOf } from '../../hotfire/library/scripts-panel';
import * as lib from '../../hotfire/library/library-edit';
import { checkFailures } from '../../hotfire/detect/lua-host';
import { checkSimulation } from '../../gamemaster/sim/spec-sim';
import { episodeWords } from '../../shared/spec/failures';
import { ChannelSet } from '../../shared/spec/channel-set';
import type { EngineSpec } from '../../shared/spec/types';
import { validateSpec } from '../../shared/spec/validate';
import bipropJson from '../../shared/spec/examples/biprop-100lbf.hotfire.json';
import solidJson from '../../shared/spec/examples/solid-motor.hotfire.json';

const fresh = (): EngineSpec => JSON.parse(JSON.stringify(bipropJson)) as EngineSpec;
const problems = (spec: EngineSpec) => validateSpec(spec).errors.join(' | ') || 'none';

export const libraryEditorSuite = suite('19 · Failure library and simulation editor', 'src/hotfire/library/scripts-panel.ts, library-edit.ts', [
  test(
    'Every script of both examples compiles, and a syntax error is named on the line Lua reports',
    'The editor lists every Lua script in the spec and checks each as it is typed. All of the examples\' scripts must be listed and compile; a broken one must be reported with its line, as Lua 5.4 itself reports it, so the person can find it.',
    async (t) => {
      for (const json of [bipropJson, solidJson]) {
        const spec = validateSpec(json).spec!;
        const scripts = scriptsOf(spec);
        const bad: string[] = [];
        for (const sc of scripts) {
          const lua = sc.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec);
          if (typeof lua === 'string' && (await luaSyntaxError(lua))) bad.push(sc.path);
        }
        t.equal(`${spec.name}: ${scripts.length} scripts listed, those that do not compile`, bad.join(', ') || 'none', 'none');
      }
      const cases: Array<[string, string]> = [
        ['if x then\n  y = 1\n', "line 3: 'end' expected (to close 'if' at line 1) near <eof>"],
        ['x = = 1', "line 1: unexpected symbol near '='"],
        ['return 1\nx = 2', "line 2: <eof> expected near 'x'"],
        ['for i = 1 do end', "line 1: ',' expected near 'do'"],
        ['local function (a) end', "line 1: <name> expected near '('"],
      ];
      for (const [src, want] of cases) t.equal(src.replace(/\n/g, '⏎'), (await luaSyntaxError(src)) ?? 'compiles', want);
      t.equal('a script that compiles', (await luaSyntaxError('return m(ch) > 2 and 1 or 0')) ?? 'compiles', 'compiles');
    },
  ),
  test(
    'The live note names the same line and error as the spec checks, for every kind of script',
    'The editor checks a script as it is typed; the spec checks, the detector and the Game Master compile it again. They must agree, or the person is sent to a line that is not the one at fault. A missing end is the case that used to differ: wrapped in a function, Lua reported it on the wrapper\'s closing line, one past the script\'s last. Each case is a broken check, test or symptom; the spec checks\' message, after its place, must equal the note.',
    async (t) => {
      const solid = validateSpec(solidJson).spec!;
      const set = new ChannelSet(solid);
      const cases: Array<[string, string]> = [
        ["if command == 'on' then\n  return 2", 'missing end'],
        ['return select(\'#\', ...)', 'only a function refuses ...'],
        ['local x = = 1\nreturn 0', 'a bad expression'],
        ['return 0\nreturn 1', 'return not last'],
      ];
      for (const [src, what] of cases) {
        const note = (await luaSyntaxError(src, true)) ?? 'compiles';
        const lib = JSON.parse(JSON.stringify(solid.failures)) as NonNullable<EngineSpec['failures']>;
        lib.rules[2].check = src;
        const spec = (await checkFailures(set, lib)).find((e) => e.startsWith('failures.rules[2] (hang-fire) check:')) ?? '';
        t.equal(`check, ${what}: ${src.replace(/\n/g, '⏎')}`, spec.replace(/^failures\.rules\[2\] \(hang-fire\) check:(\d+):\s*/, 'line $1: ') || 'compiles', note);
        const sim = JSON.parse(JSON.stringify(solid)) as EngineSpec;
        sim.failures!.modes[6].symptoms!.physics = src;
        const gm = (await checkSimulation(sim)).find((e) => e.includes('symptoms.physics:')) ?? '';
        t.equal(`symptom, ${what}`, gm.replace(/^.*symptoms\.physics:(\d+):\s*/, 'line $1: ') || 'compiles', note);
      }
    },
  ),
  test(
    'Renaming a failure mode renames it in every rule, quick anomaly and schematic part that names it',
    'A failure mode is named from three other places. If renaming it on the page left one of them behind, the spec would fail its checks, or worse, a part would stop linking to its failure.',
    async (t) => {
      const spec = fresh();
      const m = spec.failures!.modes.find((x) => x.id === 'clog')!;
      const before = lib.modeUses(spec, 'clog');
      t.note(`clog is named by rules ${before.rules.join(', ')}, the quick anomaly ${before.presets.join(', ')} and parts ${before.parts.join(', ')}.`);
      m.id = 'filter-clog';
      const n = lib.renameMode(spec, 'clog', 'filter-clog');
      const after = lib.modeUses(spec, 'filter-clog');
      t.equal('places renamed', n, (spec.failures!.rules.flatMap((r) => r.candidates).filter((c) => c.mode === 'filter-clog').length) + before.presets.length + before.parts.length);
      t.equal('rules, presets and parts that name the new id', `${after.rules.join(', ')}; ${after.presets.join(', ')}; ${after.parts.join(', ')}`, `${before.rules.join(', ')}; ${before.presets.join(', ')}; ${before.parts.join(', ')}`);
      t.equal('the old id is named nowhere', String(JSON.stringify(spec).includes('"clog"')), 'false');
      t.equal('the spec passes every check', problems(spec), 'none');
    },
  ),
  test(
    'Deleting a failure mode removes every mention of it, and says what went',
    'Deleting a cause must not leave a rule pointing at nothing. Its candidates, the quick anomalies that inject it and the parts that link to it go with it, and the page lists each one.',
    async (t) => {
      const spec = fresh();
      const i = spec.failures!.modes.findIndex((x) => x.id === 'clog');
      const removed = lib.deleteMode(spec, i);
      t.note(`Removed with it: ${removed.join('; ')}.`);
      t.equal('what went with it', removed.length, 2 + 1 + 3);
      t.equal('the id is named nowhere', String(JSON.stringify(spec).includes('"clog"')), 'false');
      t.equal('the spec passes every check', problems(spec), 'none');
    },
  ),
  test(
    'Rules added, given a cause, duplicated, moved and deleted on the page keep the spec valid, or name what is missing',
    'A new rule starts as one that never fires (return 0) on one sensor. Each further step must leave either a valid spec or exactly the one problem the person has to fix, and an each rule duplicated must get ids of its own.',
    async (t) => {
      const spec = fresh();
      const n0 = spec.failures!.rules.length;
      const i = lib.addRule(spec);
      t.equal('a new rule: problems', problems(spec), 'none');
      t.equal('… its id, channel and check', `${spec.failures!.rules[i].id} on ${spec.failures!.rules[i].channels.join(', ')}: ${spec.failures!.rules[i].check}`, 'new-rule on PC: return 0');
      lib.addCandidate(spec, spec.failures!.rules[i]);
      t.equal('a candidate with no because yet', problems(spec), `failures.rules[${i}] (new-rule).candidates[0]: needs a because: how this failure would cause the anomaly`);
      spec.failures!.rules[i].candidates[0].because = 'it reads wrong';
      t.equal('… once it says why', problems(spec), 'none');
      const pinned = spec.failures!.rules.findIndex((r) => r.id === 'pinned:{ch}');
      const copy = lib.duplicateRule(spec, pinned);
      t.equal('a duplicated each rule: its id and place', `${spec.failures!.rules[copy].id} at ${copy}`, `pinned:copy:{ch} at ${pinned + 1}`);
      t.equal('… problems', problems(spec), 'none');
      const errs = await checkFailures(new ChannelSet(validateSpec(spec).spec!), validateSpec(spec).spec!.failures!);
      t.equal('… and its Lua compiles with the rest', errs.join(' | ') || 'none', 'none');
      const moved = lib.moveRule(spec, copy, -1);
      t.equal('moved up one', `${spec.failures!.rules[moved].id} at ${moved}, ${spec.failures!.rules[moved + 1].id} after it`, `pinned:copy:{ch} at ${pinned}, pinned:{ch} after it`);
      lib.deleteRule(spec, moved);
      lib.deleteRule(spec, spec.failures!.rules.length - 1);
      t.equal('both deleted: the rules are as they were', spec.failures!.rules.map((r) => r.id).join(','), fresh().failures!.rules.map((r) => r.id).join(','));
      t.equal('… count', spec.failures!.rules.length, n0);
    },
  ),
  test(
    'A failure mode added on the page asks for exactly what it lacks, and each kind of knob starts valid',
    'The page fills in what it can and leaves the words to the person: a new mode needs its summary, and once the Game Master can inject it, its clues. A knob switched between number, choice and sensor gets the fields that type needs, already valid.',
    async (t) => {
      const spec = fresh();
      const i = lib.addMode(spec);
      const m = spec.failures!.modes[i];
      t.equal('a new mode: problems', problems(spec), `failures.modes[${i}] (new-failure): needs a summary: what it is and how it shows`);
      m.summary = 'Something new.';
      lib.addSymptoms(m);
      t.equal('… with symptoms', problems(spec), `failures.modes[${i}] (new-failure).symptoms: needs clues: what an operator should be able to spot`);
      m.symptoms!.clues = 'Watch PC.';
      t.equal('… with clues', problems(spec), 'none');
      lib.addParam(spec, m);
      lib.addParam(spec, m);
      t.equal('two knobs added: their keys', m.symptoms!.params!.map((p) => p.key).join(', '), 'amount, amount_2');
      for (const type of ['number', 'choice', 'channel'] as const) {
        m.symptoms!.params![1] = lib.paramOfType(m.symptoms!.params![1], type, spec);
        t.equal(`the second knob as a ${type}: problems`, problems(spec), 'none');
      }
      t.equal('choice options as text and back', lib.optionsText(lib.parseOptions('ox: Oxidiser, fu: Fuel, both')), 'ox: Oxidiser, fu: Fuel, both');
      const removed = lib.removeSymptoms(spec, spec.failures!.modes.find((x) => x.id === 'hard-start')!);
      t.equal('no longer simulating hard-start also removes its quick anomaly', removed.join('; '), 'the quick anomaly Hard start');
      t.equal('… problems', problems(spec), 'none');
    },
  ),
  test(
    'Phases added, moved and deleted on the page keep the test sequence valid, and a phase named in Lua is found',
    'A spec with no simulation gets a minimal one the Game Master can run. A new phase starts as one second of no firing with an id of its own. Renaming a phase does not reach into Lua, so the page names every script that still quotes the old id.',
    async (t) => {
      const bare = fresh();
      delete bare.simulation;
      delete bare.failures;
      lib.startSimulation(bare);
      t.equal('a simulation started from nothing: problems', problems(bare), 'none');
      t.equal('… and the Game Master runs it', (await checkSimulation(validateSpec(bare).spec!)).join(' | ') || 'none', 'none');
      const spec = fresh();
      const ids = () => spec.simulation!.phases.map((p) => p.id).join(',');
      const i = lib.addPhase(spec);
      const p = spec.simulation!.phases[i];
      t.equal('a new phase', `${p.id} "${p.name}" ${p.seconds} s, command ${p.command}`, 'phase "PHASE" 1 s, command 0');
      t.equal('… problems', problems(spec), 'none');
      t.equal('a second one gets its own id', spec.simulation!.phases[lib.addPhase(spec)].id, 'phase_2');
      const j = lib.movePhase(spec, i, -1);
      t.equal('moved up one', ids(), 'prefire,burn,coast,pulse,phase,purge,phase_2');
      t.equal('moved past the top stays at the top', lib.movePhase(spec, j, -99) + ' ' + ids(), '0 phase,prefire,burn,coast,pulse,purge,phase_2');
      spec.simulation!.phases.splice(0, 1);
      spec.simulation!.phases.pop();
      t.equal('both deleted: the phases are as they were', ids(), fresh().simulation!.phases.map((x) => x.id).join(','));
      t.equal('the biprop names no phase id in its Lua', spec.simulation!.phases.map((x) => lib.phaseMentions(spec, x.id).length).join(','), '0,0,0,0,0');
      spec.simulation!.model = spec.simulation!.model.replace('function step()', "function step()\n  if phase == 'burn' then end");
      t.equal('… one that does is found', lib.phaseMentions(spec, 'burn').join('; '), 'the model');
      t.equal('… and only by its whole id', lib.phaseMentions(spec, 'bur').join('; ') || 'none', 'none');
      t.equal('the edited spec still runs', (await checkSimulation(validateSpec(spec).spec!)).join(' | ') || 'none', 'none');
    },
  ),
  test(
    'Quick anomalies added, pointed at another mode, moved and deleted on the page keep the spec valid',
    'A new quick anomaly injects the first simulated failure mode that has none yet. Pointing one at another mode drops the knob values that mode does not have, so the spec never names a knob that does not exist.',
    async (t) => {
      const spec = fresh();
      const ids = () => (spec.simulation!.presets ?? []).map((p) => `${p.id}:${p.mode}`).join(',');
      const i = lib.addPreset(spec);
      t.equal('a new quick anomaly', ids(), 'hard-start:hard-start,fuel-starvation:clog,sensor-open:sensor-open');
      t.equal('… its button', spec.simulation!.presets![i].label, spec.failures!.modes.find((m) => m.id === 'sensor-open')!.name);
      t.equal('… problems', problems(spec), 'none');
      const fs = spec.simulation!.presets!.findIndex((p) => p.id === 'fuel-starvation');
      const keep = Object.keys(spec.simulation!.presets![fs].params!).filter((k) => spec.failures!.modes.find((m) => m.id === 'leak')!.symptoms!.params!.some((q) => q.key === k));
      lib.setPresetMode(spec, fs, 'leak');
      t.equal('clog → leak keeps only the knobs a leak has', Object.keys(spec.simulation!.presets![fs].params ?? {}).join(',') || 'none', keep.join(',') || 'none');
      t.equal('… problems', problems(spec), 'none');
      lib.setPresetMode(spec, fs, 'hard-start');
      t.equal('… → hard-start: no knob of the clog is left', JSON.stringify(spec.simulation!.presets![fs].params ?? {}), '{}');
      t.equal('… problems', problems(spec), 'none');
      t.equal('moved to the top', lib.movePreset(spec, i, -5) + ' ' + ids(), '0 sensor-open:sensor-open,hard-start:hard-start,fuel-starvation:hard-start');
      t.equal('… and the Game Master runs it', (await checkSimulation(validateSpec(spec).spec!)).join(' | ') || 'none', 'none');
      for (let k = spec.simulation!.presets!.length - 1; k >= 0; k--) lib.deletePreset(spec, k);
      t.equal('all deleted: the spec has no presets list', String('presets' in spec.simulation!), 'false');
      t.equal('… problems', problems(spec), 'none');
      delete spec.failures;
      t.equal('with nothing to inject, none is added', lib.addPreset(spec), -1);
    },
  ),
  test(
    'The firing log wording edited on the page falls back field by field to the defaults the form shows',
    'The form shows each default greyed: the firing command\'s tag with on, off and pulsing, and the first three headline channels. Each field set replaces only its own words, and a channel the spec does not have is refused.',
    async (t) => {
      const solid = JSON.parse(JSON.stringify(solidJson)) as EngineSpec;
      const w = episodeWords(solid);
      t.equal('the solid motor, no wording of its own', `${w.on} | ${w.off} | ${w.pulsing} | ${w.steady.join(', ')}`, `IGN-CMD on | IGN-CMD off | IGN-CMD pulsing | ${solid.headline.slice(0, 3).join(', ')}`);
      const b = episodeWords(fresh());
      t.equal('the biprop, in its own words', `${b.on} | ${b.off} | ${b.pulsing} | ${b.steady.join(', ')}`, 'Main valve opened | Main valve closed | Main valve pulsing | PC, LC_F, OF');
      solid.failures!.episodes = { off: 'Igniter safed' };
      const w2 = episodeWords(solid);
      t.equal('only the off wording set', `${w2.on} | ${w2.off} | ${w2.pulsing}`, 'IGN-CMD on | Igniter safed | IGN-CMD pulsing');
      t.equal('… problems', problems(solid), 'none');
      solid.failures!.episodes = { steady: ['PC', 'NOPE'] };
      t.equal('a steady channel the spec does not have', problems(solid), 'failures.episodes.steady: no channel "NOPE"');
      solid.failures!.steadyAfter = -1;
      t.isTrue('a negative firing time is refused', problems(solid).includes('failures.steadyAfter: must be a number of seconds ≥ 0'), problems(solid));
    },
  ),
]);
