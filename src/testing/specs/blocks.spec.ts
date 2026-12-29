/**
 * Suite 19: the block editor's Lua ↔ blocks round trip.
 *
 * The spec stores Lua and the block editor is a view of it, so the one thing that must never
 * happen is a script meaning something else after it has been through blocks. Real Lua 5.4
 * (wasmoon) is the referee: the same code before and after must give the same results, and a
 * syntax error must be found on the line Lua itself reports.
 */
import { suite, test } from '../harness';
import { newLuaEngine } from '../../shared/lua-engine';
import { LuaSyntaxError, parseLua, type Expr, type Stat } from '../../hotfire/blocks/lua-parse';
import { BlockBuilder, type BlockJson, type WorkspaceJson } from '../../hotfire/blocks/to-blocks';
import { workspaceToLua } from '../../hotfire/blocks/to-lua';
import { scriptsOf } from '../../hotfire/blocks/scripts-panel';
import * as lib from '../../hotfire/blocks/library-edit';
import { checkFailures } from '../../hotfire/detect/lua-host';
import { checkSimulation } from '../../gamemaster/sim/spec-sim';
import { episodeWords } from '../../shared/spec/failures';
import { ChannelSet } from '../../shared/spec/channel-set';
import type { EngineSpec } from '../../shared/spec/types';
import { validateSpec } from '../../shared/spec/validate';
import bipropJson from '../../shared/spec/examples/biprop-100lbf.hotfire.json';
import solidJson from '../../shared/spec/examples/solid-motor.hotfire.json';

const SPECS = [validateSpec(bipropJson).spec!, validateSpec(solidJson).spec!];

function roundTrip(lua: string, channels: ReadonlySet<string> = new Set()): { blocks: WorkspaceJson; out: string } {
  const blocks = new BlockBuilder(channels).workspace(parseLua(lua));
  return { blocks, out: workspaceToLua(blocks) };
}

/** The syntax tree without comments, with `..` chains flattened (`a .. (b .. c)` and `(a .. b) .. c` are one string). */
function meaning(x: unknown): unknown {
  if (Array.isArray(x)) return x.filter((y) => !(y && (y as Stat).k === 'comment')).map(meaning);
  if (x && typeof x === 'object') {
    const e = x as Expr;
    if (e.k === 'bin' && e.op === '..') {
      const items: unknown[] = [];
      const walk = (y: Expr): void => {
        if (y.k === 'bin' && y.op === '..') {
          walk(y.a);
          walk(y.b);
        } else items.push(meaning(y));
      };
      walk(e);
      return { k: 'join', items };
    }
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, meaning(v)]));
  }
  return x;
}

/** Comments in order, with whether each ends a statement's line. */
function comments(stats: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') {
      const s = x as { k?: string; text?: string; trailing?: boolean };
      if (s.k === 'comment') out.push(`${s.trailing ? 'end of line' : 'own line'}: ${s.text}`);
      Object.values(x).forEach(walk);
    }
  };
  walk(stats);
  return out;
}

function countBlocks(b: BlockJson | undefined): number {
  if (!b) return 0;
  return 1 + Object.values(b.inputs ?? {}).reduce((n, i) => n + countBlocks(i.block), 0) + countBlocks(b.next?.block);
}

/** Run a chunk in a fresh Lua; its returned values as text, or the error. */
async function run(lua: string): Promise<string> {
  const L = await newLuaEngine();
  try {
    L.global.set('__src', lua);
    return String(
      await L.doString(`local f, err = load(__src)
if not f then return 'compile error: ' .. err end
local t = table.pack(pcall(f))
local o = {}
for i = 2, t.n do o[#o + 1] = math.type(t[i]) and (math.type(t[i]) .. ' ' .. tostring(t[i])) or tostring(t[i]) end
return (t[1] and '' or 'error: ') .. table.concat(o, ', ')`),
    );
  } finally {
    L.global.close();
  }
}

/** Lua's own compile error for a chunk, or null. */
async function luaCompileError(lua: string): Promise<string | null> {
  const L = await newLuaEngine();
  try {
    L.global.set('__src', lua);
    const r = await L.doString(`local f, err = load(__src, '=script') return err`);
    return r == null ? null : String(r);
  } finally {
    L.global.close();
  }
}

const fresh = (): EngineSpec => JSON.parse(JSON.stringify(bipropJson)) as EngineSpec;
const problems = (spec: EngineSpec) => validateSpec(spec).errors.join(' | ') || 'none';

