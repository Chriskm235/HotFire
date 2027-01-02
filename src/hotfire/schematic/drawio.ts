/**
 * draw.io (diagrams.net) import and export for engine-spec schematics.
 *
 * Import reads a .drawio / .xml file, compressed or not, or a bare <mxGraphModel>. A diagram that
 * HotFire exported comes back exactly: every part, line and sensor carries its spec fields as
 * draw.io custom properties (Edit Data, Ctrl+M). A diagram drawn from scratch in draw.io is mapped
 * by its looks: a shape's style picks the symbol, an edge's colour picks (or makes) a medium, an
 * edge's ends give its from/to parts, a circle labelled with a channel tag becomes that sensor,
 * and a text shape becomes free text. Adding properties in draw.io overrides the guesses:
 *
 *   on a shape    part (id), symbol, name, sublabel, caption, captionAt, partOf, accent, description,
 *                 notes (one per line), inspect, faults, standValves (comma lists), heat ("TC_WALL 20 1000"),
 *                 open, level, standValve, standState, standOnly, compact, inspectNote
 *   on a circle   sensor (channel id), also, part, value (right|left|above|below), rms, states ("CLOSED,OPEN"),
 *                 heat ("10 30"), tap ("x,y")
 *   on an edge    medium (id), from, to, flow, standOnly, logical (1 = a connection that is not drawn)
 *   on the page   hotfire-media (the media list as JSON), written by the export
 *
 * Pure string work plus DecompressionStream, so it runs in Node for the tests.
 */
import { LINE_STYLES, SYMBOLS, type LineDef, type LineStyle, type MediumDef, type PartDef, type SchematicDef, type SensorMarkDef, type SymbolKind, type TextDef } from '../../shared/spec/types';

// ── a small XML reader ───────────────────────────────────────────────────────

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** Text directly inside the element (entities decoded). */
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

