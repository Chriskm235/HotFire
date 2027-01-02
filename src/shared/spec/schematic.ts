/**
 * The schematic part of an engine spec: checking it, and the little it computes.
 *
 * The drawing itself is made in HotFire (src/hotfire/schematic/draw.ts); this module holds what
 * both the viewer and the tests need: which parts connect to which, which part a channel belongs
 * to, and the display maths (line speed from a flow formula, a part's heat glow).
 */
import { ExprError, evaluate, parse, references, typeOf, type Node } from './expr';
import { LINE_STYLES, SYMBOLS, type EngineSpec, type LineStyle, type MediumDef, type PartDef, type SchematicDef } from './types';

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const HEX = /^#[0-9a-fA-F]{6}$/;

/** A stand valve's name in schematic formulas: its tag with '-' as '_' ("PG-401" → PG_401). 1 when open. */
export const standVar = (tag: string) => tag.replace(/-/g, '_');
/** The tags of a spec's stand valves. */
export const standTags = (spec: Pick<EngineSpec, 'stand'>): string[] => (spec.stand?.valves ?? []).map((v) => v.tag);

/**
 * Check a spec's `schematic`. `channels` are the sensor and derived ids, `constants` the constant ids;
 * `tags` the stand's valve tags; formulas may use all of those. Problems go to `err(where, message)`.
 */
