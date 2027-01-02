/**
 * The whole spec as a project of files (shared/spec/project.ts: channels/, schematic/, failures/,
 * simulation/, and every script in the Lua project under lua/), with what an external editor needs
 * to check the Lua: lua/.luarc.json and lua/types/hotfire.lua for the Lua language server
 * (completions, hover notes, channel ids), lua/.luacheckrc for luacheck, and lua/README.md. Those
 * are written from the spec and never read back.
 */
import type { EngineSpec } from '../../shared/spec/types';
import { LUA_DIR, specToFiles, type ProjectFile } from '../../shared/spec/project';
import { BODY_ARGS, DETECTOR_API, DETECTOR_HOOKS, MODEL_HOOKS, SIM_API, type ApiEntry } from './lua-api';

export { moduleFile, safeName, scriptFiles, type ProjectFile, type ScriptFile } from '../../shared/spec/project';

/** What the scripts beside the library and the model define, for the editors' configs. */
export interface Defined {
  library: string[];
  model: string[];
}

/** Every file of the project, in path order. Nothing in it depends on when it was made, so the same spec gives the same files. */
export function projectFiles(spec: EngineSpec, defined: Defined = { library: [], model: [] }): ProjectFile[] {
  const files = specToFiles(spec);
  files.push({ path: `${LUA_DIR}/README.md`, text: readme(spec) });
  files.push({ path: `${LUA_DIR}/.luarc.json`, text: luarc(spec) });
  files.push({ path: `${LUA_DIR}/.luacheckrc`, text: luacheckrc(spec, defined) });
  files.push({ path: `${LUA_DIR}/types/hotfire.lua`, text: stubs(spec) });
  return files.sort((x, y) => x.path.localeCompare(y.path));
}

// ── what an external editor needs ─────────────────────────────────────────────

function readme(spec: EngineSpec): string {
  return `# ${spec.name}: scripts

The Lua of the HotFire engine spec \`${spec.id}\`, one file per script: a Lua project of its own inside the
spec's project (the rest of the spec is in the folders beside this one). Open this folder in an editor,
change the scripts, then import the project (a zip or the folder) on HotFire's Edit → Engine tab, or push
it to GitHub and pull it there.

| Path | Script |
|---|---|
| \`library.lua\` | the shared library every check and test can call |
| \`rules/<rule>/check.lua\` | a rule's check: the body of \`function(ch, now)\`, returning 0, 1, 2 or nil |
| \`rules/<rule>/tests/<mode>.lua\` | a candidate cause's test: the body of \`function(ch, now)\`, returning \`likely(why)\`, \`ruled_out(why)\` or nil |
| \`modes/<mode>/physics.lua\`, \`sensors.lua\` | a failure's symptoms for the Game Master: the body of \`function(level, age, p, mem)\` |
| \`simulation/model.lua\` | the Game Master's model: defines \`step()\`, and optionally \`init()\` and \`restart()\` |
| \`modules/<name>.lua\` | a Lua module the scripts load with \`require\` |

A file name comes from its rule's or mode's id, with characters a file name cannot have as \`_\`
(\`pinned:{ch}\` is \`pinned_ch\`), the same name as its \`../failures/rules/<rule>.json\`. \`scripts.json\`
gives each module's side and source. \`.luarc.json\`, \`.luacheckrc\`, \`types/\` and this README are written by
HotFire from the spec: a change to them is not read back.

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