const encodeAttr = (s: string) => s.replace(/[&<>"\n\r\t]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;', '\r': '&#13;', '\t': '&#9;' })[c]!);

/** Parse XML into a tree. Enough for draw.io files: elements, attributes, text, comments, CDATA, a prolog. */
export function parseXml(src: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const top = () => stack[stack.length - 1];
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      top().text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top().text += decodeEntities(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('unclosed comment');
      i = end + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('unclosed CDATA section');
      top().text += src.slice(lt + 9, end);
      i = end + 3;
    } else if (src.startsWith('<?', lt) || src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt);
      if (end < 0) throw new Error('unclosed declaration');
      i = end + 1;
    } else if (src[lt + 1] === '/') {
      const end = src.indexOf('>', lt);
      if (end < 0) throw new Error('unclosed end tag');
      const name = src.slice(lt + 2, end).trim();
      if (top().name !== name) throw new Error(`</${name}> does not close <${top().name}>`);
      stack.pop();
      i = end + 1;
    } else {
      const m = /^<([A-Za-z_][\w:.-]*)/.exec(src.slice(lt, lt + 200));
      if (!m) throw new Error(`bad tag at character ${lt}`);
      const node: XmlNode = { name: m[1], attrs: {}, children: [], text: '' };
      let j = lt + m[0].length;
      for (;;) {
        while (/\s/.test(src[j] ?? '')) j++;
        if (j >= src.length) throw new Error(`unclosed <${node.name}>`);
        if (src[j] === '>' || (src[j] === '/' && src[j + 1] === '>')) break;
        const a = /^([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(src.slice(j));
        if (!a) throw new Error(`bad attribute in <${node.name}>`);
        node.attrs[a[1]] = decodeEntities(a[3] ?? a[4] ?? '');
        j += a[0].length;
      }
      top().children.push(node);
      if (src[j] === '/') {
        i = j + 2;
      } else {
        stack.push(node);
        i = j + 1;
      }
    }
  }
  if (stack.length > 1) throw new Error(`unclosed <${top().name}>`);
  return root;
}

const find = (n: XmlNode, name: string): XmlNode | undefined => {
  if (n.name === name) return n;
  for (const c of n.children) {
    const f = find(c, name);
    if (f) return f;
  }
  return undefined;
};

// ── reading a draw.io file ───────────────────────────────────────────────────

/** A diagram's text as draw.io compresses it: base64 of raw deflate of the URI-encoded XML. */
export async function inflateDiagram(text: string): Promise<string> {
  const bin = atob(text.trim());
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const raw = await new Response(stream).text();
  return decodeURIComponent(raw);
}

export interface DrawioPage {
  name: string;
  model: XmlNode;
}

/** Every page of a draw.io file, as its <mxGraphModel>. */
export async function readDrawio(src: string): Promise<DrawioPage[]> {
  const doc = parseXml(src.replace(/^\uFEFF/, ''));
  const file = find(doc, 'mxfile');
  if (!file) {
    const model = find(doc, 'mxGraphModel');
    if (!model) throw new Error('not a draw.io diagram: no <mxfile> or <mxGraphModel>');
    return [{ name: 'Page-1', model }];
  }
  const pages: DrawioPage[] = [];
  for (const d of file.children.filter((c) => c.name === 'diagram')) {
    const name = d.attrs.name ?? `Page-${pages.length + 1}`;
    let model = d.children.find((c) => c.name === 'mxGraphModel');
    if (!model && d.text.trim()) {
      const inner = d.text.trim().startsWith('<') ? d.text.trim() : await inflateDiagram(d.text);
      model = find(parseXml(inner), 'mxGraphModel');
    }
    if (model) pages.push({ name, model });
  }
  if (!pages.length) throw new Error('the draw.io file has no diagram in it');
  return pages;
}

// ── mapping cells to a schematic ─────────────────────────────────────────────

interface Cell {
  id: string;
  parent: string;
  value: string;
  style: Record<string, string>;
  /** Custom properties (from an <object>/<UserObject> wrapper). */
  props: Record<string, string>;
  vertex: boolean;
  edge: boolean;
  source?: string;
  target?: string;
  geo: { x: number; y: number; w: number; h: number; relative: boolean };
  points: Array<[number, number]>;
  sourcePoint?: [number, number];
  targetPoint?: [number, number];
}

const parseStyle = (s: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const part of s.split(';')) {
    if (!part) continue;
    const k = part.indexOf('=');
    if (k < 0) out[part] = '1'; // a bare first token is the shape: "ellipse;", "text;"
    else out[part.slice(0, k)] = part.slice(k + 1);
  }
  return out;
};

const num = (s: string | undefined, d = 0) => {
  const v = Number(s);
  return s !== undefined && s !== '' && Number.isFinite(v) ? v : d;
};

function cellsOf(model: XmlNode): Cell[] {
  const root = model.children.find((c) => c.name === 'root');
  if (!root) return [];
  const cells: Cell[] = [];
  for (const node of root.children) {
    let props: Record<string, string> = {};
    let c = node;
    if (node.name === 'object' || node.name === 'UserObject') {
      props = { ...node.attrs };
      c = node.children.find((k) => k.name === 'mxCell') ?? { name: 'mxCell', attrs: {}, children: [], text: '' };
    } else if (node.name !== 'mxCell') continue;
    const g = c.children.find((k) => k.name === 'mxGeometry');
    const pt = (as: string): [number, number] | undefined => {
      const p = g?.children.find((k) => k.name === 'mxPoint' && k.attrs.as === as);
      return p ? [num(p.attrs.x), num(p.attrs.y)] : undefined;
    };
    const arr = g?.children.find((k) => k.name === 'Array' && k.attrs.as === 'points');
    const id = props.id ?? c.attrs.id ?? '';
    delete props.id;
    const value = props.label ?? c.attrs.value ?? '';
    delete props.label;
    delete props.placeholders;
    cells.push({
      id,
      parent: c.attrs.parent ?? '',
      value,
      style: parseStyle(c.attrs.style ?? ''),
      props,
      vertex: c.attrs.vertex === '1',
      edge: c.attrs.edge === '1',
      source: c.attrs.source,
      target: c.attrs.target,
      geo: { x: num(g?.attrs.x), y: num(g?.attrs.y), w: num(g?.attrs.width), h: num(g?.attrs.height), relative: g?.attrs.relative === '1' },
      points: (arr?.children ?? []).filter((k) => k.name === 'mxPoint').map((k) => [num(k.attrs.x), num(k.attrs.y)]),
      sourcePoint: pt('sourcePoint'),
      targetPoint: pt('targetPoint'),
    });
  }
  return cells;
}

/** Plain text of a label that may hold HTML: <br> and block ends become line breaks. */
export function labelText(v: string): string[] {
  const t = decodeEntities(
    v
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p|li)>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  ).replace(/\u00a0/g, ' ');
  return t.split('\n').map((s) => s.trim()).filter(Boolean);
}