export function validateSchematic(input: unknown, channels: ReadonlySet<string>, constants: ReadonlySet<string>, err: (where: string, msg: string) => void, tags: readonly string[] = []): void {
  if (!isObj(input)) return err('schematic', 'must be an object');
  const s = input;
  for (const k of ['width', 'height'] as const) if (!(isNum(s[k]) && s[k] > 0)) err('schematic', `${k} must be a positive number`);
  const names = new Set([...channels, ...constants, ...tags.map(standVar)]);
  const formula = (at: string, key: string, src: unknown, want: Array<'number' | 'boolean'>) => {
    if (src === undefined) return;
    if (!isStr(src)) return err(at, `${key} must be a formula (text)`);
    try {
      const ast = parse(src);
      if (!want.includes(typeOf(ast))) err(at, `${key} must give ${want.map((w) => (w === 'number' ? 'a number' : 'true or false')).join(' or ')}`);
      for (const r of references(ast)) if (!names.has(r)) err(at, `${key} uses "${r}", which is not a channel, a constant or a stand valve (e.g. PG_401)`);
    } catch (e) {
      if (e instanceof ExprError) err(at, `${key} "${src}": ${e.message}${e.at ? ` (at character ${e.at + 1})` : ''}`);
      else throw e;
    }
  };
  const list = (key: string): unknown[] => {
    const v = s[key];
    if (v === undefined && key === 'texts') return [];
    if (!Array.isArray(v)) {
      err(`schematic.${key}`, 'must be a list');
      return [];
    }
    return v;
  };
  const label = (c: unknown, i: number, key: string, idKey = 'id') => `schematic.${key}[${i}]${isObj(c) && isStr(c[idKey]) ? ` (${c[idKey]})` : ''}`;
  const point = (p: unknown) => Array.isArray(p) && p.length === 2 && isNum(p[0]) && isNum(p[1]);

  // media
  const media = new Set<string>();
  list('media').forEach((m, i) => {
    const at = label(m, i, 'media');
    if (!isObj(m)) return err(at, 'must be an object');
    if (!isStr(m.id) || !m.id) err(at, 'needs an id');
    else if (media.has(m.id)) err(at, `duplicate medium id "${m.id}"`);
    else media.add(m.id);
    if (!isStr(m.name) || !m.name) err(at, 'needs a name');
    if (!['plumbing', 'electrical', 'signal', 'mechanical'].includes(m.kind as string)) err(at, 'kind must be plumbing, electrical, signal or mechanical');
    if (!(isStr(m.color) && HEX.test(m.color))) err(at, 'color must be #rrggbb');
    if (!LINE_STYLES.includes(m.style as LineStyle)) err(at, `style must be one of ${LINE_STYLES.join(', ')}`);
    formula(at, 'flow', m.flow, ['number', 'boolean']);
    if (m.speed !== undefined && !(isNum(m.speed) && m.speed > 0)) err(at, 'speed must be a positive number');
  });

  // parts
  const parts = new Map<string, Record<string, unknown>>();
  const rawParts = list('parts');
  rawParts.forEach((p) => {
    if (isObj(p) && isStr(p.id) && p.id && !parts.has(p.id)) parts.set(p.id, p);
  });
  const seen = new Set<string>();
  rawParts.forEach((p, i) => {
    const at = label(p, i, 'parts');
    if (!isObj(p)) return err(at, 'must be an object');
    if (!isStr(p.id) || !p.id) err(at, 'needs an id');
    else if (seen.has(p.id)) err(at, `duplicate part id "${p.id}"`);
    else seen.add(p.id);
    if (!isStr(p.name) || !p.name) err(at, 'needs a name');
    if (!SYMBOLS.includes(p.symbol as never)) err(at, `symbol ${JSON.stringify(p.symbol)} is not one of ${SYMBOLS.join(', ')}`);
    for (const k of ['x', 'y'] as const) if (!isNum(p[k])) err(at, `${k} must be a number`);
    for (const k of ['w', 'h'] as const) if (!(isNum(p[k]) && p[k] > 0)) err(at, `${k} must be a positive number`);
    if (p.rotate !== undefined && ![0, 90, 180, 270].includes(p.rotate as number)) err(at, 'rotate must be 0, 90, 180 or 270');
    if (p.captionAt !== undefined && !['above', 'below', 'left', 'right'].includes(p.captionAt as string)) err(at, 'captionAt must be above, below, left or right');
    for (const k of ['label', 'sublabel', 'caption', 'description', 'inspectNote'] as const) if (p[k] !== undefined && !isStr(p[k])) err(at, `${k} must be text`);
    if (p.accent !== undefined && !(isStr(p.accent) && media.has(p.accent))) err(at, `accent ${JSON.stringify(p.accent)} is not a medium id`);
    if (p.partOf !== undefined) {
      const owner = isStr(p.partOf) ? parts.get(p.partOf) : undefined;
      if (!owner) err(at, `partOf ${JSON.stringify(p.partOf)} is not a part id`);
      else if (p.partOf === p.id) err(at, 'partOf names the part itself');
      else if (owner.partOf !== undefined) err(at, `partOf "${p.partOf}" is itself part of another part; name that one`);
    }
    if (p.notes !== undefined && !(Array.isArray(p.notes) && p.notes.every(isStr))) err(at, 'notes must be a list of text');
    if (p.faults !== undefined && !(Array.isArray(p.faults) && p.faults.every(isStr))) err(at, 'faults must be a list of failure ids');
    if (p.inspect !== undefined) {
      if (!Array.isArray(p.inspect)) err(at, 'inspect must be a list of channel ids');
      else for (const c of p.inspect) if (!(isStr(c) && channels.has(c))) err(at, `inspect: ${JSON.stringify(c)} is not a channel id`);
    }
    if (p.heat !== undefined) {
      const h = p.heat;
      if (!isObj(h) || !(isStr(h.sensor) && channels.has(h.sensor)) || !isNum(h.cold) || !isNum(h.hot)) err(at, 'heat must be { sensor (a channel id), cold, hot }');
      else if (h.cold >= h.hot) err(at, 'heat.cold must be below heat.hot');
    }
    formula(at, 'open', p.open, ['boolean', 'number']);
    formula(at, 'level', p.level, ['number']);
    if (p.standValve !== undefined && !(isStr(p.standValve) && tags.includes(p.standValve))) err(at, `standValve ${JSON.stringify(p.standValve)} is not a stand valve (${tags.join(', ') || 'this spec has no stand valves'})`);
    if (p.standValves !== undefined && !(Array.isArray(p.standValves) && p.standValves.every((v) => isStr(v) && tags.includes(v)))) err(at, `standValves must list stand valves (${tags.join(', ') || 'this spec has no stand valves'})`);
  });

  // lines
  list('lines').forEach((l, i) => {
    const at = `schematic.lines[${i}]`;
    if (!isObj(l)) return err(at, 'must be an object');
    if (!(isStr(l.medium) && media.has(l.medium))) err(at, `medium ${JSON.stringify(l.medium)} is not a medium id`);
    for (const k of ['from', 'to'] as const) if (l[k] !== undefined && !(isStr(l[k]) && parts.has(l[k]))) err(at, `${k} ${JSON.stringify(l[k])} is not a part id`);
    if (!Array.isArray(l.points) || !l.points.every(point)) err(at, 'points must be a list of [x, y]');
    else if (l.points.length === 1) err(at, 'a drawn line needs at least two points (or none, for a connection that is not drawn)');
    else if (l.points.length === 0 && (l.from === undefined || l.to === undefined)) err(at, 'a connection that is not drawn needs both from and to');
    formula(at, 'flow', l.flow, ['number', 'boolean']);
  });

  // sensors
  list('sensors').forEach((m, i) => {
    const at = label(m, i, 'sensors', 'sensor');
    if (!isObj(m)) return err(at, 'must be an object');
    if (!(isStr(m.sensor) && channels.has(m.sensor))) err(at, `sensor ${JSON.stringify(m.sensor)} is not a channel id`);
    if (m.also !== undefined && !(isStr(m.also) && channels.has(m.also))) err(at, `also ${JSON.stringify(m.also)} is not a channel id`);
    if (!(isStr(m.part) && parts.has(m.part))) err(at, `part ${JSON.stringify(m.part)} is not a part id`);
    if (!isNum(m.x) || !isNum(m.y)) err(at, 'x and y must be numbers');
    if (m.label !== undefined && !(Array.isArray(m.label) && m.label.length >= 1 && m.label.length <= 2 && m.label.every(isStr))) err(at, 'label must be one or two lines of text');
    if (m.tap !== undefined && !point(m.tap)) err(at, 'tap must be [x, y]');
    if (m.value !== undefined && !['right', 'below', 'left', 'above'].includes(m.value as string)) err(at, 'value must be right, below, left or above');
    if (m.states !== undefined && !(Array.isArray(m.states) && m.states.length === 2 && m.states.every(isStr))) err(at, 'states must be two words: [below 0.5, above]');
    if (m.heat !== undefined && !(isObj(m.heat) && isNum(m.heat.cold) && isNum(m.heat.hot) && m.heat.cold < m.heat.hot)) err(at, 'heat must be { cold, hot } with cold below hot');
  });

  list('texts').forEach((x, i) => {
    const at = `schematic.texts[${i}]`;
    if (!isObj(x) || !isNum(x.x) || !isNum(x.y) || !isStr(x.text)) err(at, 'must be { x, y, text }');
  });
}

