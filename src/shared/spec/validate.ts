/**
 * Checking an engine spec before anything uses it. A file from disk, a pasted document or an
 * edit in the browser all go through validateSpec(), which either returns the spec or lists
 * every problem with where it is ("sensors[3] (PT_OX): range.lo must be below range.hi"),
 * so a hand-edited file can be fixed in one pass.
 */
import { ExprError, parse, references, typeOf } from './expr';
import { validateSchematic } from './schematic';
import { validateFailures } from './failures';
import { validatePresets, validateSimulation, validateSymptoms } from './simulation';
import { ID_PATTERN, SPEC_FORMAT, SPEC_VERSION, type EngineSpec } from './types';

/** Most channels (sensors + derived) a spec may have: the GPU ring and history buffers grow with every channel. */
export const MAX_CHANNELS = 64;

export interface SpecCheck {
  spec: EngineSpec | null;
  errors: string[];
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isStr = (x: unknown): x is string => typeof x === 'string';

export function validateSpec(input: unknown): SpecCheck {
  const errors: string[] = [];
  const err = (where: string, msg: string) => errors.push(`${where}: ${msg}`);
  if (!isObj(input)) return { spec: null, errors: ['the file is not a JSON object'] };
  const s = input;
  if (s.format !== SPEC_FORMAT) return { spec: null, errors: [`not a HotFire engine spec (its "format" must be "${SPEC_FORMAT}")`] };
  if (s.version !== SPEC_VERSION) return { spec: null, errors: [`spec version ${String(s.version)} is not supported (this HotFire reads version ${SPEC_VERSION})`] };
  for (const k of ['id', 'name'] as const) if (!isStr(s[k]) || !s[k]) err(k, 'must be a non-empty string');
  if (s.description !== undefined && !isStr(s.description)) err('description', 'must be a string');

  // groups
  const groups = new Set<string>();
  if (!Array.isArray(s.groups) || s.groups.length === 0) err('groups', 'must list at least one group');
  else
    s.groups.forEach((g, i) => {
      const at = `groups[${i}]`;
      if (!isObj(g)) return err(at, 'must be an object');
      if (!isStr(g.id) || !g.id) err(at, 'needs an id');
      else if (groups.has(g.id)) err(at, `duplicate group id "${g.id}"`);
      else groups.add(g.id);
      if (!isStr(g.name) || !g.name) err(at, 'needs a name');
      if (g.color !== undefined && !(isStr(g.color) && /^#[0-9a-fA-F]{6}$/.test(g.color))) err(at, 'color must be #rrggbb');
    });

  // every id in one namespace: sensors, derived channels and constants are all names in formulas
  const ids = new Map<string, string>();
  const claim = (id: unknown, at: string, what: string) => {
    if (!isStr(id) || !ID_PATTERN.test(id)) return err(at, `id ${JSON.stringify(id)} must start with a letter and use only letters, digits and _ (it is a name in formulas and scripts)`);
    if (id.startsWith('math')) return err(at, `id "${id}" is reserved for Lua's math library`);
    const prev = ids.get(id);
    if (prev) return err(at, `id "${id}" is already used by ${prev}`);
    ids.set(id, `${what} ${at}`);
  };
  const label = (c: unknown, i: number, list: string) => `${list}[${i}]${isObj(c) && isStr(c.id) ? ` (${c.id})` : ''}`;

  const checkCommon = (c: Record<string, unknown>, at: string) => {
    if (!isStr(c.name) || !c.name) err(at, 'needs a name');
    if (!isStr(c.unit)) err(at, 'unit must be a string ("" for none)');
    if (c.tag !== undefined && !(isStr(c.tag) && c.tag)) err(at, 'tag must be a non-empty string');
    if (c.aliases !== undefined && !(Array.isArray(c.aliases) && c.aliases.every((a) => isStr(a) && a))) err(at, 'aliases must be a list of names');
    if (!isStr(c.group) || !groups.has(c.group)) err(at, `group ${JSON.stringify(c.group)} is not one of the spec's groups (${[...groups].join(', ')})`);
    if (c.redline !== undefined) {
      if (!isObj(c.redline)) err(at, 'redline must be { lo?, hi? }');
      else {
        for (const k of ['lo', 'hi'] as const) if (c.redline[k] !== undefined && !isNum(c.redline[k])) err(at, `redline.${k} must be a number`);
        if (isNum(c.redline.lo) && isNum(c.redline.hi) && c.redline.lo >= c.redline.hi) err(at, 'redline.lo must be below redline.hi');
      }
    }
    if (c.expected !== undefined) {
      if (!isObj(c.expected)) err(at, 'expected must be { firing?, off? }');
      else
        for (const k of ['firing', 'off'] as const) {
          const e = c.expected[k];
          if (e === undefined) continue;
          if (!isObj(e) || !isNum(e.value) || !isNum(e.tolerance) || e.tolerance < 0) err(at, `expected.${k} must be { value, tolerance ≥ 0 }`);
        }
    }
    if (c.display !== undefined) {
      if (!isObj(c.display)) err(at, 'display must be { decimals?, minHalfSpan? }');
      else {
        const d = c.display;
        if (d.decimals !== undefined && !(Number.isInteger(d.decimals) && (d.decimals as number) >= 0 && (d.decimals as number) <= 6)) err(at, 'display.decimals must be a whole number from 0 to 6');
        if (d.minHalfSpan !== undefined && !(isNum(d.minHalfSpan) && d.minHalfSpan > 0)) err(at, 'display.minHalfSpan must be a positive number');
      }
    }
  };

  // sensors
  const sensors = new Set<string>();
  if (!Array.isArray(s.sensors) || s.sensors.length === 0) err('sensors', 'must list at least one sensor');
  else
    s.sensors.forEach((c, i) => {
      const at = label(c, i, 'sensors');
      if (!isObj(c)) return err(at, 'must be an object');
      claim(c.id, at, 'sensor');
      if (isStr(c.id)) sensors.add(c.id);
      checkCommon(c, at);
      if (!isObj(c.range) || !isNum(c.range.lo) || !isNum(c.range.hi)) err(at, 'range must be { lo, hi } in engineering units (the transducer full scale)');
      else if (c.range.lo >= c.range.hi) err(at, 'range.lo must be below range.hi');
      const cal = c.calibration;
      if (cal !== undefined) {
        if (!isObj(cal) || !['linear', 'quadratic', 'polynomial'].includes(cal.type as string)) err(at, 'calibration.type must be linear, quadratic or polynomial');
        else if (cal.type === 'polynomial' && !(Array.isArray(cal.coefficients) && cal.coefficients.length === 4 && cal.coefficients.every(isNum)))
          err(at, 'a polynomial calibration needs 4 coefficients [c0, c1, c2, c3]');
      }
    });

  // constants (before derived: formulas may use them)
  const constants = new Set<string>();
  if (s.constants !== undefined && !Array.isArray(s.constants)) err('constants', 'must be a list');
  else
    ((s.constants as unknown[]) ?? []).forEach((c, i) => {
      const at = label(c, i, 'constants');
      if (!isObj(c)) return err(at, 'must be an object');
      claim(c.id, at, 'constant');
      if (isStr(c.id)) constants.add(c.id);
      if (!isNum(c.value)) err(at, 'value must be a finite number');
    });

  // derived: each formula may use sensors, constants and derived channels listed before it
  const derived = new Set<string>();
  if (s.derived !== undefined && !Array.isArray(s.derived)) err('derived', 'must be a list');
  else
    ((s.derived as unknown[]) ?? []).forEach((c, i) => {
      const at = label(c, i, 'derived');
      if (!isObj(c)) return err(at, 'must be an object');
      claim(c.id, at, 'derived channel');
      checkCommon(c, at);
      const formula = (key: 'expression' | 'when', want: 'number' | 'boolean') => {
        const src = c[key];
        if (src === undefined && key === 'when') return;
        if (!isStr(src)) return err(at, `${key} must be a formula (text)`);
        try {
          const ast = parse(src);
          const ty = typeOf(ast);
          if (ty !== want) err(at, `${key} must give ${want === 'number' ? 'a number' : 'true or false (a comparison)'}`);
          for (const r of references(ast)) {
            if (r === c.id) err(at, `${key} uses the channel itself`);
            else if (!sensors.has(r) && !constants.has(r) && !derived.has(r)) err(at, `${key} uses "${r}", which is not a sensor, a constant or an earlier derived channel`);
          }
        } catch (e) {
          if (e instanceof ExprError) err(at, `${key} "${src}": ${e.message}${e.at ? ` (at character ${e.at + 1})` : ''}`);
          else throw e;
        }
      };
      formula('expression', 'number');
      formula('when', 'boolean');
      if (isStr(c.id)) derived.add(c.id);
    });

  const channelCount = (Array.isArray(s.sensors) ? s.sensors.length : 0) + (Array.isArray(s.derived) ? s.derived.length : 0);
  if (channelCount > MAX_CHANNELS) err('sensors', `${channelCount} channels in all; at most ${MAX_CHANNELS} are supported`);

  // roles and headline
  if (!isObj(s.roles)) err('roles', 'must be an object ({} for none)');
  else
    for (const k of ['firingCommand', 'spectrum'] as const) {
      const v = s.roles[k];
      if (v !== undefined && !(isStr(v) && sensors.has(v))) err(`roles.${k}`, `${JSON.stringify(v)} is not a sensor id`);
    }
  if (!Array.isArray(s.headline)) err('headline', 'must be a list of sensor or derived ids');
  else
    s.headline.forEach((h, i) => {
      if (!(isStr(h) && (sensors.has(h) || derived.has(h)))) err(`headline[${i}]`, `${JSON.stringify(h)} is not a sensor or derived id`);
    });

  // the stand's valves: their tags are names in the schematic's and the console's formulas
  const tags: string[] = [];
  if (s.stand !== undefined) {
    if (!isObj(s.stand) || !Array.isArray(s.stand.valves)) err('stand', 'must be { valves: [ … ] }');
    else
      s.stand.valves.forEach((v, i) => {
        const at = `stand.valves[${i}]${isObj(v) && isStr(v.tag) ? ` (${v.tag})` : ''}`;
        if (!isObj(v)) return err(at, 'must be an object');
        if (!isStr(v.tag) || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(v.tag)) err(at, 'needs a tag: letters, digits, - and _, starting with a letter');
        else if (tags.includes(v.tag)) err(at, `duplicate tag "${v.tag}"`);
        else if (ids.has(v.tag.replace(/-/g, '_'))) err(at, `tag "${v.tag}" is "${v.tag.replace(/-/g, '_')}" in formulas, which is already ${ids.get(v.tag.replace(/-/g, '_'))}`);
        else tags.push(v.tag);
        if (!isStr(v.name) || !v.name) err(at, 'needs a name');
        for (const k of ['on', 'off'] as const) if (v[k] !== undefined && !(isStr(v[k]) && v[k])) err(at, `${k} must be a word (e.g. OPEN)`);
      });
  }
  if (s.schematic !== undefined) validateSchematic(s.schematic, new Set([...sensors, ...derived]), constants, err, tags);
  if (s.failures !== undefined) {
    const sch = s.schematic as { parts?: Array<{ id?: unknown; partOf?: unknown }> } | undefined;
    const parts = Array.isArray(sch?.parts) ? new Set(sch.parts.filter((p) => !p.partOf).map((p) => String(p.id))) : null;
    validateFailures(s.failures, new Set([...sensors, ...derived]), parts, err, constants);
    // with a library of its own, the failures a part lists must be the library's
    const modes = new Set(isObj(s.failures) && Array.isArray(s.failures.modes) ? s.failures.modes.map((m: { id?: unknown }) => m?.id) : []);
    sch?.parts?.forEach((p, i) => {
      const fl = (p as { faults?: unknown }).faults;
      if (Array.isArray(fl)) for (const k of fl) if (!modes.has(k)) err(`schematic.parts[${i}] (${String(p.id)})`, `faults: "${String(k)}" is not a failure mode of the failure library`);
    });
    if (isObj(s.failures) && Array.isArray(s.failures.modes)) validateSymptoms(s.failures.modes, sensors, err);
  }
  if (s.lua !== undefined) validateLua(s.lua, err);
  if (s.simulation !== undefined) {
    const redlines = new Map<string, { lo?: number; hi?: number }>();
    for (const c of [...((s.sensors as unknown[]) ?? []), ...((s.derived as unknown[]) ?? [])]) if (isObj(c) && isStr(c.id)) redlines.set(c.id, isObj(c.redline) ? (c.redline as { lo?: number; hi?: number }) : {});
    validateSimulation(s.simulation, sensors, err, { channels: redlines, constants, tags, firing: isObj(s.roles) && isStr(s.roles.firingCommand) ? s.roles.firingCommand : undefined });
    if (isObj(s.simulation)) validatePresets(s.simulation.presets, isObj(s.failures) && Array.isArray(s.failures.modes) ? s.failures.modes : [], err);
  }

  return errors.length ? { spec: null, errors } : { spec: { constants: [], derived: [], ...(s as object) } as unknown as EngineSpec, errors };
}

/** What require can name: Lua names joined by dots. */
export const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
/** Lua's own libraries, which a module cannot replace */
const LUA_LIBS = new Set(['_G', 'coroutine', 'debug', 'io', 'math', 'os', 'package', 'string', 'table', 'utf8']);

function validateLua(lua: unknown, err: (where: string, msg: string) => void): void {
  if (!isObj(lua)) return err('lua', 'must be an object');
  if (!Array.isArray(lua.modules)) return err('lua.modules', 'must be a list');
  const names = new Set<string>();
  lua.modules.forEach((m, i) => {
    const at = `lua.modules[${i}]${isObj(m) && isStr(m.name) ? ` (${m.name})` : ''}`;
    if (!isObj(m)) return err(at, 'must be an object');
    if (!isStr(m.name) || !MODULE_NAME.test(m.name)) err(at, 'name must be Lua names joined by dots, as require names it: "json", "pl.utils"');
    else if (LUA_LIBS.has(m.name.split('.')[0])) err(at, `"${m.name}" is one of Lua's own libraries`);
    else if (names.has(m.name)) err(at, `duplicate module name "${m.name}"`);
    else names.add(m.name);
    if (!isStr(m.code)) err(at, 'code must be the Lua of the module');
    if (m.side !== undefined && !['both', 'detector', 'simulation'].includes(m.side as string)) err(at, 'side must be "both", "detector" or "simulation"');
    if (m.source !== undefined) {
      if (!isObj(m.source)) err(at, 'source must be an object');
      else for (const k of ['url', 'repo', 'path', 'ref', 'commit', 'license']) if (m.source[k] !== undefined && !isStr(m.source[k])) err(`${at}.source`, `${k} must be a string`);
    }
  });
}

/** Read a bundle file's text: JSON, then the checks above. */
export function parseBundle(text: string): SpecCheck {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { spec: null, errors: [`not valid JSON: ${(e as Error).message}`] };
  }
  return validateSpec(json);
}

/** The bundle file for a spec: indented JSON, so it reads and diffs well. */
export function serializeBundle(spec: EngineSpec): string {
  return prettyJson(spec) + '\n';
}

/**
 * JSON indented by 2, with short flat pieces kept on one line: a range { "lo": 0, "hi": 300 }, a point
 * [140, 270], a short route [[110, 270], [140, 270]]. A schematic stays readable instead of one number per line.
 */
export function prettyJson(value: unknown, indent = ''): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const inner = indent + '  ';
  const flat = (v: unknown): boolean => v === null || typeof v !== 'object' || (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object'));
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => prettyJson(v, inner));
    if (value.every(flat) && items.every((x) => !x.includes('\n'))) {
      const line = `[${items.join(', ')}]`;
      if (line.length + indent.length <= 110) return line;
    }
    return `[\n${items.map((x) => inner + x).join(',\n')}\n${indent}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  const parts = entries.map(([k, v]) => `${JSON.stringify(k)}: ${prettyJson(v, inner)}`);
  if (entries.every(([, v]) => v === null || typeof v !== 'object') && entries.length <= 6) {
    const line = `{ ${parts.join(', ')} }`;
    if (line.length + indent.length <= 90) return line;
  }
  return `{\n${parts.map((x) => inner + x).join(',\n')}\n${indent}}`;
}

/** Suggested file name for a spec's bundle. */
export const bundleFileName = (spec: EngineSpec) => `${spec.id.replace(/[^A-Za-z0-9_.-]+/g, '-') || 'engine'}.hotfire.json`;
