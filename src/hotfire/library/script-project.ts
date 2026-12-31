/**
 * Every script of a spec as a project of files, for an external IDE, an audit or a git repository,
 * and back. One .lua file per script, named from ids (not list positions, so a diff shows what
 * changed rather than what moved):
 *
 *   library.lua                     failures.library
 *   rules/<rule>/check.lua          a rule's check
 *   rules/<rule>/tests/<mode>.lua   a candidate's test
 *   modes/<mode>/physics.lua        a failure's symptoms (and sensors.lua)
 *   simulation/model.lua            the Game Master's model
 *   modules/<a/b>.lua               the Lua module "a.b"
 *
 * with what an editor needs to know the API: .luarc.json and types/hotfire.lua for the Lua
 * language server (completions, hover notes, channel ids), and .luacheckrc for luacheck. A file
 * holds the script exactly as the spec does: a check or a test is the body of its function.
 */
import type { EngineSpec, LuaModuleDef } from '../../shared/spec/types';
import { BODY_ARGS, DETECTOR_API, DETECTOR_HOOKS, MODEL_HOOKS, SIM_API, type ApiEntry } from './lua-api';

export const PROJECT_FORMAT = 'hotfire-scripts/1';

export interface ProjectFile {
  path: string;
  text: string;
}

/** A script's place in the project and in the spec. */
export interface ScriptFile {
  file: string;
  /** Dotted path of the Lua in the spec */
  at: string;
  /** May be absent: an empty file clears it */
  optional: boolean;
}

/** A file name from an id: letters, digits, - _ and . kept, anything else (":", "{", "}") becomes _. */
export const safeName = (id: string) => id.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[_.]+|_+$/g, '') || '_';

/** The file every script of the spec has (or would have, for an optional one not written yet). */
export function scriptFiles(spec: EngineSpec): ScriptFile[] {
  const out: ScriptFile[] = [];
  const f = spec.failures;
  const unique = (used: Set<string>, name: string) => {
    let n = name;
    for (let k = 2; used.has(n); k++) n = `${name}-${k}`;
    used.add(n);
    return n;
  };
  if (f) {
    out.push({ file: 'library.lua', at: 'failures.library', optional: true });
    const rules = new Set<string>();
    f.rules.forEach((r, i) => {
      const dir = `rules/${unique(rules, safeName(r.id))}`;
      out.push({ file: `${dir}/check.lua`, at: `failures.rules.${i}.check`, optional: false });
      const tests = new Set<string>();
      r.candidates.forEach((c, j) => out.push({ file: `${dir}/tests/${unique(tests, safeName(c.mode))}.lua`, at: `failures.rules.${i}.candidates.${j}.test`, optional: true }));
    });
    const modes = new Set<string>();
    f.modes.forEach((m, i) => {
      if (!m.symptoms) return;
      const dir = `modes/${unique(modes, safeName(m.id))}`;
      out.push({ file: `${dir}/physics.lua`, at: `failures.modes.${i}.symptoms.physics`, optional: true });
      out.push({ file: `${dir}/sensors.lua`, at: `failures.modes.${i}.symptoms.sensors`, optional: true });
    });
  }
  if (spec.simulation) out.push({ file: 'simulation/model.lua', at: 'simulation.model', optional: false });
  (spec.lua?.modules ?? []).forEach((m, i) => out.push({ file: moduleFile(m.name), at: `lua.modules.${i}.code`, optional: false }));
  return out;
}

export const moduleFile = (name: string) => `modules/${name.replace(/\./g, '/')}.lua`;

type Obj = Record<string, unknown>;
const getAt = (root: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Obj)[k]), root);
function setAt(root: Obj, path: string, value: string | undefined): void {
  const keys = path.split('.');
  let o = root;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== 'object' || o[k] === null) o[k] = {};
    o = o[k] as Obj;
  }
  if (value === undefined) delete o[keys[keys.length - 1]];
  else o[keys[keys.length - 1]] = value;
}

/** What the scripts beside the library and the model define, for the editors' configs. */
export interface Defined {
  library: string[];
  model: string[];
}