/** The symbol a draw.io style most likely means. */
export function guessSymbol(style: Record<string, string>, w: number, h: number): SymbolKind {
  const shape = (style.shape ?? Object.keys(style)[0] ?? '').toLowerCase();
  const all = Object.keys(style).join(';').toLowerCase() + ';' + shape;
  const has = (...k: string[]) => k.some((x) => all.includes(x));
  if (has('swimlane') || style.container === '1') return 'enclosure';
  if (has('valve', 'collate')) return 'valve';
  if (has('regulator')) return 'regulator';
  if (has('filter', 'strainer')) return 'filter';
  if (has('flowmeter', 'flow_meter', 'meter')) return 'flowmeter';
  if (has('turbine')) return 'turbine';
  if (has('heat_exchanger', 'heatexchanger', 'exchanger', 'jacket')) return 'heat-exchanger';
  if (has('gearbox', 'gear')) return 'gearbox';
  if (has('pump', 'compressor')) return 'pump';
  if (has('nozzle')) return 'nozzle';
  if (has('injector')) return 'injector';
  if (has('igniter', 'spark')) return 'igniter';
  if (has('loadcell', 'load_cell')) return 'loadcell';
  if (has('motor')) return 'motor';
  if (has('cylinder', 'tank', 'vessel', 'drum')) return 'tank';
  if (has('bottle', 'gas_cylinder')) return 'bottle';
  if (has('ellipse', 'doubleellipse')) return Math.max(w, h) <= 16 ? 'junction' : 'bottle';
  if (has('rhombus')) return 'filter';
  if (has('trapezoid')) return 'nozzle';
  if (has('triangle')) return 'nozzle';
  if (style.dashed === '1' && (style.fillColor === 'none' || !style.fillColor) && w > 150 && h > 100) return 'enclosure';
  return 'box';
}

const normHex = (c: string | undefined): string | null => {
  if (!c) return null;
  const s = c.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return '#' + [...s.slice(1)].map((x) => x + x).join('');
  return null;
};

const rgb = (hex: string) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
const colorDistance = (a: string, b: string) => Math.hypot(...rgb(a).map((v, i) => v - rgb(b)[i]));

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

export interface ImportOptions {
  /** Media to map edges onto (the spec's current ones); edge colours not near any make new media. */
  media?: MediumDef[];
  /** The spec's channels: a circle labelled with one's id or tag becomes its sensor bubble. */
  channels?: Array<{ id: string; tag: string }>;
  /** Which page (default the first). */
  page?: number;
}

export interface ImportResult {
  schematic: SchematicDef;
  /** What was guessed or skipped, for the user to check. */
  notes: string[];
  pages: string[];
}

