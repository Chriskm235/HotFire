/**
 * Suite 19: the failure library and simulation editor on the Edit tab.
 *
 * The page edits the spec in place: every add, move, rename and delete must leave a spec that passes
 * its checks, or exactly the one problem a person has to fix. Scripts are Lua; the editor checks them
 * with real Lua 5.4 (wasmoon) as they are typed, warns with luacheck, and completes the API and the
 * spec's names.
 */
import { suite, test } from '../harness';
import { luaSyntaxError, scriptsOf } from '../../hotfire/library/scripts-panel';
import * as lib from '../../hotfire/library/library-edit';
import { complete, contextOf, describe, syntaxDiagnostic, unknownChannels, type LuaContext } from '../../hotfire/library/lua-api';
import { definedGlobals, lintScript, luaOutline, luaSymbols } from '../../hotfire/library/luacheck';
import { declarationOf, fuzzyMatch, globalUses, nameProblem, occurrencesOf, referencesIn, replaceRanges, symbolAt } from '../../hotfire/library/lua-refs';
import { checkFailures } from '../../hotfire/detect/lua-host';
import { checkSimulation } from '../../gamemaster/sim/spec-sim';
import { episodeWords } from '../../shared/spec/failures';
import { ChannelSet } from '../../shared/spec/channel-set';
import type { EngineSpec } from '../../shared/spec/types';
import { validateSpec } from '../../shared/spec/validate';
import { BIPROP_JSON as bipropJson } from '../../shared/spec/examples';
import { SOLID_JSON as solidJson } from '../../shared/spec/examples';
import { CRYO_JSON as cryoJson } from '../../shared/spec/examples';

const fresh = (): EngineSpec => JSON.parse(JSON.stringify(bipropJson)) as EngineSpec;
const problems = (spec: EngineSpec) => validateSpec(spec).errors.join(' | ') || 'none';