export const blocksSuite = suite('19 · Failure library editor: rules, modes and Lua as blocks', 'src/hotfire/blocks/lua-parse.ts, to-blocks.ts, to-lua.ts, library-edit.ts', [
  test(
    'Every Lua script of both example specs, shown as blocks and written back, means exactly what it did',
    'The block editor rewrites a script from its blocks whenever they change. If the trip through blocks lost a parenthesis or a comment, editing one number could silently change what a failure rule decides. Every script the examples hold must come back with the same syntax tree, the same comments, and compile in real Lua.',
    async (t) => {
      let n = 0;
      let blocks = 0;
      const changed: string[] = [];
      const lost: string[] = [];
      const broken: string[] = [];
      for (const spec of SPECS) {
        const channels = new Set([...spec.sensors, ...spec.derived].map((c) => c.id));
        for (const s of scriptsOf(spec)) {
          const src = s.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec) as string | undefined;
          if (!src) continue;
          n++;
          const before = parseLua(src);
          const { blocks: ws, out } = roundTrip(src, channels);
          blocks += ws.blocks.blocks.reduce((m, b) => m + countBlocks(b), 0);
          const after = parseLua(out);
          if (JSON.stringify(meaning(before)) !== JSON.stringify(meaning(after))) changed.push(`${spec.id} ${s.path}`);
          if (JSON.stringify(comments(before)) !== JSON.stringify(comments(after))) lost.push(`${spec.id} ${s.path}`);
          const err = await luaCompileError(out);
          if (err) broken.push(`${spec.id} ${s.path}: ${err}`);
        }
      }
      t.note(`${n} scripts (the failure libraries' shared code, every check and test, every symptom script and both simulation models), ${blocks.toLocaleString('en-US')} blocks in all.`);
      t.equal('scripts whose syntax tree changed', changed.join('; ') || 'none', 'none');
      t.equal('scripts that lost, moved or detached a comment', lost.join('; ') || 'none', 'none');
      t.equal('written-back scripts that real Lua will not compile', broken.join('; ') || 'none', 'none');
      t.isTrue('every script of both examples was checked (at least 170)', n >= 170, String(n));
    },
  ),
  test(
    'Precedence and Lua’s corner cases give the same values after the trip, in real Lua',
    'Blocks have no parentheses; the writer adds them only where Lua’s precedence needs them. Each expression is run in Lua 5.4 as written and after the trip through blocks, and must give the same values (types included).',
    async (t) => {
      const cases = [
        '-2 ^ 2',
        '2 ^ -1',
        '2 ^ 3 ^ 2',
        '(2 ^ 3) ^ 2',
        '1 - (2 - 3)',
        '1 - 2 - 3',
        '8 / (4 / 2)',
        '7 // 2 * 2',
        '- -3',
        '-(-3) .. "x"',
        'not (1 == 2)',
        'not nil == true',
        '1 .. 2 .. 3',
        "('a' .. 'b') .. ('c' .. 'd')",
        '#"abc" + 1',
        '2 * (3 + 4) % 5',
        '(1 < 2) == true',
        'true and false or 7',
        '1 | 2 ~ 3 & 4',
        '1 << 2 + 1',
        '~5 ~ 1',
        '5 % -3, -5 % 3',
        '(select(2, 10, 20, 30))',
        'select(2, 10, 20, 30)',
        '({ 1, 2, 3 })[2]',
        '("x"):rep(3)',
        'math.max(3, 9, 4)',
        '0x10 + 1e1 + .5',
        '"tab\\there" .. \'q"uote\' .. "it\'s" .. "\\\\"',
        '[[long\nstring]]',
        '"\\u{48}\\65\\x6c\\z   lo"',
        '(function(a, ...) return a + select("#", ...) end)(1, 2, 3)',
        "({ a = 1, [2 + 1] = 'x', 'p', ['end'] = 4 })['end']",
        'type(nil), type(...)',
      ];
      for (const e of cases) {
        const src = `return ${e}`;
        const { out } = roundTrip(src);
        const [a, b] = [await run(src), await run(out)];
        t.equal(`${e.replace(/\n/g, '\\n')}  →  ${out.slice(7).replace(/\n/g, '\\n')}`, b, a);
      }
    },
  ),
  test(
    'Statements, loops, functions and scopes run the same after the trip',
    'Scripts are more than expressions: loops with steps and breaks, gotos, closures, methods, multiple assignment and locals in their own scopes. Each script is run in Lua 5.4 as written and after the trip.',
    async (t) => {
      const scripts: Array<[string, string]> = [
        ['numeric for with a step, and break', 'local s = 0\nfor i = 10, 1, -3 do s = s + i if s > 15 then break end end\nreturn s'],
        ['generic for over ipairs and pairs', "local s, k = 0, ''\nfor i, v in ipairs({ 4, 5, 6 }) do s = s + i * v end\nfor key in pairs({ only = 1 }) do k = key end\nreturn s, k"],
        ['while and repeat', 'local i, j = 0, 0\nwhile i < 5 do i = i + 2 end\nrepeat j = j + 1 local done = j >= 3 until done\nreturn i, j'],
        ['goto and a label', 'local n = 0\n::again::\nn = n + 1\nif n < 4 then goto again end\nreturn n'],
        ['closures keep their own upvalues', 'local function counter()\n  local c = 0\n  return function() c = c + 1 return c end\nend\nlocal a, b = counter(), counter()\na() a()\nreturn a(), b()'],
        ['a method defined with a colon', 'local obj = { v = 2 }\nfunction obj:twice(x) return self.v * x end\nfunction obj.helper() return 1 end\nreturn obj:twice(21), obj.helper()'],
        ['swap by multiple assignment, and a const local', 'local a, b = 1, 2\na, b = b, a\nlocal k <const> = 10\nreturn a, b, k'],
        ['varargs', 'local function f(...) local t = { ... } return #t, select(2, ...) end\nreturn f(7, 8, 9)'],
        ['a do block scopes its locals', 'local x = 1\ndo local x = 2 end\nreturn x'],
        ['a statement starting with a parenthesis', 'local t = {}\nlocal f = function() t.n = 1 end\n;(f)()\nreturn t.n'],
        ['comments everywhere', '-- top\nlocal x = 1 -- trailing\n--[[ long\ncomment ]] local y = 2\nif x then -- after then\n  y = y + x -- inside\nend\nreturn y -- the end'],
        ['an early return in a nested block', 'local function f(x)\n  if x > 0 then return "pos" elseif x < 0 then return "neg" else return "zero" end\nend\nreturn f(1), f(-1), f(0)'],
      ];
      for (const [label, src] of scripts) {
        const { out } = roundTrip(src);
        t.equal(label, await run(out), await run(src));
      }
    },
  ),
  test(
    'The writer: an empty socket, a return with blocks after it, keys that are not names, and awkward strings',
    'While someone edits, blocks can be half-built. The written Lua must still say exactly what the blocks show: an empty socket is nil, a return that is not last becomes do return … end (the only place Lua allows it), a table key that is a Lua keyword is quoted, and a string is escaped so it reads back the same.',
    async (t) => {
      const name = (n: string): BlockJson => ({ type: 'lua_name', fields: { NAME: n } });
      const ws = (blocks: BlockJson[]): WorkspaceJson => ({ blocks: { languageVersion: 0, blocks } });
      t.equal('set x to an empty socket', workspaceToLua(ws([{ type: 'lua_assign', extraState: { t: 1, n: 1 }, inputs: { T0: { block: name('x') } } }])), 'x = nil');
      const ret: BlockJson = { type: 'lua_return', extraState: { n: 1 }, inputs: { V0: { block: { type: 'lua_num', fields: { NUM: '1' } } } }, next: { block: { type: 'lua_call_s', fields: { NAME: 'print' }, extraState: { n: 0 } } } };
      const early = workspaceToLua(ws([ret]));
      t.equal('a return with a block after it', early, 'do return 1 end\nprint()');
      t.equal('… compiles in Lua', (await luaCompileError(early)) ?? 'compiles', 'compiles');
      const table: BlockJson = { type: 'lua_table', extraState: { items: ['end', 'ok', '', 'two words'] }, inputs: Object.fromEntries([0, 1, 2, 3].map((i) => [`V${i}`, { block: { type: 'lua_num', fields: { NUM: String(i) } } }])) };
      t.equal('table keys: a keyword, a name, a list item, two words', workspaceToLua(ws([{ type: 'lua_return', extraState: { n: 1 }, inputs: { V0: { block: table } } }])), "return { ['end'] = 0, ok = 1, 2, ['two words'] = 3 }");
      const tricky = "it's \"quoted\"\n\ttab \\ back \u0001 ✓";
      const str = workspaceToLua(ws([{ type: 'lua_return', extraState: { n: 1 }, inputs: { V0: { block: { type: 'lua_str', fields: { TEXT: tricky } } } } }]));
      t.equal('a string with quotes, a newline, a tab, a backslash, a control character and ✓ reads back the same', await run(str), tricky);
      const neg: BlockJson = { type: 'lua_unop', fields: { OP: '-' }, inputs: { A: { block: { type: 'lua_unop', fields: { OP: '-' }, inputs: { A: { block: name('x') } } } } } };
      t.equal('minus of minus x is not a comment', workspaceToLua(ws([{ type: 'lua_return', extraState: { n: 1 }, inputs: { V0: { block: neg } } }])), 'return - -x');
      t.equal('a comment block with two lines', workspaceToLua(ws([{ type: 'lua_comment', fields: { TEXT: 'one\ntwo ]] ' } }])), '--[=[\none\ntwo ]] ]=]');
    },
  ),
  test(
    'A syntax error is found on the line Lua reports, so the editor can point at it',
    'A script with a syntax error cannot be shown as blocks; the editor keeps it in the Lua view and says where the error is. The parser must reject exactly these scripts, on the same line real Lua names.',
    async (t) => {
      const bad = [
        'if x then\n  y = 1\n',
        'x = = 1',
        "local s = 'unfinished\nreturn s",
        'return 1\nx = 2',
        'for i = 1 do end',
        'f(\n1,\n2',
        'local function (a) end',
        'x = 3..4',
        "x = '\\q'",
      ];
      for (const src of bad) {
        let ours = 'accepted';
        try {
          parseLua(src);
        } catch (e) {
          ours = e instanceof LuaSyntaxError ? `line ${e.line}` : String(e);
        }
        const lua = await luaCompileError(src);
        const line = lua ? /^script:(\d+):/.exec(lua)?.[1] : null;
        t.equal(`${src.replace(/\n/g, '⏎')}  (Lua: ${lua ?? 'compiles'})`, ours, line ? `line ${line}` : 'accepted');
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
