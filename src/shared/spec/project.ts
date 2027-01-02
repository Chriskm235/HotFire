/**
 * An engine spec as a project: a folder of plain-text files, made to live in git. Each part of the
 * spec has its own file, each failure mode and each rule has its own, and every Lua script is a .lua
 * file in its own project under lua/, so a change to one rule or one script is a change to one file,
 * and two people editing different parts never touch the same lines.
 *
 *   hotfire.json                    the engine: format, id, name, description, roles, headline
 *   README.md                       what is where (written with the project; a README of your own is kept)
 *   channels/groups.json            telemetry groups, in display order
 *   channels/sensors.json           the DAQ's sensors, in the order a source sends them
 *   channels/derived.json           channels the GPU derives per sample
 *   channels/constants.json         the formulas' named numbers
 *   schematic/drawing.json          the drawing's size, its media (what lines carry) and its free text
 *   schematic/parts.json            the parts
 *   schematic/lines.json            the lines between them
 *   schematic/sensors.json          where each sensor's bubble sits
 *   stand/valves.json               the stand's valves and pumps, as a source reports them
 *   failures/failures.json          library settings, and the order of the modes and the rules
 *   failures/modes/<mode>.json      a failure mode, and how the Game Master produces it
 *   failures/rules/<rule>.json      a rule: what it watches, and the failures that could explain it
 *   simulation/simulation.json      the Game Master's rates, test sequence and presets
 *   simulation/console.json         the operator console: its plumbing, setpoints, permissives and redlines
 *   lua/                            every script, as its own Lua project (see scriptFiles)
 *
 * JSON is indented, with short flat pieces on one line (prettyJson), and every file ends with a
 * newline. File names come from ids, not list positions, so a diff shows what changed rather than
 * what moved. Nothing in a file depends on when it was written: the same spec gives the same files.
 */
import { SPEC_FORMAT, SPEC_VERSION, type EngineSpec, type FailureModeDef, type LuaModuleDef, type RuleDef } from './types';
import { prettyJson } from './validate';

export const PROJECT_FORMAT = 'hotfire-engine-project';
export const LUA_FORMAT = 'hotfire-lua-project';
/** The folder the Lua project is in. */
export const LUA_DIR = 'lua';

export interface ProjectFile {
  path: string;
  text: string;
}

/** A script's file in the Lua project (relative to lua/), and where its text is in the spec. */
export interface ScriptFile {
  file: string;
  /** Dotted path of the Lua in the spec */
  at: string;
  /** May be absent: no file, or an empty one, means none */
  optional: boolean;
}

/** A file name from an id: letters, digits, - _ and . kept, anything else (":", "{", "}") becomes _. */
export const safeName = (id: string) => id.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[_.]+|_+$/g, '') || '_';

/** Distinct file names for a list of ids, in order: a second "a" is "a-2". */
function uniqueNames(ids: string[]): string[] {
  const used = new Set<string>();
  return ids.map((id) => {
    const name = safeName(id);
    let n = name;
    for (let k = 2; used.has(n); k++) n = `${name}-${k}`;
    used.add(n);
    return n;
  });
}

/** File names (without .json) of the rules and the modes, by position: from their ids, or as a project named them. */
export interface ItemNames {
  rules: string[];
  modes: string[];
}
/** Rule ids need not be unique (one "noisy:{ch}" rule per set of channels), so each rule's files are named from its id made unique. */
export const itemNames = (spec: EngineSpec): ItemNames => ({ rules: uniqueNames((spec.failures?.rules ?? []).map((r) => r.id)), modes: uniqueNames((spec.failures?.modes ?? []).map((m) => m.id)) });
export const moduleFile = (name: string) => `modules/${name.replace(/\./g, '/')}.lua`;

/**
 * Every script of the spec, as a file of the Lua project (relative to lua/):
 *
 *   library.lua                     failures.library
 *   rules/<rule>/check.lua          a rule's check
 *   rules/<rule>/tests/<mode>.lua   a candidate's test
 *   modes/<mode>/physics.lua        a failure's symptoms (and sensors.lua)
 *   simulation/model.lua            the Game Master's model
 *   modules/<a/b>.lua               the Lua module "a.b"
 */
