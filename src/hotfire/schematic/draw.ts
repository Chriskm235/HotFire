/**
 * Draws an engine spec's schematic as SVG markup: every part from the symbol library, every line
 * with its medium's colour and style, every sensor bubble with a place for its live value.
 *
 * Pure string building, so it runs in Node for the tests. The live view (../schematic.ts) and the
 * editor (editor.ts) put the markup on screen and find its pieces by data attributes:
 *   g.comp[data-comp]     a part (data-comp = the part it opens; data-part = the shape's own id)
 *   g.line[data-line]     a line (its index); its path.flow moves at the line's speed
 *   g.sensor[data-ch]     a sensor bubble (channel id); text#sv-<channel> its live value
 *   [data-glow], [data-level], [data-open], g.svalve[data-valve]   heat, plume, valve and stand-valve state
 */
import type { LineStyle, PartDef, SchematicDef, SensorMarkDef, SymbolKind } from '../../shared/spec/types';

export const SENSOR_R = 17;

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const n = (v: number) => +v.toFixed(2);

/** Symbols drawn as part of the engine (darker fill, light labels, glow follows their outline). */
const ENGINE: ReadonlySet<SymbolKind> = new Set(['chamber', 'nozzle', 'motor']);

/** The outline path of a symbol in its box, for the shapes that glow along their outline. */
export function outline(symbol: SymbolKind, x: number, y: number, w: number, h: number): string | null {
  switch (symbol) {
    case 'chamber':
      return `M${n(x)},${n(y)} H${n(x + 0.78 * w)} L${n(x + w)},${n(y + 0.35 * h)} V${n(y + 0.65 * h)} L${n(x + 0.78 * w)},${n(y + h)} H${n(x)} Z`;
    case 'nozzle':
      return `M${n(x)},${n(y + 0.41 * h)} L${n(x + w)},${n(y)} V${n(y + h)} L${n(x)},${n(y + 0.59 * h)} Z`;
    case 'plume':
      return `M${n(x)},${n(y)} L${n(x + w)},${n(y + 0.38 * h)} V${n(y + 0.62 * h)} L${n(x)},${n(y + h)} Z`;
    case 'motor': {
      const r = Math.min(h / 2, w * 0.12);
      return `M${n(x + r)},${n(y)} H${n(x + w)} V${n(y + h)} H${n(x + r)} Q${n(x)},${n(y + h)} ${n(x)},${n(y + h / 2)} Q${n(x)},${n(y)} ${n(x + r)},${n(y)} Z`;
    }
    default:
      return null;
  }
}