const SYMBOL_SET: ReadonlySet<string> = new Set(SYMBOLS);
const STYLE_SET: ReadonlySet<string> = new Set(LINE_STYLES);
const POS = new Set(['right', 'left', 'above', 'below']);
const truthy = (s: string | undefined) => s !== undefined && /^(1|true|yes)$/i.test(s.trim());
const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** Read a draw.io file into a schematic. */
export async function importDrawio(src: string, opts: ImportOptions = {}): Promise<ImportResult> {
  const pages = await readDrawio(src);
  const page = pages[Math.min(Math.max(0, opts.page ?? 0), pages.length - 1)];
  const cells = cellsOf(page.model);
  const notes: string[] = [];
  const byId = new Map(cells.map((c) => [c.id, c]));

  // the root cell (id 0) carries the page's properties; it and the layers are not drawn
  const rootCell = cells.find((c) => !c.parent && !c.vertex && !c.edge);

  /** Absolute offset of a cell's coordinates: the sum of its vertex parents' positions. */
  const offset = (c: Cell): [number, number] => {
    let x = 0;
    let y = 0;
    let p = byId.get(c.parent);
    for (let guard = 0; p && p.vertex && guard < 50; guard++) {
      x += p.geo.x;
      y += p.geo.y;
      p = byId.get(p.parent);
    }
    return [x, y];
  };
  const box = (c: Cell) => {
    const [ox, oy] = offset(c);
    return { x: c.geo.x + ox, y: c.geo.y + oy, w: c.geo.w, h: c.geo.h };
  };

  // media: from the page's hotfire-media, else the options', growing as edges need new ones
  let media: MediumDef[] = [];
  const mediaProp = rootCell?.props['hotfire-media'] ?? cells.find((c) => c.props['hotfire-media'])?.props['hotfire-media'];
  if (mediaProp) {
    try {
      media = JSON.parse(mediaProp) as MediumDef[];
    } catch {
      notes.push('The page’s hotfire-media property is not valid JSON; media were rebuilt from the line colours.');
    }
  }
  if (!media.length && opts.media) media = opts.media.map((m) => ({ ...m }));

  const channelBy = new Map<string, string>();
  for (const ch of opts.channels ?? []) {
    channelBy.set(ch.id.toLowerCase(), ch.id);
    channelBy.set(ch.tag.toLowerCase().replace(/[\s_-]+/g, ''), ch.id);
  }
  const channelOf = (text: string) => channelBy.get(text.toLowerCase()) ?? channelBy.get(text.toLowerCase().replace(/[\s_-]+/g, ''));

  const parts: PartDef[] = [];
  const sensors: Array<SensorMarkDef & { cell: string }> = [];
  const texts: TextDef[] = [];
  const partOfCell = new Map<string, string>();
  const used = new Set<string>();
  const uniqueId = (want: string) => {
    let id = want || 'part';
    for (let k = 2; used.has(id); k++) id = `${want}-${k}`;
    used.add(id);
    return id;
  };

  for (const c of cells) {
    if (!c.vertex) continue;
    const parent = byId.get(c.parent);
    if (parent?.edge) continue; // an edge's label
    const p = c.props;
    const lines = labelText(c.value);
    const b = box(c);
    if (c.style.group === '1' && !lines.length && !p.part) continue; // a plain group: only its offset matters
    if (c.style.text === '1' && !p.part && !p.sensor) {
      if (lines.length) {
        const align = c.style.align ?? 'center';
        const anchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
        const x = anchor === 'start' ? b.x : anchor === 'end' ? b.x + b.w : b.x + b.w / 2;
        const size = p.size === 'small' || p.size === 'caps' || p.size === 'normal' ? p.size : num(c.style.fontSize, 12) < 11 ? 'small' : undefined;
        texts.push({ x, y: b.y + b.h / 2 + 4, text: lines.join(' '), ...(size && size !== 'normal' ? { size } : {}), ...(anchor !== 'middle' ? { anchor } : {}) });
      }
      continue;
    }
    // a sensor bubble: a "sensor" property, or a circle labelled with a channel
    const guessed = !p.sensor && (c.style.ellipse === '1' || c.style.shape === 'ellipse') && Math.max(b.w, b.h) <= 60 ? channelOf(lines.join('')) ?? channelOf(lines.join('-')) : undefined;
    if (p.sensor || guessed) {
      const m: SensorMarkDef & { cell: string } = { cell: c.id, sensor: p.sensor || guessed!, part: p.part ?? '', x: b.x + b.w / 2, y: b.y + b.h / 2 };
      if (p.also) m.also = p.also;
      // the bubble's text is its own only when marked so; otherwise it is the channel's tag
      if (truthy(p.customLabel) && lines.length) m.label = lines.slice(0, 2);
      if (p.value && POS.has(p.value)) m.value = p.value as SensorMarkDef['value'];
      if (truthy(p.rms)) m.rms = true;
      const st = list(p.states);
      if (st.length === 2) m.states = [st[0], st[1]];
      const heat = (p.heat ?? '').trim().split(/[\s,]+/).map(Number);
      if (heat.length === 2 && heat.every(Number.isFinite)) m.heat = { cold: heat[0], hot: heat[1] };
      const tap = list(p.tap).map(Number);
      if (tap.length === 2 && tap.every(Number.isFinite)) m.tap = [tap[0], tap[1]];
      sensors.push(m);
      if (guessed) notes.push(`The circle “${lines.join(' ')}” is sensor ${guessed}.`);
      continue;
    }
    if (!(b.w > 0 && b.h > 0)) continue;
    const symbol: SymbolKind = p.symbol && SYMBOL_SET.has(p.symbol) ? (p.symbol as SymbolKind) : guessSymbol(c.style, b.w, b.h);
    const id = uniqueId(p.part || slug(p.name || lines.join(' ')) || `part-${slug(c.id) || parts.length + 1}`);
    partOfCell.set(c.id, id);
    const part: PartDef = { id, name: p.name || lines.join(' ') || id, symbol, x: b.x, y: b.y, w: b.w, h: b.h };
    const rot = ((Math.round(num(c.style.rotation) / 90) * 90) % 360 + 360) % 360;
    if (rot) part.rotate = rot as PartDef['rotate'];
    if (symbol === 'enclosure' || symbol === 'region') {
      if (lines.length) part.label = lines.join(' ');
    } else {
      if (p.sublabel !== undefined) {
        part.sublabel = p.sublabel;
        // the shape's text is label + sublabel; with only a sublabel it is just that
        const own = lines[lines.length - 1] === p.sublabel ? lines.slice(0, -1) : lines;
        if (own.length) part.label = own.join(' ');
      } else {
        if (lines[0]) part.label = lines[0];
        if (lines[1]) part.sublabel = lines.slice(1).join(' ');
      }
    }
    for (const k of ['caption', 'partOf', 'accent', 'description', 'inspectNote', 'open', 'level', 'standValve'] as const) if (p[k]) part[k] = p[k];
    if (p.captionAt && POS.has(p.captionAt)) part.captionAt = p.captionAt as PartDef['captionAt'];
    if (p.notes) part.notes = p.notes.split('\n').map((s) => s.trim()).filter(Boolean);
    for (const k of ['inspect', 'faults', 'standValves'] as const) if (p[k] !== undefined) part[k] = list(p[k]);
    for (const k of ['standState', 'standOnly', 'compact'] as const) if (truthy(p[k])) part[k] = true;
    if (p.heat) {
      const [sensor, cold, hot] = p.heat.trim().split(/[\s,]+/);
      if (sensor && Number.isFinite(Number(cold)) && Number.isFinite(Number(hot))) part.heat = { sensor, cold: Number(cold), hot: Number(hot) };
      else notes.push(`${id}: heat "${p.heat}" should read "SENSOR cold hot", e.g. "TC_WALL 20 1000"; ignored.`);
    }
    if (!p.symbol && symbol !== 'box') notes.push(`${id}: drawn as a ${symbol} (from its draw.io style).`);
    parts.push(part);
  }

  // edges
  const lines: LineDef[] = [];
  const mediumFor = (c: Cell): string => {
    if (c.props.medium && media.some((m) => m.id === c.props.medium)) return c.props.medium;
    const color = normHex(c.style.strokeColor) ?? '#9c9c9c';
    const near = media
      .map((m) => ({ m, d: colorDistance(m.color, color === '#000000' ? '#9c9c9c' : color) }))
      .sort((a, b) => a.d - b.d)[0];
    if (near && near.d < 60) return near.m.id;
    const dashed = c.style.dashed === '1';
    const width = num(c.style.strokeWidth, 1);
    const style: LineStyle = c.props.lineStyle && STYLE_SET.has(c.props.lineStyle) ? (c.props.lineStyle as LineStyle) : dashed ? 'dashed' : width >= 5 ? 'pipe' : width >= 3 ? 'thin-pipe' : 'solid';
    const fixed = color === '#000000' ? '#9c9c9c' : color;
    const id = c.props.medium || `line-${fixed.slice(1)}${dashed ? '-dashed' : ''}`;
    if (!media.some((m) => m.id === id)) {
      media.push({ id, name: c.props.mediumName || `Line ${fixed}${dashed ? ' (dashed)' : ''}`, kind: dashed ? 'electrical' : style === 'solid' ? 'mechanical' : 'plumbing', color: fixed, style });
      notes.push(`New medium “${id}” for ${fixed}${dashed ? ' dashed' : ''} lines: name it and set its kind in the media table.`);
    }
    return id;
  };
  const centre = (id: string | undefined): [number, number] | null => {
    const c = id ? byId.get(id) : undefined;
    if (!c?.vertex) return null;
    const b = box(c);
    return [b.x + b.w / 2, b.y + b.h / 2];
  };
  /**
   * Where an edge leaves a box toward a point: along the straight line from the centre, or for an
   * orthogonal edge from the middle of the side that faces the point. Says whether it leaves sideways.
   */
  const exit = (id: string, toward: [number, number], ortho = false): { at: [number, number]; sideways: boolean } => {
    const b = box(byId.get(id)!);
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const dx = toward[0] - cx;
    const dy = toward[1] - cy;
    const sideways = Math.abs(dx) * b.h >= Math.abs(dy) * b.w;
    if (!dx && !dy) return { at: [cx, cy], sideways };
    if (ortho) return { at: sideways ? [dx > 0 ? b.x + b.w : b.x, cy] : [cx, dy > 0 ? b.y + b.h : b.y], sideways };
    const t = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity);
    return { at: [cx + dx * t, cy + dy * t], sideways };
  };
  for (const c of cells) {
    if (!c.edge) continue;
    const [ox, oy] = offset(c);
    const shift = (p: [number, number]): [number, number] => [p[0] + ox, p[1] + oy];
    const way = c.points.map(shift);
    const sensorAt = (id: string | undefined) => sensors.find((s) => s.cell === id);
    const fromPart = c.props.from || (c.source ? partOfCell.get(c.source) : undefined);
    const toPart = c.props.to || (c.target ? partOfCell.get(c.target) : undefined);
    // an edge between a sensor and a part is the sensor's tap, not a line
    const sens = sensorAt(c.source) ?? sensorAt(c.target);
    if (sens) {
      const other = sens.cell === c.source ? c.target : c.source;
      const otherPart = other ? partOfCell.get(other) : undefined;
      if (otherPart && !sens.part) sens.part = otherPart;
      if (other && !sens.tap) {
        const near = way.length ? (sens.cell === c.source ? way[0] : way[way.length - 1]) : [sens.x, sens.y] as [number, number];
        if (byId.get(other)?.vertex) sens.tap = exit(other, near).at;
      }
      continue;
    }
    if (truthy(c.props.logical)) {
      lines.push({ ...(fromPart ? { from: fromPart } : {}), ...(toPart ? { to: toPart } : {}), medium: mediumFor(c), points: [] });
      continue;
    }
    const ortho = !!c.style.edgeStyle && /orthogonal|elbow/i.test(c.style.edgeStyle);
    let a = c.sourcePoint ? shift(c.sourcePoint) : null;
    let z = c.targetPoint ? shift(c.targetPoint) : null;
    let aSide: boolean | null = null;
    let zSide: boolean | null = null;
    if (c.source && byId.get(c.source)?.vertex) {
      const e = exit(c.source, way[0] ?? z ?? centre(c.target) ?? [0, 0], ortho);
      [a, aSide] = [e.at, e.sideways];
    }
    if (c.target && byId.get(c.target)?.vertex) {
      const e = exit(c.target, way[way.length - 1] ?? a ?? centre(c.source) ?? [0, 0], ortho);
      [z, zSide] = [e.at, e.sideways];
    }
    if (!a || !z) {
      notes.push(`An edge (${c.id}) has a loose end with no point; skipped.`);
      continue;
    }
    let pts: Array<[number, number]> = [a, ...way, z];
    // draw.io routes an orthogonal edge in right angles: a Z between two sides that face each other, else elbows
    if (ortho) {
      if (!way.length && aSide !== null && aSide === zSide && a[0] !== z[0] && a[1] !== z[1]) {
        const mid = aSide ? (a[0] + z[0]) / 2 : (a[1] + z[1]) / 2;
        pts = aSide ? [a, [mid, a[1]], [mid, z[1]], z] : [a, [a[0], mid], [z[0], mid], z];
      } else {
        const out: Array<[number, number]> = [pts[0]];
        for (let k = 1; k < pts.length; k++) {
          const [px, py] = out[out.length - 1];
          const [qx, qy] = pts[k];
          if (Math.abs(px - qx) > 0.5 && Math.abs(py - qy) > 0.5) {
            const sideways = k === 1 && aSide !== null ? aSide : Math.abs(qx - px) >= Math.abs(qy - py);
            out.push(sideways ? [qx, py] : [px, qy]);
          }
          out.push([qx, qy]);
        }
        pts = out;
      }
    }
    const line: LineDef = { ...(fromPart ? { from: fromPart } : {}), ...(toPart ? { to: toPart } : {}), medium: mediumFor(c), points: pts.map(([x, y]) => [+x.toFixed(1), +y.toFixed(1)]) };
    if (c.props.flow) line.flow = c.props.flow;
    if (truthy(c.props.standOnly)) line.standOnly = true;
    lines.push(line);
  }

  // a sensor with no part goes on the smallest part under it, else the nearest
  const top = parts.filter((p) => !p.partOf);
  for (const s of sensors) {
    if (s.part && parts.some((p) => p.id === s.part)) continue;
    const under = top.filter((p) => p.symbol !== 'region' && s.x >= p.x && s.x <= p.x + p.w && s.y >= p.y && s.y <= p.y + p.h).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    const nearest = under ?? top.filter((p) => p.symbol !== 'enclosure').sort((a, b) => Math.hypot(a.x + a.w / 2 - s.x, a.y + a.h / 2 - s.y) - Math.hypot(b.x + b.w / 2 - s.x, b.y + b.h / 2 - s.y))[0];
    if (nearest) {
      if (s.part) notes.push(`Sensor ${s.sensor} named part “${s.part}”, which is not on the page; put on ${nearest.id}.`);
      s.part = nearest.id;
    } else notes.push(`Sensor ${s.sensor} has no part to sit on.`);
  }

  // move everything so the drawing starts at (20, 20), unless the page says its size (a HotFire export)
  const sized = [num(rootCell?.props['hotfire-width']), num(rootCell?.props['hotfire-height'])];
  const xs: number[] = [];
  const ys: number[] = [];
  for (const p of parts) xs.push(p.x, p.x + p.w), ys.push(p.y, p.y + p.h);
  for (const l of lines) for (const [x, y] of l.points) xs.push(x), ys.push(y);
  for (const s of sensors) xs.push(s.x - 20, s.x + 90), ys.push(s.y - 20, s.y + 34);
  for (const t of texts) xs.push(t.x), ys.push(t.y);
  const minX = xs.length ? Math.min(...xs) : 0;
  const minY = ys.length ? Math.min(...ys) : 0;
  const keep = sized[0] > 0 && sized[1] > 0;
  const dx = keep ? 0 : 20 - minX;
  const dy = keep ? 0 : 20 - minY;
  const r = (v: number) => +v.toFixed(1);
  for (const p of parts) (p.x = r(p.x + dx)), (p.y = r(p.y + dy)), (p.w = r(p.w)), (p.h = r(p.h));
  for (const l of lines) l.points = l.points.map(([x, y]) => [r(x + dx), r(y + dy)]);
  for (const s of sensors) {
    s.x = r(s.x + dx);
    s.y = r(s.y + dy);
    if (s.tap) s.tap = [r(s.tap[0] + dx), r(s.tap[1] + dy)];
  }
  for (const t of texts) (t.x = r(t.x + dx)), (t.y = r(t.y + dy));
  const width = keep ? sized[0] : Math.ceil((xs.length ? Math.max(...xs) : 400) + dx + 20);
  const height = keep ? sized[1] : Math.ceil((ys.length ? Math.max(...ys) : 300) + dy + 20);

  // keep only the media that are used, in their order
  const usedMedia = new Set([...lines.map((l) => l.medium), ...parts.map((p) => p.accent).filter(Boolean)]);
  const schematic: SchematicDef = {
    width,
    height,
    media: media.filter((m) => usedMedia.has(m.id) || !!mediaProp),
    parts,
    lines,
    sensors: sensors.map(({ cell: _cell, ...m }) => m),
    ...(texts.length ? { texts } : {}),
  };
  return { schematic, notes, pages: pages.map((p) => p.name) };
}