export function scriptFiles(spec: EngineSpec, names: ItemNames = itemNames(spec)): ScriptFile[] {
  const out: ScriptFile[] = [];
  const f = spec.failures;
  if (f) {
    out.push({ file: 'library.lua', at: 'failures.library', optional: true });
    const rn = names.rules;
    f.rules.forEach((r, i) => {
      const dir = `rules/${rn[i]}`;
      out.push({ file: `${dir}/check.lua`, at: `failures.rules.${i}.check`, optional: false });
      const tn = uniqueNames(r.candidates.map((c) => c.mode));
      r.candidates.forEach((_, j) => out.push({ file: `${dir}/tests/${tn[j]}.lua`, at: `failures.rules.${i}.candidates.${j}.test`, optional: true }));
    });
    const mn = names.modes;
    f.modes.forEach((m, i) => {
      if (!m.symptoms) return;
      out.push({ file: `modes/${mn[i]}/physics.lua`, at: `failures.modes.${i}.symptoms.physics`, optional: true });
      out.push({ file: `modes/${mn[i]}/sensors.lua`, at: `failures.modes.${i}.symptoms.sensors`, optional: true });
    });
  }
  if (spec.simulation) out.push({ file: 'simulation/model.lua', at: 'simulation.model', optional: false });
  (spec.lua?.modules ?? []).forEach((m, i) => out.push({ file: moduleFile(m.name), at: `lua.modules.${i}.code`, optional: false }));
  return out;
}

type Obj = Record<string, unknown>;
export const getAt = (root: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Obj)[k]), root);
function setAt(root: Obj, path: string, value: unknown): void {
  const keys = path.split('.');
  let o = root;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== 'object' || o[k] === null) o[k] = {};
    o = o[k] as Obj;
  }
  if (value === undefined) delete o[keys[keys.length - 1]];
  else o[keys[keys.length - 1]] = value;
}

/** Keys a reader looks for first, in this order; the rest keep their order. */
const FIRST = ['format', 'version', 'id', 'sensor', 'part', 'name', 'tag', 'title', 'label', 'symbol', 'mode', 'kind', 'unit', 'group', 'category', 'summary'];
function ordered(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(ordered);
  if (v === null || typeof v !== 'object') return v;
  const o = v as Obj;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined);
  keys.sort((a, b) => {
    const ia = FIRST.indexOf(a);
    const ib = FIRST.indexOf(b);
    return (ia < 0 ? FIRST.length : ia) - (ib < 0 ? FIRST.length : ib);
  });
  return Object.fromEntries(keys.map((k) => [k, ordered(o[k])]));
}
const json = (v: unknown) => `${prettyJson(ordered(v))}\n`;
// always one newline more than the script, taken off again when it is read: a script that ends with one keeps it
const lua = (text: string) => `${text}\n`;
const omit = <T extends Obj>(o: T, ...keys: string[]): Obj => Object.fromEntries(Object.entries(o).filter(([k, v]) => !keys.includes(k) && v !== undefined));