/** The symbol's shapes in its (unrotated) box. */
function symbolBody(p: PartDef): string {
  const { x, y, w, h } = p;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rect = (cls: string, rx: number) => `<rect class="${cls}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="${n(rx)}"/>`;
  switch (p.symbol) {
    case 'tank':
      return rect('vessel', Math.min(w, h) * 0.4);
    case 'bottle':
      return rect('vessel', Math.min(w, h) * 0.43);
    case 'regulator':
      return `${rect('box', 4)}<path class="reg-sym" d="M${n(x + 0.2 * w)},${n(y + 0.8 * h)} L${n(x + 0.8 * w)},${n(y + 0.2 * h)} M${n(x + 0.8 * w)},${n(y + 0.2 * h)} h${n(-0.23 * w)} M${n(x + 0.8 * w)},${n(y + 0.2 * h)} v${n(0.23 * h)}"/>`;
    case 'valve':
      return `<path class="bowtie" data-open="${esc(p.id)}" d="M${n(x)},${n(y)} L${n(cx)},${n(cy)} L${n(x)},${n(y + h)} Z M${n(x + w)},${n(y)} L${n(cx)},${n(cy)} L${n(x + w)},${n(y + h)} Z"/>`;
    case 'filter':
      return `<path class="filter" d="M${n(cx)},${n(y)} L${n(x + w)},${n(cy)} L${n(cx)},${n(y + h)} L${n(x)},${n(cy)} Z M${n(x + w / 4)},${n(y + h / 4)} L${n(x + 0.75 * w)},${n(y + 0.75 * h)}"/>`;
    case 'flowmeter':
      return `${rect('meter', 3)}<path class="meter-sym" d="M${n(x + 4)},${n(cy)} h${n(w - 8)} M${n(cx)},${n(y + 3)} v${n(h - 6)}"/>`;
    case 'pump': {
      const r = Math.min(w, h) / 2;
      return `<circle class="box" cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}"/><path class="pump-sym" d="M${n(cx - 0.5 * r)},${n(cy - 0.6 * r)} L${n(cx + 0.7 * r)},${n(cy)} L${n(cx - 0.5 * r)},${n(cy + 0.6 * r)} Z"/>`;
    }
    case 'turbine': {
      // a turbine: a trapezoid widening from its inlet (left) to its exhaust, with its blade rows
      const blades = [0.3, 0.5, 0.7].map((f) => `M${n(x + f * w)},${n(y + (0.25 - 0.25 * f) * h + 3)} V${n(y + h - (0.25 - 0.25 * f) * h - 3)}`).join(' ');
      return `<path class="box" d="M${n(x)},${n(y + 0.25 * h)} L${n(x + w)},${n(y)} V${n(y + h)} L${n(x)},${n(y + 0.75 * h)} Z"/><path class="meter-sym" d="${blades}"/>`;
    }
    case 'heat-exchanger': {
      // a heat exchanger (a cooling jacket): a box with the coolant's coil through it
      const k = 5;
      const pts = Array.from({ length: k * 2 + 1 }, (_, i) => `${i ? 'L' : 'M'}${n(x + (w * i) / (k * 2))},${n(i === 0 || i === k * 2 ? cy : i % 2 ? y + 0.2 * h : y + 0.8 * h)}`).join(' ');
      return `${rect('box', 4)}<path class="meter-sym" d="${pts}"/>`;
    }
    case 'gearbox': {
      // a gearbox: two meshing gears
      const r = Math.min(w / 4.4, h / 2.6);
      return `${rect('box', 4)}<circle class="meter-sym" cx="${n(cx - 1.05 * r)}" cy="${n(cy)}" r="${n(r)}"/><circle class="meter-sym" cx="${n(cx + 1.05 * r)}" cy="${n(cy)}" r="${n(r)}"/>`;
    }
    case 'injector':
      return rect('injector', 3);
    case 'chamber':
    case 'nozzle':
    case 'motor': {
      const grain = p.symbol === 'motor' ? `<path class="grain" d="M${n(x + w * 0.14)},${n(y + h * 0.22)} H${n(x + w * 0.96)} V${n(y + h * 0.78)} H${n(x + w * 0.14)} Z M${n(x + w * 0.14)},${n(cy)} H${n(x + w * 0.96)}"/>` : '';
      return `<path class="engine" d="${outline(p.symbol, x, y, w, h)}"/>${grain}`;
    }
    case 'plume':
      return `<path class="plume" data-level="${esc(p.id)}" d="${outline('plume', x, y, w, h)}"/>`;
    case 'igniter':
      return `${rect('box', 3)}<path class="spark" d="M${n(x + 0.2 * w)},${n(cy)} l${n(0.15 * w)},${n(-0.3 * h)} l${n(0.15 * w)},${n(0.6 * h)} l${n(0.15 * w)},${n(-0.6 * h)} l${n(0.15 * w)},${n(0.3 * h)}"/>`;
    case 'loadcell':
      return rect('box', 3);
    case 'mount':
      return `<rect class="ground" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"/>`;
    case 'enclosure':
      return `<rect class="cell-wall" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="14"/>`;
    case 'region':
      return `<rect class="hit" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"/>`;
    case 'junction':
      return `<circle class="tap-dot" cx="${n(cx)}" cy="${n(cy)}" r="${n(Math.min(w, h) / 2)}"/>`;
    case 'box':
    default:
      return rect('box', 6);
  }
}