/** Every file of the project, in path order. Nothing in it depends on when it was made, so the same spec gives the same files. */
export function projectFiles(spec: EngineSpec, defined: Defined = { library: [], model: [] }): ProjectFile[] {
  const files: ProjectFile[] = [];
  const map: Record<string, string> = {};
  for (const s of scriptFiles(spec)) {
    const text = getAt(spec, s.at);
    if (typeof text !== 'string' || (s.optional && !text.trim())) continue;
    files.push({ path: s.file, text: text.endsWith('\n') || !text ? text : `${text}\n` });
    map[s.file] = s.at;
  }
  const modules = (spec.lua?.modules ?? []).map((m) => ({ name: m.name, file: moduleFile(m.name), side: m.side ?? 'both', ...(m.source ? { source: m.source } : {}) }));
  const manifest = { format: PROJECT_FORMAT, engine: { id: spec.id, name: spec.name }, files: map, modules };
  files.push({ path: 'hotfire.json', text: `${JSON.stringify(manifest, null, 2)}\n` });
  files.push({ path: 'README.md', text: readme(spec) });
  files.push({ path: '.luarc.json', text: luarc(spec) });
  files.push({ path: '.luacheckrc', text: luacheckrc(spec, defined) });
  files.push({ path: 'types/hotfire.lua', text: stubs(spec) });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export interface ImportReport {
  /** Scripts whose text changed, by file */
  changed: string[];
  /** Optional scripts emptied by an empty file */
  cleared: string[];
  /** Modules added from new files under modules/ */
  added: string[];
  unchanged: number;
  /** .lua files that are no script of this spec (a rule or mode it does not have) */
  unmatched: string[];
  /** The project was exported from another engine */
  otherEngine?: string;
}

/**
 * Put a project's scripts into the spec. A file replaces its script's text; an empty one clears an
 * optional script; a new file under modules/ becomes a module (with the side and source the
 * manifest gives it). A script with no file is left as it is. Files that are not scripts
 * (the README, the editors' configs) are not read.
 */
export function applyProject(spec: EngineSpec, files: ProjectFile[]): ImportReport {
  // a zip of the folder (rather than of its contents) puts every path under one folder: drop it
  let list = files.map((f) => ({ path: f.path.replace(/\\/g, '/').replace(/^\.\//, ''), text: f.text.replace(/\r\n/g, '\n') }));
  const root = list.find((f) => f.path.endsWith('hotfire.json'))?.path.slice(0, -'hotfire.json'.length) ?? '';
  if (root) list = list.filter((f) => f.path.startsWith(root)).map((f) => ({ ...f, path: f.path.slice(root.length) }));
  const report: ImportReport = { changed: [], cleared: [], added: [], unchanged: 0, unmatched: [] };
  let manifest: { engine?: { id?: string }; modules?: Array<{ name?: string; file?: string; side?: LuaModuleDef['side']; source?: LuaModuleDef['source'] }> } = {};
  const mf = list.find((f) => f.path === 'hotfire.json');
  if (mf) {
    try {
      manifest = JSON.parse(mf.text) as typeof manifest;
    } catch {
      /* a broken manifest: the paths still say what each file is */
    }
  }
  if (manifest.engine?.id && manifest.engine.id !== spec.id) report.otherEngine = manifest.engine.id;
  const byFile = new Map(scriptFiles(spec).map((s) => [s.file, s]));
  for (const f of list) {
    if (!f.path.endsWith('.lua') || f.path.startsWith('types/')) continue;
    const s = byFile.get(f.path);
    if (s) {
      const now = getAt(spec, s.at);
      // the export ends every file with a newline the spec need not have
      const text = typeof now === 'string' && !now.endsWith('\n') && f.text.endsWith('\n') ? f.text.slice(0, -1) : f.text;
      if (s.optional && !text.trim()) {
        if (typeof now === 'string' && now.trim()) {
          setAt(spec as unknown as Obj, s.at, undefined);
          report.cleared.push(f.path);
        } else report.unchanged++;
      } else if (now === text) report.unchanged++;
      else {
        setAt(spec as unknown as Obj, s.at, text);
        report.changed.push(f.path);
      }
      continue;
    }
    const mm = /^modules\/(.+)\.lua$/.exec(f.path);
    const name = mm?.[1].replace(/\//g, '.');
    if (name && /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(name)) {
      const meta = manifest.modules?.find((m) => m.name === name || m.file === f.path);
      spec.lua ??= { modules: [] };
      spec.lua.modules.push({ name, code: f.text.endsWith('\n') ? f.text.slice(0, -1) : f.text, ...(meta?.side && meta.side !== 'both' ? { side: meta.side } : {}), ...(meta?.source ? { source: meta.source } : {}) });
      report.added.push(name);
      continue;
    }
    report.unmatched.push(f.path);
  }
  spec.lua?.modules.sort((a, b) => a.name.localeCompare(b.name));
  return report;
}

// ── what an external editor needs ─────────────────────────────────────────────

function readme(spec: EngineSpec): string {
  return `# ${spec.name}: scripts

The Lua of the HotFire engine spec \`${spec.id}\`, one file per script, exported from HotFire's Edit tab
(Failures & simulation → Project). Edit them here, then import the folder or a zip of it on the same
tab, or push them to GitHub and pull them there. Nothing else in the spec is in these files.

| Path | Script |
|---|---|
| \`library.lua\` | the shared library every check and test can call |
| \`rules/<rule>/check.lua\` | a rule's check: the body of \`function(ch, now)\`, returning 0, 1, 2 or nil |
| \`rules/<rule>/tests/<mode>.lua\` | a candidate cause's test: the body of \`function(ch, now)\`, returning \`likely(why)\`, \`ruled_out(why)\` or nil |
| \`modes/<mode>/physics.lua\`, \`sensors.lua\` | a failure's symptoms for the Game Master: the body of \`function(level, age, p, mem)\` |
| \`simulation/model.lua\` | the Game Master's model: defines \`step()\`, and optionally \`init()\` and \`restart()\` |
| \`modules/<name>.lua\` | a Lua module the scripts load with \`require\` |

A file name comes from its rule's or mode's id, with characters a file name cannot have as \`_\`
(\`pinned:{ch}\` is \`pinned_ch\`). \`hotfire.json\` maps each file back to the spec, and gives each
module's side and source.

## Checking them

- [lua-language-server](https://luals.github.io/) (VS Code's "Lua" extension, Neovim, …) reads
  \`.luarc.json\`: \`types/hotfire.lua\` declares the API with its documentation, the spec's constants,
  and its channel ids, so completions, hover notes and type checks know them.
- [luacheck](https://github.com/lunarmodules/luacheck): \`luacheck .\` reads \`.luacheckrc\`, which says
  which globals each kind of script can use. HotFire's own editor runs the same checks.

A check, a test or a symptom is a function body, so its arguments (\`ch\`, \`now\`; \`level\`, \`age\`,
\`p\`, \`mem\`) are declared as globals for the editors. The API is documented in
[FAILURES.md](https://github.com/Chriskm235/HotFire/blob/main/docs/FAILURES.md) and
[SIMULATION.md](https://github.com/Chriskm235/HotFire/blob/main/docs/SIMULATION.md).
`;
}

function luarc(spec: EngineSpec): string {
  const args = [...new Set([...BODY_ARGS.check, ...BODY_ARGS.physics])];
  return `${JSON.stringify(
    {
      $schema: 'https://raw.githubusercontent.com/LuaLS/vscode-lua/master/setting/schema.json',
      'runtime.version': 'Lua 5.4',
      'runtime.path': ['modules/?.lua', 'modules/?/init.lua'],
      'workspace.library': ['types'],
      'diagnostics.globals': args,
      // a check's top-level return is the function's
      'diagnostics.disable': ['lowercase-global'],
      'hint.enable': true,
      _hotfire: `${spec.id}: the API is declared in types/hotfire.lua`,
    },
    null,
    2,
  )}\n`;
}

const luaList = (names: string[]) => `{ ${[...new Set(names)].map((n) => JSON.stringify(n)).join(', ')} }`;

function luacheckrc(spec: EngineSpec, defined: Defined): string {
  const consts = spec.constants.map((c) => c.id);
  const det = [...DETECTOR_API.map((e) => e.name), ...DETECTOR_HOOKS, ...consts];
  const sim = [...SIM_API.map((e) => e.name), ...consts];
  return `-- luacheck for ${spec.id}'s HotFire scripts: run \`luacheck .\` here.
std = "lua54"
max_line_length = false
unused_args = false
-- whitespace
ignore = { "6.." }

local detector = ${luaList(det)}
local library = ${luaList(defined.library)}
local gamemaster = ${luaList(sim)}
local model = ${luaList(defined.model)}

local function join(...)
  local out = {}
  for _, list in ipairs({ ... }) do for _, v in ipairs(list) do out[#out + 1] = v end end
  return out
end

-- the shared library defines helpers for the checks and tests, and may define typical() and on_reset()
files["library.lua"] = { read_globals = detector, globals = ${luaList(DETECTOR_HOOKS)}, allow_defined = true, ignore = { "131" } }
-- a check or a test is the body of function(ch, now)
files["rules"] = { read_globals = join(detector, library, { "ch", "now" }) }
-- a symptom is the body of function(level, age, p, mem); it changes the physics through fx
files["modes"] = { read_globals = join(gamemaster, model, { "level", "age", "p", "mem" }), globals = { "fx" } }
-- the model defines step(), init() and restart(), and keeps its own state in globals
files["simulation"] = { read_globals = gamemaster, globals = { "fx", ${MODEL_HOOKS.map((h) => JSON.stringify(h.name)).join(', ')} }, allow_defined = true, ignore = { "131" } }
files["modules"] = { allow_defined = true, ignore = { "131" } }
files["types"] = { ignore = { ".*" } }
`;
}

/** A LuaLS declaration of one API entry; `sides` says whose it is when both have one by that name. */
function stub(e: ApiEntry, sides: string, channelId: boolean): string {
  const doc = `---${sides}${e.info}`;
  if (e.type === 'function' && e.sig) {
    const args = e.sig.slice(e.sig.indexOf('(') + 1, e.sig.lastIndexOf(')')).split(',').map((a) => a.trim().replace(/^'.*'$/, 'which')).filter(Boolean);
    const params = args.map((a) => `---@param ${a} ${a === 'id' && channelId && e.channel ? 'ChannelId' : 'any'}`).join('\n');
    return `${doc}\n${params ? params + '\n' : ''}function ${e.name}(${args.join(', ')}) end`;
  }
  if (e.fields?.length) {
    const fields = e.fields.map((f) => `---@field ${f.name} ${f.type === 'function' ? `fun(${f.sig?.includes('id') ? 'id: ChannelId' : ''}): number?` : 'number'} ${f.info}`).join('\n');
    const cls = `Hf${e.name[0].toUpperCase()}${e.name.slice(1)}`;
    return `---@class ${cls}\n${fields}\n\n${doc}\n---@type ${cls}?\n${e.name} = nil`;
  }
  return `${doc}\n---@type any\n${e.name} = nil`;
}

function stubs(spec: EngineSpec): string {
  const channels = [...spec.sensors, ...spec.derived];
  const both = new Set(DETECTOR_API.filter((d) => SIM_API.some((s) => s.name === d.name)).map((d) => d.name));
  const parts: string[] = [
    `---@meta
-- HotFire's Lua API for ${spec.id}, for lua-language-server: generated with the scripts, not run.
-- Detector: the shared library, checks and tests. Game Master: the model and the symptoms.`,
    `---A channel id of ${spec.id}.\n---@alias ChannelId ${channels.map((c) => JSON.stringify(c.id)).join('|') || 'string'}`,
  ];
  for (const e of DETECTOR_API) {
    if (both.has(e.name)) {
      const g = SIM_API.find((s) => s.name === e.name)!;
      parts.push(stub({ ...e, info: `Detector: ${e.info} Game Master: ${g.info}` }, '', true));
    } else parts.push(stub(e, 'Detector: ', true));
  }
  for (const e of SIM_API) if (!both.has(e.name)) parts.push(stub(e, 'Game Master: ', true));
  parts.push('-- the arguments of the function a check, a test or a symptom is the body of');
  parts.push('---Check, test: the channel id in an `each` rule (nil otherwise).\n---@type ChannelId?\nch = nil');
  parts.push('---Check: nil. Test: true while the check returns 1 or 2, nil once the stand has settled.\n---@type boolean?\nnow = nil');
  parts.push('---Symptom: strength, 0–1, rising over the ramp time.\n---@type number\nlevel = 0');
  parts.push('---Symptom: seconds since the failure started.\n---@type number\nage = 0');
  parts.push('---Symptom: the failure\'s knobs, p.<key>.\n---@type table<string, any>\np = {}');
  parts.push('---Symptom: a table of its own that persists while the failure is active.\n---@type table\nmem = {}');
  if (spec.constants.length) parts.push('-- the spec\'s constants');
  for (const c of spec.constants) parts.push(`---${c.description ?? c.id}${c.unit ? ` (${c.unit})` : ''}\n${c.id} = ${c.value}`);
  return `${parts.join('\n\n')}\n`;
}