// ── connections ──────────────────────────────────────────────────────────────

/** The part a shape opens: itself, or the part it belongs to. */
export function rootOf(def: SchematicDef, id: string): string {
  return def.parts.find((p) => p.id === id)?.partOf ?? id;
}

export interface Link {
  part: string;
  media: string[];
}

/** What feeds a part and what it feeds, by medium, merged per neighbouring part (shapes folded into their parts). */
export function linksOf(def: SchematicDef, id: string): { inputs: Link[]; outputs: Link[] } {
  const merge = (pairs: Array<[string, string]>): Link[] => {
    const m = new Map<string, string[]>();
    for (const [part, medium] of pairs) if (part !== id) m.set(part, [...new Set([...(m.get(part) ?? []), medium])]);
    return [...m].map(([part, media]) => ({ part, media }));
  };
  const ends = def.lines.map((l) => ({ from: l.from && rootOf(def, l.from), to: l.to && rootOf(def, l.to), medium: l.medium }));
  return {
    inputs: merge(ends.filter((e) => e.to === id && e.from).map((e) => [e.from!, e.medium])),
    outputs: merge(ends.filter((e) => e.from === id && e.to).map((e) => [e.to!, e.medium])),
  };
}

/** The channels a part's inspector shows: its own list, or the sensors placed on it and its shapes. */
export function inspectOf(def: SchematicDef, id: string): string[] {
  const p = def.parts.find((x) => x.id === id);
  if (p?.inspect) return p.inspect;
  return def.sensors.filter((m) => rootOf(def, m.part) === id).flatMap((m) => (m.also ? [m.sensor, m.also] : [m.sensor]));
}

/**
 * The part a channel's alarms show on: where its bubble is placed, otherwise the first part whose
 * inspector lists it (a derived value lives where it means something: O/F on the chamber).
 */
export function homeOf(def: SchematicDef, channel: string): string | null {
  const m = def.sensors.find((k) => k.sensor === channel || k.also === channel);
  if (m) return rootOf(def, m.part);
  return def.parts.find((p) => !p.partOf && inspectOf(def, p.id).includes(channel))?.id ?? null;
}