/** The files the spec is made of, in path order: everything a reader needs, nothing generated for editors. */
export function specToFiles(spec: EngineSpec): ProjectFile[] {
  const files: ProjectFile[] = [];
  const put = (path: string, text: string) => files.push({ path, text });
  put('hotfire.json', json({ format: PROJECT_FORMAT, version: spec.version ?? SPEC_VERSION, id: spec.id, name: spec.name, description: spec.description, roles: spec.roles, headline: spec.headline }));
  put('README.md', readme(spec));
  put('channels/groups.json', json(spec.groups));
  put('channels/sensors.json', json(spec.sensors));
  put('channels/derived.json', json(spec.derived));
  put('channels/constants.json', json(spec.constants));
  const s = spec.schematic;
  if (s) {
    put('schematic/drawing.json', json({ width: s.width, height: s.height, media: s.media, texts: s.texts }));
    put('schematic/parts.json', json(s.parts));
    put('schematic/lines.json', json(s.lines));
    put('schematic/sensors.json', json(s.sensors));
  }
  const f = spec.failures;
  if (f) {
    const { modes: mn, rules: rn } = itemNames(spec);
    // the order, by file: a rule's id need not be unique
    put('failures/failures.json', json({ steadyAfter: f.steadyAfter, settledAfter: f.settledAfter, episodes: f.episodes, modes: mn, rules: rn }));
    f.modes.forEach((m, i) => put(`failures/modes/${mn[i]}.json`, json(m.symptoms ? { ...m, symptoms: omit(m.symptoms as unknown as Obj, 'physics', 'sensors') } : m)));
    f.rules.forEach((r, i) => put(`failures/rules/${rn[i]}.json`, json({ ...omit(r as unknown as Obj, 'check'), candidates: r.candidates.map((c) => omit(c as unknown as Obj, 'test')) })));
  }
  if (spec.stand) put('stand/valves.json', json(spec.stand.valves));
  if (spec.simulation) put('simulation/simulation.json', json(omit(spec.simulation as unknown as Obj, 'model', 'console')));
  if (spec.simulation?.console) put('simulation/console.json', json(spec.simulation.console));
  const modules = (spec.lua?.modules ?? []).map((m) => ({ name: m.name, side: m.side && m.side !== 'both' ? m.side : undefined, source: m.source }));
  put(`${LUA_DIR}/scripts.json`, json({ format: LUA_FORMAT, version: 1, modules }));
  for (const sf of scriptFiles(spec)) {
    const text = getAt(spec, sf.at);
    if (typeof text !== 'string' || (sf.optional && !text.trim())) continue;
    put(`${LUA_DIR}/${sf.file}`, lua(text));
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** A file of a project: the ones the spec is read from, and the ones written beside them (READMEs, editor configs). */
export function isProjectPath(path: string): boolean {
  return path === 'hotfire.json' || path === 'README.md' || /^(channels|schematic|stand|failures|simulation|lua)\//.test(path);
}

/** Files written with the project but never read back: HotFire writes them from the spec. */
export function isGenerated(path: string): boolean {
  return path === 'README.md' || path === `${LUA_DIR}/README.md` || path === `${LUA_DIR}/.luarc.json` || path === `${LUA_DIR}/.luacheckrc` || path.startsWith(`${LUA_DIR}/types/`);
}

/** A README someone may have written their own of: written when the folder has none, never over one. */
export const isSeedOnly = (path: string) => path === 'README.md' || path === `${LUA_DIR}/README.md`;

export interface ProjectRead {
  /** The spec the files make, not yet checked (validateSpec does that); null if they make none. */
  spec: EngineSpec | null;
  /** What could not be read, by file */
  errors: string[];
  /** Files that are part of no project (left out) */
  ignored: string[];
  /** The folder the project was in (a zip of the folder rather than of its contents), or '' */
  root: string;
}

/** The paths of a set of files, tidied: forward slashes, Windows line endings gone, and the folder the project sits in taken off. */
export function normalise(files: ProjectFile[]): { files: ProjectFile[]; root: string } {
  let list = files.map((f) => ({ path: f.path.replace(/\\/g, '/').replace(/^\.\//, ''), text: f.text.replace(/\r\n/g, '\n') }));
  const manifests = list.filter((f) => f.path === 'hotfire.json' || f.path.endsWith('/hotfire.json')).sort((a, b) => a.path.length - b.path.length);
  const root = manifests[0] ? manifests[0].path.slice(0, -'hotfire.json'.length) : '';
  if (root) list = list.filter((f) => f.path.startsWith(root)).map((f) => ({ ...f, path: f.path.slice(root.length) }));
  return { files: list, root };
}

/** Read a project's files back into a spec. Only what is missing or unreadable is an error; what the spec then says is for validateSpec. */
export function specFromFiles(input: ProjectFile[]): ProjectRead {
  const { files, root } = normalise(input);
  const byPath = new Map(files.map((f) => [f.path, f.text]));
  const errors: string[] = [];
  const read = (path: string, required: boolean): unknown => {
    const text = byPath.get(path);
    if (text === undefined) {
      if (required) errors.push(`${path} is missing`);
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      errors.push(`${path} is not valid JSON: ${(e as Error).message}`);
      return undefined;
    }
  };
  const ignored = files.filter((f) => !isProjectPath(f.path)).map((f) => f.path);
  const head = read('hotfire.json', true) as Obj | undefined;
  if (!head) return { spec: null, errors, ignored, root };
  if (head.format !== PROJECT_FORMAT) {
    errors.push(`hotfire.json is not a HotFire engine project (its format is ${JSON.stringify(head.format)}, not "${PROJECT_FORMAT}")`);
    return { spec: null, errors, ignored, root };
  }
  const list = (path: string): unknown[] => {
    const v = read(path, true);
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      errors.push(`${path} must be a list ([ … ])`);
      return [];
    }
    return v;
  };
  const spec: Obj = {
    format: SPEC_FORMAT,
    version: head.version ?? SPEC_VERSION,
    id: head.id,
    name: head.name,
    ...(head.description !== undefined ? { description: head.description } : {}),
    groups: list('channels/groups.json'),
    sensors: list('channels/sensors.json'),
    derived: byPath.has('channels/derived.json') ? list('channels/derived.json') : [],
    constants: byPath.has('channels/constants.json') ? list('channels/constants.json') : [],
    roles: head.roles ?? {},
    headline: head.headline ?? [],
  };

  if (byPath.has('schematic/drawing.json')) {
    const d = (read('schematic/drawing.json', true) ?? {}) as Obj;
    spec.schematic = { ...d, parts: list('schematic/parts.json'), lines: list('schematic/lines.json'), sensors: list('schematic/sensors.json') };
  }

  const names: ItemNames = { rules: [], modes: [] };
  if (byPath.has('failures/failures.json')) {
    const fl = (read('failures/failures.json', true) ?? {}) as Obj;
    /** Files in a folder, each holding one item; in the order the list of their names gives, then any not in it. */
    const items = (dir: string, order: unknown, what: string, stems: string[]): Obj[] => {
      const found: Array<{ path: string; item: Obj }> = [];
      for (const f of files) {
        if (!f.path.startsWith(`${dir}/`) || !f.path.endsWith('.json') || f.path.slice(dir.length + 1).includes('/')) continue;
        const v = read(f.path, true);
        if (v && typeof v === 'object' && !Array.isArray(v)) found.push({ path: f.path, item: v as Obj });
        else if (v !== undefined) errors.push(`${f.path} must hold one ${what} ({ … })`);
      }
      const listed = Array.isArray(order) ? order.map(String) : [];
      const out: Obj[] = [];
      const used = new Set<string>();
      const take = (x: { path: string; item: Obj }) => {
        out.push(x.item);
        stems.push(x.path.slice(dir.length + 1, -'.json'.length));
        used.add(x.path);
      };
      for (const name of listed) {
        const hit = found.find((x) => x.path === `${dir}/${name}.json`);
        if (!hit) errors.push(`failures/failures.json lists the ${what} "${name}", but there is no ${dir}/${name}.json`);
        else if (!used.has(hit.path)) take(hit);
      }
      // a file added without listing it comes after the listed ones
      for (const x of found.sort((a, b) => a.path.localeCompare(b.path))) if (!used.has(x.path)) take(x);
      return out;
    };
    const modes = items('failures/modes', fl.modes, 'failure mode', names.modes) as unknown as FailureModeDef[];
    const rules = items('failures/rules', fl.rules, 'rule', names.rules) as unknown as RuleDef[];
    spec.failures = { ...omit(fl, 'modes', 'rules'), modes, rules };
  }

  if (byPath.has('stand/valves.json')) spec.stand = { valves: list('stand/valves.json') };
  if (byPath.has('simulation/simulation.json')) {
    spec.simulation = { ...((read('simulation/simulation.json', true) ?? {}) as Obj) };
    if (byPath.has('simulation/console.json')) (spec.simulation as Obj).console = read('simulation/console.json', true);
  }

  // the Lua project
  const lp = `${LUA_DIR}/`;
  const meta = read(`${LUA_DIR}/scripts.json`, false) as { modules?: Array<{ name?: string; side?: LuaModuleDef['side']; source?: LuaModuleDef['source'] }> } | undefined;
  const modules: LuaModuleDef[] = [];
  for (const f of files) {
    const m = /^lua\/modules\/(.+)\.lua$/.exec(f.path);
    if (!m) continue;
    const name = m[1].replace(/\//g, '.');
    const info = meta?.modules?.find((x) => x.name === name);
    modules.push({ name, code: '', ...(info?.side && info.side !== 'both' ? { side: info.side } : {}), ...(info?.source ? { source: info.source } : {}) });
  }
  for (const m of meta?.modules ?? []) if (m.name && !modules.some((x) => x.name === m.name)) errors.push(`${LUA_DIR}/scripts.json lists the module "${m.name}", but there is no ${LUA_DIR}/${moduleFile(m.name)}`);
  modules.sort((a, b) => a.name.localeCompare(b.name));
  if (modules.length) spec.lua = { modules };

  const out = spec as unknown as EngineSpec;
  // each rule's and mode's Lua is in the folder named as its file is
  for (const sf of scriptFiles(out, names)) {
    const text = byPath.get(lp + sf.file);
    if (text === undefined || (sf.optional && !text.trim())) {
      if (!sf.optional) errors.push(`${lp}${sf.file} is missing (${describe(out, sf.at)})`);
      continue;
    }
    setAt(spec, sf.at, text.endsWith('\n') ? text.slice(0, -1) : text);
  }
  return { spec: out, errors, ignored, root };
}

/** What a script is, for a message: "the check of the rule pinned:{ch}". */
function describe(spec: EngineSpec, at: string): string {
  const m = /^failures\.rules\.(\d+)\.check$/.exec(at);
  if (m) return `the check of the rule ${spec.failures!.rules[Number(m[1])].id}`;
  if (at === 'simulation.model') return "the Game Master's model";
  const mm = /^lua\.modules\.(\d+)\.code$/.exec(at);
  if (mm) return `the module ${spec.lua!.modules[Number(mm[1])].name}`;
  return at;
}

/** Order-free JSON: the same spec read two ways gives the same text. */
export function canonicalJson(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x === null || typeof x !== 'object') return x;
    return Object.fromEntries(
      Object.keys(x as Obj)
        .filter((k) => (x as Obj)[k] !== undefined)
        .sort()
        .map((k) => [k, sort((x as Obj)[k])]),
    );
  };
  return JSON.stringify(sort(v));
}

function readme(spec: EngineSpec): string {
  const parts = [
    spec.schematic ? '| `schematic/` | the drawing: `drawing.json` (size, media, text), `parts.json`, `lines.json`, `sensors.json` (the bubbles) |' : '',
    spec.failures ? '| `failures/failures.json` | the failure library\'s settings, and the order of its modes and rules (by file name) |\n| `failures/modes/<mode>.json` | a failure mode: what it is, and how the Game Master produces it (its knobs and clues) |\n| `failures/rules/<rule>.json` | a rule: the channels it watches, its timing and trigger, and the failures that could explain it |' : '',
    spec.stand ? '| `stand/valves.json` | the stand\'s valves and pumps, by tag, as a source reports them |' : '',
    spec.simulation ? '| `simulation/simulation.json` | the Game Master\'s sample and model rates, test sequence and one-click presets |' : '',
    spec.simulation?.console ? '| `simulation/console.json` | the operator console: its plumbing, setpoints, arming permissives, redlines and readings |' : '',
  ].filter(Boolean);
  return `# ${spec.name}

The HotFire engine spec \`${spec.id}\`, as a project of plain-text files. HotFire (Edit → Engine) exports
and imports it as a zip or a folder, and keeps it in step with a GitHub repository.${spec.description ? `\n\n${spec.description}` : ''}

| Path | What |
|---|---|
| \`hotfire.json\` | the engine: id, name, description, roles (firing command, spectrum channel) and the headline gauges |
| \`channels/\` | \`groups.json\`, \`sensors.json\` (in the order the DAQ sends them), \`derived.json\` (formulas the GPU runs per sample), \`constants.json\` |
${parts.join('\n')}${parts.length ? '\n' : ''}| \`lua/\` | every script, as its own Lua project: open the folder in an editor (see \`lua/README.md\`) |

A file name comes from its mode's or rule's id, with characters a file name cannot have as \`_\`
(\`pinned:{ch}\` is \`pinned_ch.json\`, its Lua in \`lua/rules/pinned_ch/\`). Rule ids need not be unique
(one \`noisy:{ch}\` rule per set of channels): the second is \`noisy_ch-2.json\`. A mode or rule file that
\`failures.json\` does not list comes after the listed ones. The format is described in
[HotFire's README](https://github.com/Chriskm235/HotFire#the-spec-as-a-project).
`;
}