// ── writing a draw.io file ───────────────────────────────────────────────────

/** draw.io looks for each symbol: close enough to recognise, with the symbol kept as a property. */
const SYMBOL_STYLE: Record<SymbolKind, string> = {
  tank: 'rounded=1;arcSize=40;',
  bottle: 'rounded=1;arcSize=45;',
  regulator: 'rounded=1;arcSize=10;',
  valve: 'shape=collate;',
  filter: 'rhombus;',
  flowmeter: 'rounded=0;',
  pump: 'ellipse;',
  turbine: 'shape=trapezoid;perimeter=trapezoidPerimeter;direction=north;',
  'heat-exchanger': 'rounded=1;arcSize=10;',
  gearbox: 'rounded=1;arcSize=10;',
  injector: 'rounded=0;',
  chamber: 'shape=hexagon;perimeter=hexagonPerimeter2;size=0.2;',
  nozzle: 'shape=trapezoid;perimeter=trapezoidPerimeter;direction=south;',
  plume: 'shape=trapezoid;perimeter=trapezoidPerimeter;direction=north;opacity=50;',
  motor: 'rounded=1;arcSize=30;',
  igniter: 'rounded=0;',
  loadcell: 'rounded=0;',
  mount: 'rounded=0;fillStyle=hatch;',
  box: 'rounded=1;arcSize=12;',
  enclosure: 'rounded=1;arcSize=4;dashed=1;fillColor=none;container=0;verticalAlign=top;align=left;spacingLeft=10;',
  region: 'rounded=0;fillColor=none;strokeColor=none;',
  junction: 'ellipse;fillColor=#cfcfcf;strokeColor=none;',
};