/** The part's box after rotation (90° and 270° swap width and height about the centre). */
export function boundsOf(p: Pick<PartDef, 'x' | 'y' | 'w' | 'h' | 'rotate'>): { x: number; y: number; w: number; h: number } {
  if (p.rotate === 90 || p.rotate === 270) {
    const cx = p.x + p.w / 2;
    const cy = p.y + p.h / 2;
    return { x: cx - p.h / 2, y: cy - p.w / 2, w: p.h, h: p.w };
  }
  return { x: p.x, y: p.y, w: p.w, h: p.h };
}

function text(x: number, y: number, t: string, cls: string, anchor = 'middle'): string {
  return `<text class="${cls}" x="${n(x)}" y="${n(y)}" text-anchor="${anchor}">${esc(t)}</text>`;
}

/** One part: symbol, glow, labels, caption, stand-valve tag. */
export function partSvg(def: SchematicDef, p: PartDef): string {
  const owner = p.partOf ? def.parts.find((q) => q.id === p.partOf) : null;
  const root = owner ?? p;
  const accent = p.accent ? def.media.find((m) => m.id === p.accent)?.color ?? null : null;
  const cx = p.x + p.w / 2;
  const cy = p.y + p.h / 2;
  const turn = p.rotate ? ` transform="rotate(${p.rotate} ${n(cx)} ${n(cy)})"` : '';
  let body = symbolBody(p);
  if (p.heat) {
    const path = outline(p.symbol, p.x + 2, p.y + 2, p.w - 4, p.h - 4);
    body += path
      ? `<path class="glow" data-glow="${esc(p.id)}" d="${path}"/>`
      : `<rect class="glow" data-glow="${esc(p.id)}" x="${n(p.x + 2)}" y="${n(p.y + 2)}" width="${n(p.w - 4)}" height="${n(p.h - 4)}" rx="${n(Math.min(p.w, p.h) * 0.3)}"/>`;
  }
  let labels = '';
  const onEngine = ENGINE.has(p.symbol);
  if (p.symbol === 'enclosure') {
    if (p.label) labels += text(p.x + 15, p.y + 20, p.label, 'c-label caps', 'start');
  } else if (p.label && p.sublabel) {
    labels += text(cx, cy - (onEngine ? 4 : 2), p.label, onEngine ? 'c-label on-engine' : 'v-big') + text(cx, cy + (onEngine ? 10 : 14), p.sublabel, onEngine ? 'c-label on-engine' : 'v-small');
  } else if (p.label || p.sublabel) {
    labels += text(cx, cy + 4, (p.label || p.sublabel)!, onEngine ? 'c-label on-engine' : p.label ? 'v-big' : 'v-small');
  }
  const b = boundsOf(p);
  const caption = p.caption ?? (p.standValve && p.symbol === 'valve' ? p.standValve : undefined);
  const capCls = p.standValve && p.symbol === 'valve' && !p.caption ? 'v-tag' : 'c-label';
  if (caption) {
    const at = p.captionAt ?? 'below';
    const tag = capCls === 'v-tag';
    labels +=
      at === 'above' ? text(b.x + b.w / 2, b.y - (tag ? 5 : 9), caption, capCls)
      : at === 'left' ? text(b.x - 6, b.y + b.h / 2 + 4, caption, capCls, 'end')
      : at === 'right' ? text(b.x + b.w + 6, b.y + b.h / 2 + 4, caption, capCls, 'start')
      : text(b.x + b.w / 2, b.y + b.h + (tag ? 11 : 17), caption, capCls);
  }
  // a stand valve or pump that is not drawn as a valve shows its tag and state in words
  if (p.standValve && p.symbol !== 'valve') {
    const yy = b.y + b.h + (caption && (p.captionAt ?? 'below') === 'below' ? 33 : 13);
    labels += `<text class="v-tag stand-only" x="${n(cx)}" y="${n(yy)}" text-anchor="middle">${esc(p.standValve)} <tspan class="v-state">—</tspan></text>`;
  }
  const cls = ['comp', p.standOnly || owner?.standOnly ? 'stand-only' : '', p.standValve ? 'svalve' : ''].filter(Boolean).join(' ');
  const sv = p.standValve ? ` data-valve="${esc(p.standValve)}"` : '';
  return `<g class="${cls}" data-comp="${esc(root.id)}" data-part="${esc(p.id)}"${sv} tabindex="0" role="button" aria-label="${esc(root.name)}: open inspector"><title>${esc(p.standValve ?? root.name)}</title><g${turn}${accent ? ` class="accented" style="--ac:${accent}"` : ''}>${body}</g>${labels}</g>`;
}