export const libraryEditorSuite = suite('19 · Failure library and simulation editor', 'src/hotfire/library/scripts-panel.ts, library-edit.ts', [
  test(
    'Every script of the three examples compiles, and a syntax error is named on the line Lua reports',
    'The editor lists every Lua script in the spec and checks each as it is typed. All of the examples\' scripts must be listed and compile; a broken one must be reported with its line, as Lua 5.4 itself reports it, so the person can find it.',
    async (t) => {
      for (const json of [bipropJson, solidJson, cryoJson]) {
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
    "The editor marks an error where Lua names it, and warns of names nothing defines, stray globals, unused locals and unknown channels",
    "A wavy line in the editor must sit on the fault. Lua reports a line and the token it stopped at but no column, so the token is marked only where the line has it once. luacheck then reads a script that compiles, knowing the API, the spec's constants and what the shared library or the model defines, so a typo'd name or a channel the spec lacks is caught before the script runs. Every script of the three examples must give no warning at all: a warning has to mean something.",
    async (t) => {
      const mark = (err: string, text: string) => {
        const d = syntaxDiagnostic(err, text);
        return `${d.message} @ "${text.slice(d.from, d.to)}"`;
      };
      t.equal('missing end: the last character', mark("line 3: 'end' expected (to close 'if' at line 1) near <eof>", 'if x then\n  y = 1\n'), "'end' expected (to close 'if' at line 1) near <eof> @ \"1\"");
      t.equal('a token the line has once', mark("line 2: <eof> expected near 'x'", 'return 1\nx = 2'), "<eof> expected near 'x' @ \"x\"");
      t.equal('a token the line has twice: the whole line', mark("line 1: unexpected symbol near '='", 'x = = 1'), "unexpected symbol near '=' @ \"x = = 1\"");
      let quiet = 0;
      for (const json of [bipropJson, solidJson, cryoJson]) {
        const spec = validateSpec(json).spec!;
        const libG = await definedGlobals(spec.failures?.library ?? '', 'library');
        const modelG = await definedGlobals(spec.simulation?.model ?? '', 'model');
        const found: string[] = [];
        for (const sc of scriptsOf(spec)) {
          const lua = sc.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec);
          if (typeof lua !== 'string' || !lua.trim()) continue;
          const ctx = contextOf(spec, sc.path, sc.kind === 'detector' ? libG : modelG);
          for (const d of [...(await lintScript(lua, ctx)), ...unknownChannels(lua, ctx)]) found.push(`${sc.path}: ${d.message}`);
          quiet++;
        }
        t.equal(`${spec.name}: warnings`, found.join('; ') || 'none', 'none');
      }
      t.note(`${quiet} scripts read, none with a warning.`);
      const spec = validateSpec(bipropJson).spec!;
      const ctx = contextOf(spec, 'failures.rules.8.check', await definedGlobals(spec.failures!.library!, 'library'));
      const warn = async (src: string) => [...(await lintScript(src, ctx)), ...unknownChannels(src, ctx)].map((d) => `${d.message} @ "${src.slice(d.from, d.to)}"`).join('; ') || 'none';
      t.equal('a typo in an API name', await warn("return mm('PC') > 1 and 1 or 0"), "accessing undefined variable 'mm' @ \"mm\"");
      t.equal('a global set by mistake, on line 1 (the hidden function header does not shift it)', await warn('peakSeen = m(ch)\nreturn 0'), "setting non-standard global variable 'peakSeen' @ \"peakSeen\"");
      t.equal('a local never used', await warn('local spare = sd(ch)\nreturn 0'), "unused variable 'spare' @ \"spare\"");
      t.equal('a channel the spec does not have', await warn("return m('PCC') > 1 and 1 or 0"), 'no channel "PCC" in this spec @ "PCC"');
      t.equal('… but not a word in a string or a comment', await warn("-- m('nope')\nreturn 0, 'expected (' .. f1(m('PC')) .. ')'"), 'none');
      t.equal("the library's helpers, the API, constants and ch: none", await warn('if not firing then return nil end\nlocal r = pcRatio()\nreturn r and r < BANDS.noCombustion and 2 or 0, tag(ch), unit(ch)'), 'none');
      t.equal('a check redefining an argument it cannot see: none', await warn('local now = t\nreturn now > 1 and 1 or 0'), 'none');
    },
  ),
  test(
    "Completions offer what the script can use: its arguments, the API of its side, the spec's channels, constants and knobs",
    "A detector script and a Game Master script see different APIs; inside a string the useful word is a channel id; after p. it is one of the failure's knobs. Offering the other side's names, or derived channels to out(), would invite a script that fails when it runs.",
    async (t) => {
      const spec = validateSpec(bipropJson).spec!;
      const labels = (ctx: LuaContext, before: string, pick?: (l: string) => boolean) => {
        const r = complete(before, 0, ctx, [], true);
        const ls = (r?.options ?? []).map((o) => o.label);
        return (pick ? ls.filter(pick) : ls).join(', ') || 'nothing';
      };
      const check = contextOf(spec, 'failures.rules.8.check');
      const derived = spec.derived[0].id;
      t.equal("a check: the arguments and a few of the detector's names", labels(check, 'return ', (l) => ['ch', 'now', 'm', 'slope', 'likely', 'out', 'level'].includes(l)), 'ch, now, m, slope, likely');
      t.equal(`… in a string: channel ids, the derived ${derived} among them`, String(labels(check, "return m('").split(', ').includes(derived)), 'true');
      t.equal('… after cutoff.', labels(check, 'local b = cutoff.'), 'ago, onFor, before');
      t.equal('… after math.fl', labels(check, 'math.fl'), complete('math.fl', 0, check)!.options.map((o) => o.label).join(', '));
      t.equal('… in a comment: nothing', labels({ ...check }, '-- m'), 'nothing');
      t.equal('… a constant, with its value', complete('x', 0, check, [], true)!.options.find((o) => o.label === spec.constants[0].id)?.detail ?? 'missing', `${spec.constants[0].value}${spec.constants[0].unit ? ' ' + spec.constants[0].unit : ''}`);
      const mi = spec.failures!.modes.findIndex((m) => m.symptoms?.params?.length);
      const sym = contextOf(spec, `failures.modes.${mi}.symptoms.sensors`);
      t.equal('a symptom: its arguments and the Game Master\'s names', labels(sym, 'x = ', (l) => ['level', 'age', 'p', 'mem', 'out', 'pin', 'm', 'likely'].includes(l)), 'level, age, p, mem, out, pin');
      t.equal(`… after p.: ${spec.failures!.modes[mi].id}'s knobs`, labels(sym, 'local c = p.'), spec.failures!.modes[mi].symptoms!.params!.map((q) => q.key).join(', '));
      t.equal(`… in out(': sensors only, not ${derived}`, String(labels(sym, "out('").split(', ').includes(derived)), 'false');
      t.equal('the model: step() is offered', String(labels(contextOf(spec, 'simulation.model'), 'function st').split(', ').includes('step')), 'true');
      t.equal('a note on hover: slope', describe('slope', check)?.title ?? 'none', 'slope(id, overS)');
      t.equal('… cutoff.before', describe('before', check, 'cutoff')?.title ?? 'none', 'cutoff.before(id)');
    },
  ),
  test(
    "Go to definition and rename follow Lua's scoping, and a shared helper renamed everywhere leaves a spec that runs",
    "The editor's right-click menu goes to where a name is declared and renames it where it means the same thing. A text search would rename a local's namesake in another function, or a word in a string; this follows Lua's own scopes, from luacheck's parser. A name defined by the shared library is renamed in every script that uses it, so the detector still finds it.",
    async (t) => {
      const src = "local r = m('PC') -- r → σ\nfor i = 1, 3 do local r = i * 2; r = r + 1 end\nlocal function f(r) return r end\nrepeat local q = r until q\nreturn f(r), 'r'";
      const syms = (await luaSymbols(src, 'library'))!;
      const where = (word: string, nth = 0) => {
        let i = -1;
        for (let k = 0; k <= nth; k++) i = src.indexOf(word, i + 1);
        return i;
      };
      const show = (list: Array<{ from: number; to: number }>) => list.map((x) => `${src.slice(0, x.from).split('\n').length}:${src.slice(x.from, x.to)}`).join(' ');
      const outer = symbolAt(syms, where('r ='))!;
      t.equal('the outer r: its places (line:name)', show(occurrencesOf(syms, outer)), '1:r 4:r 5:r');
      const inner = symbolAt(syms, where('r = i'))!;
      t.equal("the loop's own r", show(occurrencesOf(syms, inner)), '2:r 2:r 2:r');
      const arg = symbolAt(syms, where('return r') + 7)!;
      t.equal("f's argument r, and where it is declared", `${show(occurrencesOf(syms, arg))} declared at ${show([declarationOf(syms, arg)!])}`, '3:r 3:r declared at 3:r');
      t.equal('q, declared in a repeat and read by its until', show(occurrencesOf(syms, symbolAt(syms, where('until q') + 6)!)), '4:q 4:q');
      t.equal('places counted after a non-ASCII comment (→, σ)', src.slice(symbolAt(syms, where('m('))!.from, symbolAt(syms, where('m('))!.to), 'm');
      const body = (await luaSymbols('return m(ch) > 1 and 1 or 0', 'check'))!;
      const ch = symbolAt(body, 10)!;
      t.equal("a check's ch: bound to the hidden argument", `${ch.name} ${ch.kind} hidden declaration: ${declarationOf(body, ch)?.hidden === true}`, 'ch ref hidden declaration: true');
      t.equal('a script that does not parse', String(await luaSymbols('if x then', 'library')), 'null');
      t.equal('a script with no names at all parses: an empty list, not "does not compile"', JSON.stringify(await luaSymbols('return 0', 'library')), '[]');
      t.equal('… and a check with none: only its hidden arguments', (await luaSymbols('return 0', 'check'))!.map((x) => `${x.name}${x.hidden ? ' (hidden)' : ''}`).join(', '), 'ch (hidden), now (hidden)');

      const spec = fresh();
      const ctx = contextOf(spec, 'failures.rules.8.check', await definedGlobals(spec.failures!.library!, 'library'));
      const used = new Set(['ratio', 'pcRatio']);
      const problems2: Array<[string, string]> = [
        ['2fast', 'A Lua name is letters, digits and _, not starting with a digit.'],
        ['end', 'end is a Lua keyword.'],
        ['slope', 'slope is already a name every script sees.'],
        [spec.constants[0].id, `${spec.constants[0].id} is already a name every script sees.`],
        ['BANDS', 'BANDS is already defined by the shared library.'],
        ['ratio', 'ratio is already used where this is.'],
        ['pcShare', 'fine'],
      ];
      for (const [n, want] of problems2) t.equal(`a new name: ${n}`, nameProblem(n, 'pcRatio', used, ctx) ?? 'fine', want);

      // rename the library's pcRatio in every detector script, as the menu does
      let places = 0;
      let scripts = 0;
      for (const sc of scriptsOf(spec).filter((x) => x.kind === 'detector')) {
        const text = sc.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec);
        if (typeof text !== 'string' || !text.trim()) continue;
        const uses = globalUses((await luaSymbols(text, sc.path === 'failures.library' ? 'library' : sc.path.endsWith('.test') ? 'test' : 'check'))!, 'pcRatio');
        if (!uses.length) continue;
        places += uses.length;
        scripts++;
        const keys = sc.path.split('.');
        const parent = keys.slice(0, -1).reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, spec as unknown as Record<string, unknown>);
        parent[keys[keys.length - 1]] = replaceRanges(text, uses, 'pcShare');
      }
      t.note(`pcRatio renamed to pcShare in ${places} places across ${scripts} scripts.`);
      t.equal('scripts that use pcRatio, the library among them', String(scripts > 2), 'true');
      t.equal('pcRatio named nowhere in the Lua', String(JSON.stringify(spec.failures).includes('pcRatio')), 'false');
      t.equal('the spec passes every check, the Lua compiling', problems(spec), 'none');
      const lib2 = await definedGlobals(spec.failures!.library!, 'library');
      t.equal('the library now defines pcShare, not pcRatio', `${lib2.includes('pcShare')} ${lib2.includes('pcRatio')}`, 'true false');
      const warnings: string[] = [];
      for (const sc of scriptsOf(spec).filter((x) => x.kind === 'detector')) {
        const text = sc.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec);
        if (typeof text === 'string' && text.trim()) for (const d of await lintScript(text, contextOf(spec, sc.path, lib2))) warnings.push(`${sc.path}: ${d.message}`);
      }
      t.equal('… and luacheck finds no name left undefined', warnings.join('; ') || 'none', 'none');
    },
  ),
  test(
    'Find all references lists every place a name means the same thing, script by script, with its line',
    "The menu's list is how a person sees what an edit would touch, so it must agree with the rename: the shared library's helper in every detector script that uses it, a channel id in quotes in the scripts of both sides, a failure's knob in its own two symptom scripts, and a local in its script alone. Each entry's line and text must be the script's own.",
    async (t) => {
      const spec = validateSpec(bipropJson).spec!;
      const scripts = scriptsOf(spec).map((x) => ({ path: x.path, label: x.label, kind: x.kind, text: String(x.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec) ?? '') }));
      const open = 'failures.rules.8.check';
      const helper = await referencesIn({ kind: 'global', name: 'pcRatio', all: false }, open, scripts, luaSymbols);
      t.equal('pcRatio: places and scripts (as the rename found)', `${helper.refs.length} in ${new Set(helper.refs.map((r) => r.path)).size}`, '21 in 17');
      t.equal('… the open script first, then the spec order', helper.refs[0].path, open);
      t.equal('… every entry is the name at its place', String(helper.refs.every((r) => r.text.slice(r.col, r.col + r.len) === 'pcRatio')), 'true');
      t.equal('… its first entry', `${helper.refs[0].label} line ${helper.refs[0].line}: ${helper.refs[0].text}`, 'pc-low · check line 1: local r = pcRatio()');
      const pc = await referencesIn({ kind: 'channel', id: 'PC' }, open, scripts, luaSymbols);
      const sides = new Set(pc.refs.map((r) => scripts.find((x) => x.path === r.path)!.kind));
      t.equal("'PC' in quotes: found on both sides", [...sides].sort().join(' and '), 'detector and simulation');
      t.equal('… each an exact quoted PC, never PC_ or a word in a comment', String(pc.refs.every((r) => /['"]PC['"]/.test(r.text.slice(r.col - 1, r.col + r.len + 1)))), 'true');
      const mi = spec.failures!.modes.findIndex((m) => m.symptoms?.params?.length && (m.symptoms.sensors ?? '').includes('p.'));
      const key = spec.failures!.modes[mi].symptoms!.params![0].key;
      const mine = [`failures.modes.${mi}.symptoms.physics`, `failures.modes.${mi}.symptoms.sensors`];
      const knob = await referencesIn({ kind: 'field', obj: 'p', key, paths: mine }, mine[1], scripts, luaSymbols);
      t.equal(`p.${key}: only ${spec.failures!.modes[mi].id}'s own scripts`, String(knob.refs.length > 0 && knob.refs.every((r) => mine.includes(r.path))), 'true');
      const text = scripts.find((x) => x.path === open)!.text;
      const syms = (await luaSymbols(text, 'check'))!;
      const local = await referencesIn({ kind: 'here', ranges: occurrencesOf(syms, symbolAt(syms, 6)!) }, open, scripts, luaSymbols);
      t.equal('the local r: its script alone', `${local.refs.length} in ${new Set(local.refs.map((r) => r.path)).size}: lines ${local.refs.map((r) => r.line).join(', ')}`, '6 in 1: lines 1, 2, 3, 4, 5, 6');
      const broken = scripts.map((x) => (x.path === 'failures.rules.0.check' ? { ...x, text: 'if x then' } : x));
      const skip = await referencesIn({ kind: 'global', name: 'pcRatio', all: false }, open, broken, luaSymbols);
      t.equal('a script that does not compile is named, not silently passed over', skip.skipped.join(', '), scripts.find((x) => x.path === 'failures.rules.0.check')!.label);
    },
  ),
  test(
    "The outline lists a script's functions, tables and variables where they are, and the picker's matching puts the likely one first",
    "The outline beside the editor and the Go to symbol picker are how a person finds their way in a long script such as the biprop's shared library. Each entry must name what the script defines, with its arguments and at its own line, nested under the table or function it belongs to; a script that does not compile keeps its last outline rather than showing nothing. The picker's ranking must put a name that starts with the typed letters, or has them at its word starts, ahead of one that merely contains them.",
    async (t) => {
      const src = [
        'BANDS = { low = 1, high = 2 }',
        'local SIDE = {}',
        'local function helper(a, b) return a + b end',
        'function M.go(x) end',
        'function obj:run(...)',
        '  local function inner() end',
        '  local skip = 1',
        'end',
        'BANDS = nil',
        'if x then function late() end end',
        "local s = 'ƒ → σ'; function after() end",
      ].join('\n');
      const o = (await luaOutline(src))!;
      t.equal('kinds, names, arguments, depth and line', o.map((x) => `${'>'.repeat(x.depth)}${x.kind} ${x.name}${x.detail}@${x.line}`).join('; '), 'global BANDS@1; >field BANDS.low@1; >field BANDS.high@1; local SIDE@2; local function helper(a, b)@3; method M.go(x)@4; method obj:run(...)@5; >local function inner()@6; function late()@10; local s@11; function after()@11');
      t.equal('each entry points at its name (after non-ASCII text too)', o.map((x) => src.slice(x.from, x.to)).join(' '), 'BANDS low high SIDE helper go run inner late s after');
      t.equal('a script that does not parse', String(await luaOutline('function f(')), 'null');
      t.equal('a script with no symbols', JSON.stringify(await luaOutline('return 0')), '[]');
      const lib = validateSpec(bipropJson).spec!.failures!.library!;
      const lo = (await luaOutline(lib))!;
      const fns = lo.filter((x) => x.kind.includes('function')).length;
      t.note(`The biprop's shared library: ${lo.length} entries, ${fns} of them functions.`);
      const pr = lo.find((x) => x.name === 'pcRatio')!;
      t.equal("… pcRatio, at its line", `${pr.kind} ${pr.name}${pr.detail} line ${pr.line}: ${lib.split('\n')[pr.line - 1].trim()}`, `function pcRatio() line ${pr.line}: function pcRatio()`);
      const solid = validateSpec(solidJson).spec!.simulation!.model;
      t.equal("the solid motor's model: its functions", (await luaOutline(solid))!.filter((x) => x.kind.includes('function')).map((x) => x.name).join(', '), 'restart, init, curve, cf, step');
      const rank = (q: string, labels: string[]) => labels.map((l) => [l, fuzzyMatch(q, l).score] as const).filter(([, sc]) => sc >= 0).sort((a, b) => b[1] - a[1]).map(([l]) => l).join(', ') || 'none';
      t.equal('"pcr": the start of the name first', rank('pcr', ['flowPcRatio', 'pcRatio', 'pulseOfRatio', 'pcRough']), 'pcRatio, pcRough, flowPcRatio');
      t.equal('"nl": word starts', rank('nl', ['no-light · physics', 'cell-high · test: no-light', 'channel']), 'no-light · physics, cell-high · test: no-light, channel');
      t.equal('letters out of order: no match', rank('dp', ['pcExpected']), 'none');
      t.equal('the matched letters, for bolding', fuzzyMatch('pce', 'pcExpected').hits.join(','), '0,1,2');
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