/** Top-level parts: the ones with an inspector. */
export const inspectable = (def: SchematicDef): PartDef[] => def.parts.filter((p) => !p.partOf);

// ── display maths ────────────────────────────────────────────────────────────

/**
 * How fast to animate a line, as a fraction of its nominal rate, clamped to [0, 1.5]. Below 3 % it
 * is 0, so sensor noise around zero flow does not make a closed line crawl.
 */
export function flowFraction(reading: number, nominal = 1): number {
  if (!Number.isFinite(reading) || nominal <= 0) return 0;
  const f = reading / nominal;
  if (f < 0.03) return 0;
  return Math.min(1.5, f);
}

/** Brightest a heat glow gets: at the hot end of its part's expected range. */
export const HEAT_GLOW_MAX = 0.85;

/** Opacity of a heat glow at `temp`: dark at `cold` and below, full (HEAT_GLOW_MAX) at `hot` and above. */
export function heatGlow(temp: number, cold: number, hot: number): number {
  if (!Number.isFinite(temp) || !(hot > cold)) return 0;
  return HEAT_GLOW_MAX * Math.min(1, Math.max(0, (temp - cold) / (hot - cold)));
}

/** Drawing units per second at nominal, by line style. */
export const STYLE_SPEED: Record<LineStyle, number> = { pipe: 70, 'thin-pipe': 35, band: 90, dashed: 45, dotted: 30, solid: 0 };

/** A medium's line speed with no formula: electrical and signal lines idle along, plumbing stands still. */
export const defaultFlow = (m: MediumDef): number => (m.kind === 'electrical' || m.kind === 'signal' ? 0.5 : 0);

/** The schematic's formulas, parsed once; evaluated on each readout. */
export class SchematicFormulas {
  private readonly lineFlow: Array<Node | number>;
  private readonly speed: number[];
  private readonly open = new Map<string, Node>();
  private readonly level = new Map<string, Node>();

  constructor(readonly def: SchematicDef) {
    const media = new Map(def.media.map((m) => [m.id, m]));
    this.lineFlow = def.lines.map((l) => {
      const m = media.get(l.medium)!;
      const src = l.flow ?? m.flow;
      return src === undefined ? defaultFlow(m) : parse(src);
    });
    this.speed = def.lines.map((l) => {
      const m = media.get(l.medium)!;
      return m.speed ?? (m.kind === 'mechanical' ? 0 : STYLE_SPEED[m.style]);
    });
    for (const p of def.parts) {
      if (p.open) this.open.set(p.id, parse(p.open));
      if (p.level) this.level.set(p.id, parse(p.level));
    }
  }

  private static num(v: number | boolean): number {
    return typeof v === 'boolean' ? (v ? 1 : 0) : v;
  }

  /** Drawing units per second for each line (index of def.lines). */
  lineSpeeds(env: (id: string) => number): number[] {
    return this.lineFlow.map((f, i) => {
      const v = typeof f === 'number' ? f : SchematicFormulas.num(evaluate(f, env));
      return flowFraction(v) * this.speed[i];
    });
  }

  /** A valve's open condition: null when it has none. */
  isOpen(part: string, env: (id: string) => number): boolean | null {
    const f = this.open.get(part);
    if (!f) return null;
    const v = evaluate(f, env);
    return typeof v === 'boolean' ? v : v > 0.5;
  }

  /** A plume's brightness 0–1: null when it has none. */
  levelOf(part: string, env: (id: string) => number): number | null {
    const f = this.level.get(part);
    if (!f) return null;
    const v = evaluate(f, env) as number;
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  }
}

/** The ids a schematic formula may use, with their values: channels (latest value), constants, stand valves (1 open). */
export function formulaEnv(spec: EngineSpec, value: (channel: string) => number, valveOpen: (tag: string) => boolean | null): (id: string) => number {
  const constants = new Map(spec.constants.map((c) => [c.id, c.value]));
  const valves = new Map(standTags(spec).map((t) => [standVar(t), t]));
  return (id) => {
    const c = constants.get(id);
    if (c !== undefined) return c;
    const tag = valves.get(id);
    if (tag !== undefined) return valveOpen(tag) ? 1 : 0;
    return value(id);
  };
}