/** Line looks by style: [pipe width, pipe opacity, pipe dashes, flow width, flow dashes] (flow width 0 = never animates). */
export const LINE_LOOK: Record<LineStyle, { pipe: number; opacity: number; pipeDash?: string; flow: number; dash: string }> = {
  pipe: { pipe: 7, opacity: 0.35, flow: 3, dash: '8 12' },
  'thin-pipe': { pipe: 4, opacity: 0.35, flow: 2, dash: '6 14' },
  band: { pipe: 14, opacity: 0.2, flow: 6, dash: '10 10' },
  dashed: { pipe: 2, opacity: 0.5, pipeDash: '12 8', flow: 2, dash: '12 8' },
  dotted: { pipe: 1.5, opacity: 0.4, pipeDash: '2 4', flow: 2, dash: '2 8' },
  solid: { pipe: 2, opacity: 0.8, flow: 0, dash: '' },
};

export const pathOf = (points: Array<[number, number]>) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${n(x)},${n(y)}`).join(' ');

/** A line's two strokes: the faint pipe, and the dashes that move with the flow. */
export function strokes(color: string, style: LineStyle, d: string, flowAttr = ''): string {
  const look = LINE_LOOK[style];
  const pipe = `<path class="pipe" d="${d}" style="stroke:${color};stroke-width:${look.pipe};opacity:${look.opacity}${look.pipeDash ? `;stroke-dasharray:${look.pipeDash}` : ''}"/>`;
  const flow = look.flow ? `<path class="flow"${flowAttr} d="${d}" style="stroke:${color};stroke-width:${look.flow};stroke-dasharray:${look.dash}"/>` : '';
  return pipe + flow;
}

function lineSvg(def: SchematicDef, i: number): string {
  const l = def.lines[i];
  if (l.points.length < 2) return '';
  const m = def.media.find((x) => x.id === l.medium);
  if (!m) return '';
  const ends = `${l.from ? ` data-from="${esc(rootOfPart(def, l.from))}"` : ''}${l.to ? ` data-to="${esc(rootOfPart(def, l.to))}"` : ''}`;
  return `<g class="line${l.standOnly ? ' stand-only' : ''}" data-line="${i}"${ends}>${strokes(m.color, m.style, pathOf(l.points), ` data-flow="${i}"`)}</g>`;
}

const rootOfPart = (def: SchematicDef, id: string) => def.parts.find((p) => p.id === id)?.partOf ?? id;

/** The bubble's text: the label lines, or the tag split at its first '-'. */
export function bubbleLabel(m: SensorMarkDef, tag: string): string[] {
  if (m.label) return m.label;
  const k = tag.indexOf('-');
  return k > 0 ? [tag.slice(0, k), tag.slice(k + 1)] : [tag];
}

export function sensorSvg(def: SchematicDef, m: SensorMarkDef, tag: string, index?: number): string {
  const R = SENSOR_R;
  const [a, b] = bubbleLabel(m, tag);
  const t = b !== undefined
    ? `<text class="s-tag" x="${n(m.x)}" y="${n(m.y - 2)}">${esc(a)}</text><text class="s-tag" x="${n(m.x)}" y="${n(m.y + 8)}">${esc(b)}</text>`
    : `<text class="s-tag big" x="${n(m.x)}" y="${n(m.y + 4)}">${esc(a)}</text>`;
  let stem = '';
  if (m.tap) {
    const [tx, ty] = m.tap;
    const dx = tx - m.x;
    const dy = ty - m.y;
    const d = Math.hypot(dx, dy) || 1;
    stem = `<line class="stem" x1="${n(m.x + (dx / d) * R)}" y1="${n(m.y + (dy / d) * R)}" x2="${n(tx)}" y2="${n(ty)}"/>`;
  }
  const pos = m.value ?? 'right';
  const [vx, vy, anchor] =
    pos === 'right' ? [m.x + R + 5, m.y + 4, 'start'] : pos === 'left' ? [m.x - R - 5, m.y + 4, 'end'] : pos === 'above' ? [m.x, m.y - R - 6, 'middle'] : [m.x, m.y + R + 14, 'middle'];
  const heat = m.heat ? `<circle class="glow s-heat" data-heat="${esc(m.sensor)}" cx="${n(m.x)}" cy="${n(m.y)}" r="${R - 1.5}"/>` : '';
  const root = rootOfPart(def, m.part);
  const name = def.parts.find((p) => p.id === root)?.name ?? root;
  return `${stem}<g class="sensor" data-comp="${esc(root)}" data-ch="${esc(m.sensor)}"${index === undefined ? '' : ` data-mark="${index}"`} tabindex="0" role="button" aria-label="Sensor ${esc(tag)}"><title>${esc(tag)}: click for the ${esc(name)} inspector</title><circle cx="${n(m.x)}" cy="${n(m.y)}" r="${R}"/>${heat}${t}</g><text class="s-val" id="sv-${esc(m.sensor)}" x="${n(vx)}" y="${n(vy)}" text-anchor="${anchor}">—</text>`;
}

const DEFS = `<defs>
    <linearGradient id="plume-grad" x1="0" x2="1"><stop offset="0" stop-color="#e24d8b" stop-opacity="0.75"/><stop offset="1" stop-color="#e24d8b" stop-opacity="0.1"/></linearGradient>
    <radialGradient id="glow-grad"><stop offset="0" stop-color="#ffb15e"/><stop offset="1" stop-color="#e76624"/></radialGradient>
    <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="#6f6f6f" stroke-width="1.5"/></pattern>
  </defs>`;

/**
 * The whole drawing (without the outer <svg>). `tagOf` gives a channel's display tag.
 * Order: enclosures at the back, then lines, parts, sensor bubbles and free text on top.
 */
export function schematicSvg(def: SchematicDef, tagOf: (channel: string) => string): string {
  const back = def.parts.filter((p) => p.symbol === 'enclosure');
  const front = def.parts.filter((p) => p.symbol !== 'enclosure');
  return [
    DEFS,
    ...back.map((p) => partSvg(def, p)),
    ...def.lines.map((_, i) => lineSvg(def, i)),
    ...front.map((p) => partSvg(def, p)),
    ...def.sensors.map((m, i) => sensorSvg(def, m, tagOf(m.sensor), i)),
    ...(def.texts ?? []).map((t, i) => text(t.x, t.y, t.text, t.size === 'small' ? 'v-small' : t.size === 'caps' ? 'c-label caps' : 'c-label', t.anchor ?? 'middle').replace('<text ', `<text data-text="${i}" `)),
  ].join('\n');
}

/** Legend entries: one per medium that a drawn line uses, then the sensor bubble. */
export function legendHtml(def: SchematicDef): string {
  const used = new Set(def.lines.filter((l) => l.points.length >= 2).map((l) => l.medium));
  return (
    def.media
      .filter((m) => used.has(m.id))
      .map((m) => `<span class="lg-item"><svg width="34" height="14" aria-hidden="true">${strokes(m.color, m.style, 'M2,7 H32').replace('class="flow"', 'class="flow still"')}</svg>${esc(m.name)}</span>`)
      .join('') + '<span class="lg-item"><svg width="16" height="16" aria-hidden="true"><circle class="lg-bubble" cx="8" cy="8" r="6.5"/></svg>Sensor (live value beside it)</span>'
  );
}