const LINE_WIDTH: Record<LineStyle, number> = { pipe: 6, 'thin-pipe': 3, band: 12, dashed: 2, dotted: 1.5, solid: 2 };

/** One drawing as an uncompressed draw.io file that imports back exactly. */
export function exportDrawio(def: SchematicDef, title = 'Schematic', tagOf: (channel: string) => string = (c) => c): string {
  let next = 2;
  const cellId = new Map<string, string>();
  const out: string[] = [];
  const attrs = (o: Record<string, string | undefined>) =>
    Object.entries(o)
      .filter((e): e is [string, string] => e[1] !== undefined && e[1] !== '')
      .map(([k, v]) => ` ${k}="${encodeAttr(v)}"`)
      .join('');
  const medium = new Map(def.media.map((m) => [m.id, m]));

  const partCells: string[] = [];
  // in the spec's order (enclosures have no fill, so the parts inside them still show)
  for (const p of def.parts) {
    const id = `p${next++}`;
    cellId.set(p.id, id);
    const label = p.symbol === 'enclosure' || p.symbol === 'region' ? p.label ?? '' : [p.label, p.sublabel].filter((x) => x !== undefined && x !== '').join('\n');
    const accent = p.accent ? medium.get(p.accent)?.color : undefined;
    const style = `${SYMBOL_STYLE[p.symbol]}whiteSpace=wrap;html=0;${p.rotate ? `rotation=${p.rotate};` : ''}${accent ? `strokeColor=${accent};` : ''}`;
    const props: Record<string, string | undefined> = {
      label,
      part: p.id,
      name: p.name,
      symbol: p.symbol,
      sublabel: p.sublabel,
      caption: p.caption,
      captionAt: p.captionAt,
      partOf: p.partOf,
      accent: p.accent,
      description: p.description,
      notes: p.notes?.join('\n'),
      inspect: p.inspect?.join(','),
      inspectNote: p.inspectNote,
      faults: p.faults?.join(','),
      heat: p.heat ? `${p.heat.sensor} ${p.heat.cold} ${p.heat.hot}` : undefined,
      open: p.open,
      level: p.level,
      standValve: p.standValve,
      standValves: p.standValves?.join(','),
      standState: p.standState ? '1' : undefined,
      standOnly: p.standOnly ? '1' : undefined,
      compact: p.compact ? '1' : undefined,
    };
    // an empty inspect list is meaningful (show nothing): keep it
    if (p.inspect && !p.inspect.length) props.inspect = ' ';
    partCells.push(`<object${attrs(props)} id="${id}"><mxCell style="${encodeAttr(style)}" vertex="1" parent="1"><mxGeometry x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" as="geometry"/></mxCell></object>`);
  }
  for (const l of def.lines) {
    const id = `l${next++}`;
    const m = medium.get(l.medium);
    const look = m ? `strokeColor=${m.color};strokeWidth=${LINE_WIDTH[m.style]};${m.style === 'dashed' ? 'dashed=1;' : m.style === 'dotted' ? 'dashed=1;dashPattern=1 3;' : ''}opacity=${m.style === 'band' ? 40 : 100};` : '';
    const props = { label: '', medium: l.medium, from: l.from, to: l.to, flow: l.flow, standOnly: l.standOnly ? '1' : undefined, logical: l.points.length < 2 ? '1' : undefined };
    if (l.points.length < 2) {
      // a connection that is not drawn: a faint edge between the two parts, so it can be seen and edited
      const s = l.from ? cellId.get(l.from) : undefined;
      const t = l.to ? cellId.get(l.to) : undefined;
      out.push(`<object${attrs(props)} id="${id}"><mxCell style="endArrow=none;html=0;${look}opacity=25;dashed=1;" edge="1" parent="1"${s ? ` source="${s}"` : ''}${t ? ` target="${t}"` : ''}><mxGeometry relative="1" as="geometry"/></mxCell></object>`);
      continue;
    }
    const [a, ...rest] = l.points;
    const z = rest.pop()!;
    const way = rest.length ? `<Array as="points">${rest.map(([x, y]) => `<mxPoint x="${x}" y="${y}"/>`).join('')}</Array>` : '';
    out.push(`<object${attrs(props)} id="${id}"><mxCell style="endArrow=none;html=0;rounded=0;${look}" edge="1" parent="1"><mxGeometry relative="1" as="geometry"><mxPoint x="${a[0]}" y="${a[1]}" as="sourcePoint"/><mxPoint x="${z[0]}" y="${z[1]}" as="targetPoint"/>${way}</mxGeometry></mxCell></object>`);
  }
  const sensorCells: string[] = [];
  for (const s of def.sensors) {
    const id = `s${next++}`;
    const tag = tagOf(s.sensor);
    const props = {
      label: (s.label ?? [tag]).join('\n'),
      customLabel: s.label ? '1' : undefined,
      sensor: s.sensor,
      also: s.also,
      part: s.part,
      value: s.value,
      rms: s.rms ? '1' : undefined,
      states: s.states?.join(','),
      heat: s.heat ? `${s.heat.cold} ${s.heat.hot}` : undefined,
      tap: s.tap ? `${s.tap[0]},${s.tap[1]}` : undefined,
    };
    sensorCells.push(`<object${attrs(props)} id="${id}"><mxCell style="ellipse;whiteSpace=wrap;html=0;fontSize=8;fontStyle=1;aspect=fixed;" vertex="1" parent="1"><mxGeometry x="${s.x - 17}" y="${s.y - 17}" width="34" height="34" as="geometry"/></mxCell></object>`);
  }
  const textCells = (def.texts ?? []).map((t) => {
    const w = Math.max(40, t.text.length * 7 + 10);
    const x = t.anchor === 'start' ? t.x : t.anchor === 'end' ? t.x - w : t.x - w / 2;
    const align = t.anchor === 'start' ? 'left' : t.anchor === 'end' ? 'right' : 'center';
    return `<object${attrs({ label: t.text, size: t.size })} id="t${next++}"><mxCell style="text;html=0;align=${align};verticalAlign=middle;fontSize=${t.size === 'small' ? 10 : 12};" vertex="1" parent="1"><mxGeometry x="${x}" y="${t.y - 14}" width="${w}" height="20" as="geometry"/></mxCell></object>`;
  });
  const root = `<object label="" id="0"${attrs({ 'hotfire-media': JSON.stringify(def.media), 'hotfire-width': String(def.width), 'hotfire-height': String(def.height) })}><mxCell/></object>`;
  const model = `<mxGraphModel dx="${def.width}" dy="${def.height}" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${def.width}" pageHeight="${def.height}" math="0" shadow="0"><root>${root}<mxCell id="1" parent="0"/>${[...partCells, ...out, ...sensorCells, ...textCells].join('')}</root></mxGraphModel>`;
  return `<mxfile host="HotFire" type="device"><diagram name="${encodeAttr(title)}" id="hotfire">${model}</diagram></mxfile>\n`;
}
