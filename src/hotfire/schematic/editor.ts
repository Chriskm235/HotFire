/**
 * The schematic editor, in the Edit tab: draws the draft spec's schematic and edits it
 * in place. Parts come from the symbol palette and are moved and resized on a 10-unit grid; lines
 * are drawn point by point from one part to another in a medium; sensor bubbles are placed on the
 * part they measure; every field of the selected item is in the properties panel. A drawing can
 * be imported from draw.io (diagrams.net) or exported to it.
 *
 * The editor changes `draft.schematic` and tells its host, which re-runs the spec checks; it never
 * applies anything itself.
 */
import { LINE_STYLES, SYMBOLS, type EngineSpec, type LineDef, type MediumDef, type PartDef, type SchematicDef, type SensorMarkDef, type SymbolKind } from '../../shared/spec/types';
import { standTags } from '../../shared/spec/schematic';
import { boundsOf, schematicSvg, SENSOR_R } from './draw';
import { exportDrawio, importDrawio } from './drawio';
import { help } from '../../shared/help';

export interface EditorHost {
  /** The draft spec the editor works on (it may be replaced between mounts). */
  draft: () => EngineSpec;
  /** The drawing changed: re-run the checks. */
  changed: () => void;
}

type Tool = 'select' | 'line' | 'sensor' | 'text';
type Sel = { kind: 'part'; id: string } | { kind: 'line'; i: number } | { kind: 'sensor'; i: number } | { kind: 'text'; i: number } | null;
type Pt = [number, number];

const GRID = 10;
const snap = (v: number) => Math.round(v / GRID) * GRID;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Size of a new part, by symbol. */
const NEW_SIZE: Record<SymbolKind, [number, number]> = {
  tank: [60, 100], bottle: [60, 110], regulator: [30, 30], valve: [36, 24], filter: [24, 24], flowmeter: [26, 18], pump: [40, 40],
  turbine: [50, 44], 'heat-exchanger': [90, 30], gearbox: [44, 30],
  injector: [14, 80], chamber: [100, 80], nozzle: [80, 80], plume: [160, 80], motor: [300, 80], igniter: [50, 28], loadcell: [40, 40],
  mount: [24, 100], box: [120, 44], enclosure: [300, 200], region: [80, 60], junction: [8, 8],
};

const SYMBOL_NAME: Record<SymbolKind, string> = {
  tank: 'Tank', bottle: 'Gas bottle', regulator: 'Regulator', valve: 'Valve', filter: 'Filter', flowmeter: 'Flowmeter', pump: 'Pump',
  turbine: 'Turbine', 'heat-exchanger': 'Heat exchanger', gearbox: 'Gearbox',
  injector: 'Injector', chamber: 'Chamber', nozzle: 'Nozzle', plume: 'Plume', motor: 'Solid motor', igniter: 'Igniter', loadcell: 'Load cell',
  mount: 'Mount / wall', box: 'Box', enclosure: 'Enclosure', region: 'Click region', junction: 'Junction',
};

/** The media a new drawing starts with. */
export const DEFAULT_MEDIA: MediumDef[] = [
  { id: 'fluid', name: 'Propellant', kind: 'plumbing', color: '#338ced', style: 'pipe' },
  { id: 'gas', name: 'Pressurant gas', kind: 'plumbing', color: '#9887ef', style: 'thin-pipe' },
  { id: 'power', name: 'Electrical power', kind: 'electrical', color: '#d28e05', style: 'dashed' },
  { id: 'signal', name: 'Sensor signals & data', kind: 'signal', color: '#00a888', style: 'dotted', flow: '1' },
  { id: 'mech', name: 'Mechanical link / load path', kind: 'mechanical', color: '#9c9c9c', style: 'solid' },
];

/** A tiny symbol preview for the palette. */
function paletteIcon(symbol: SymbolKind): string {
  const [w, h] = NEW_SIZE[symbol];
  const k = Math.min(28 / w, 22 / h, 1);
  const p: PartDef = { id: 'icon', name: '', symbol, x: 0, y: 0, w: w * k, h: h * k };
  const def: SchematicDef = { width: 30, height: 24, media: [], parts: [p], lines: [], sensors: [] };
  const body = schematicSvg(def, (c) => c).replace(/<defs>[\s\S]*?<\/defs>/, '');
  return `<svg class="schem se-icon" viewBox="${-(30 - w * k) / 2} ${-(24 - h * k) / 2} 30 24" aria-hidden="true">${body}</svg>`;
}

export class SchematicEditor {
  private root: HTMLElement | null = null;
  private svg: SVGSVGElement | null = null;
  private tool: Tool = 'select';
  private sel: Sel = null;
  private medium = '';
  private sensorPick = '';
  private undo: string[] = [];
  private redo: string[] = [];
  private lastKey = '';
  /** A line being drawn. */
  private drawing: { from?: string; points: Pt[] } | null = null;
  private hover: Pt | null = null;
  private drag: { start: Pt; orig: string; what: string; moved: boolean } | null = null;
  private notes: string[] = [];
  private raf = 0;
  /** The draft last mounted: a new one (discarded edits, an import) starts a fresh history. */
  private lastDraft: EngineSpec | null = null;

  constructor(private readonly host: EditorHost) {}

  private get def(): SchematicDef | undefined {
    return this.host.draft().schematic;
  }

  /** (Re)build the editor in `el`, e.g. after the spec tab re-renders. */
  mount(el: HTMLElement): void {
    this.root = el;
    if (this.host.draft() !== this.lastDraft) {
      this.lastDraft = this.host.draft();
      this.undo = [];
      this.redo = [];
      this.sel = null;
      this.notes = [];
      this.drawing = null;
    }
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('input', (e) => this.onInput(e));
    el.addEventListener('change', (e) => this.onChange(e));
    el.addEventListener('keydown', (e) => this.onKey(e));
    this.renderAll();
  }

  // ── rendering ────────────────────────────────────────────────────────────
  private renderAll(): void {
    const el = this.root;
    if (!el) return;
    const def = this.def;
    const counts = def ? `· ${def.parts.length} parts, ${def.lines.length} lines, ${def.sensors.length} sensors` : '· none yet';
    el.innerHTML = `
      <div class="spec-title">
        <h2>Schematic <span class="muted">${counts}</span> ${help("The drawing on the Schematic tab: parts from a symbol library, lines that say how parts connect (plumbing, electrical, signal or mechanical, each with its own colour and line style), and a bubble for each sensor on the part it measures. Formulas make it live: a line's speed, a valve's open state, a plume's brightness. It is saved in the same bundle file as the rest of the spec.")}</h2>
        <div class="inline-row">
          <button type="button" data-sact="drawio-open" title="Read a .drawio or .xml file from draw.io (diagrams.net)">Import draw.io…</button><input type="file" accept=".drawio,.xml,application/xml,text/xml" data-sact="drawio" hidden />
          ${def ? '<button type="button" data-sact="drawio-export" title="Download this drawing as a .drawio file, with every field kept as draw.io properties">Export draw.io</button>' : ''}
          ${def ? `<button type="button" data-sact="undo" title="Undo (Ctrl+Z)"${this.undo.length ? '' : ' disabled'}>↶ Undo</button><button type="button" data-sact="redo" title="Redo (Ctrl+Y)"${this.redo.length ? '' : ' disabled'}>↷ Redo</button>` : ''}
        </div>
      </div>
      ${this.notes.length ? `<div class="spec-status note se-notes"><b>Imported from draw.io.</b> Check these:<ul>${this.notes.slice(0, 10).map((n) => `<li>${esc(n)}</li>`).join('')}${this.notes.length > 10 ? `<li>… and ${this.notes.length - 10} more</li>` : ''}</ul></div>` : ''}
      ${def ? this.workspace(def) : `<div class="se-empty"><p class="muted">No drawing yet.</p><div class="inline-row"><button type="button" class="primary" data-sact="blank">Start a drawing</button><button type="button" data-sact="drawio-open">Import from draw.io…</button></div></div>`}`;
    this.svg = el.querySelector('svg.se-svg');
    if (this.svg) {
      this.svg.addEventListener('pointerdown', (e) => this.onDown(e));
      this.svg.addEventListener('pointermove', (e) => this.onMove(e));
      this.svg.addEventListener('pointerup', (e) => this.onUp(e));
      this.svg.addEventListener('dblclick', (e) => this.onDouble(e));
      this.drawCanvas();
    }
  }

  private workspace(def: SchematicDef): string {
    if (!def.media.some((m) => m.id === this.medium)) this.medium = def.media[0]?.id ?? '';
    const channels = this.channelIds();
    if (!channels.includes(this.sensorPick)) this.sensorPick = this.unplaced()[0] ?? channels[0] ?? '';
    const tool = (t: Tool, label: string, key: string, title: string) => `<button type="button" class="se-tool${this.tool === t ? ' on' : ''}" data-sact="tool" data-tool="${t}" aria-pressed="${this.tool === t}" title="${esc(title)} (${key})">${label}</button>`;
    const unplaced = new Set(this.unplaced());
    return `
      <div class="se-grid">
        <div class="se-side">
          <div class="se-tools" role="toolbar" aria-label="Drawing tools">
            ${tool('select', '⬚ Select', 'V', 'Select, move and resize; drag a line’s points; double-click a line to add a point')}
            ${tool('line', '╱ Line', 'L', 'Click a part, click the bends, click the part it goes to; double-click or Enter for an open end; Shift for any angle')}
            ${tool('sensor', '◯ Sensor', 'S', 'Click where the sensor’s bubble goes, on or beside its part')}
            ${tool('text', 'T Text', 'T', 'Click to place free text')}
            ${help('<b>Select</b> (V): click to select; drag to move (10-unit grid); drag the corner handle to resize; drag a line’s points, double-click a segment to add one, a point to remove it. Delete removes, arrows nudge, Ctrl+Z undoes.<br><b>Line</b> (L): click a part (or anywhere) to start a line in the chosen medium, click the bends, click the part it goes to; double-click or Enter leaves the end open, Shift draws any angle, Esc cancels.<br><b>Sensor</b> (S): click to place the chosen sensor’s bubble. It goes on the part under it, or the nearest one, with a stem to that part.<br><b>Text</b> (T): click where the text goes.', 'How to draw')}
          </div>
          <label class="se-pick">Line medium <select data-sact="medium">${def.media.map((m) => `<option value="${esc(m.id)}"${m.id === this.medium ? ' selected' : ''}>${esc(m.name || m.id)}</option>`).join('')}</select></label>
          <label class="se-pick">Sensor <select data-sact="sensor-pick">${channels.map((c) => `<option value="${esc(c)}"${c === this.sensorPick ? ' selected' : ''}>${esc(c)}${unplaced.has(c) ? ' · not drawn' : ''}</option>`).join('')}</select></label>
          <h3>Add a part</h3>
          <div class="se-palette">${SYMBOLS.map((s) => `<button type="button" data-sact="add-part" data-symbol="${s}" title="Add a ${SYMBOL_NAME[s].toLowerCase()}">${paletteIcon(s)}<span>${SYMBOL_NAME[s]}</span></button>`).join('')}</div>
        </div>
        <div class="se-canvas" tabindex="0" aria-label="Schematic canvas. Delete removes the selection, arrows nudge it, Ctrl+Z undoes.">
          <svg class="schem se-svg tool-${this.tool}" viewBox="-10 -10 ${def.width + 20} ${def.height + 20}" style="max-width:${Math.round((def.width + 20) * 1.25)}px" role="application" aria-label="Schematic editor"></svg>
          <p class="muted se-hint">${this.hint()}</p>
        </div>
        <aside class="se-props" aria-label="Properties">${this.props(def)}</aside>
      </div>
      <details class="se-media"${def.media.length ? '' : ' open'}>
        <summary>Media <span class="muted">· ${def.media.length}</span> ${help('What lines carry, each with its colour and line style.')}</summary>
        ${this.mediaTable(def)}
      </details>`;
  }

  private hint(): string {
    if (this.drawing) return `Drawing a line${this.drawing.from ? ` from ${esc(this.drawing.from)}` : ''}: click to add a bend, click a part to finish there, double-click or Enter to leave the end open, Esc to cancel.`;
    return '';
  }

  /** Draw the canvas: grid, the drawing itself, then the selection and tool overlays. */
  private drawCanvas(): void {
    const svg = this.svg;
    const def = this.def;
    if (!svg || !def) return;
    const tags = this.tagOf();
    const overlay: string[] = [];
    const s = this.sel;
    if (s?.kind === 'part') {
      const p = def.parts.find((x) => x.id === s.id);
      if (p) {
        const b = boundsOf(p);
        overlay.push(`<rect class="se-sel" x="${b.x - 3}" y="${b.y - 3}" width="${b.w + 6}" height="${b.h + 6}"/>`);
        overlay.push(`<rect class="se-handle" data-handle="resize" x="${b.x + b.w - 1}" y="${b.y + b.h - 1}" width="9" height="9"><title>Drag to resize</title></rect>`);
      }
    } else if (s?.kind === 'line') {
      const l = def.lines[s.i];
      if (l) {
        if (l.points.length >= 2) overlay.push(`<polyline class="se-sel" points="${l.points.map((p) => p.join(',')).join(' ')}"/>`);
        l.points.forEach(([x, y], k) => overlay.push(`<rect class="se-handle" data-handle="pt:${k}" x="${x - 4}" y="${y - 4}" width="8" height="8"><title>Drag to move; double-click to remove</title></rect>`));
      }
    } else if (s?.kind === 'sensor') {
      const m = def.sensors[s.i];
      if (m) {
        overlay.push(`<circle class="se-sel" cx="${m.x}" cy="${m.y}" r="${SENSOR_R + 4}"/>`);
        if (m.tap) overlay.push(`<rect class="se-handle" data-handle="tap" x="${m.tap[0] - 4}" y="${m.tap[1] - 4}" width="8" height="8"><title>Drag the stem’s end</title></rect>`);
      }
    } else if (s?.kind === 'text') {
      const t = def.texts?.[s.i];
      if (t) {
        const w = t.text.length * 6.5 + 8;
        const x = t.anchor === 'start' ? t.x - 4 : t.anchor === 'end' ? t.x - w + 4 : t.x - w / 2;
        overlay.push(`<rect class="se-sel" x="${x}" y="${t.y - 14}" width="${w}" height="19"/>`);
      }
    }
    if (this.drawing) {
      const pts = [...this.drawing.points, ...(this.hover ? [this.hover] : [])];
      const m = def.media.find((x) => x.id === this.medium);
      overlay.push(`<polyline class="se-draft" style="stroke:${esc(m?.color ?? '#fff')}" points="${pts.map((p) => p.join(',')).join(' ')}"/>`);
      for (const [x, y] of this.drawing.points) overlay.push(`<circle class="se-dot" cx="${x}" cy="${y}" r="3"/>`);
    } else if (this.hover && this.tool !== 'select') {
      overlay.push(this.tool === 'sensor' ? `<circle class="se-ghost" cx="${this.hover[0]}" cy="${this.hover[1]}" r="${SENSOR_R}"/>` : `<circle class="se-dot" cx="${this.hover[0]}" cy="${this.hover[1]}" r="3"/>`);
    }
    svg.innerHTML = `<defs><pattern id="se-grid" width="${GRID * 2}" height="${GRID * 2}" patternUnits="userSpaceOnUse"><circle cx="0" cy="0" r="0.9" class="se-grid-dot"/></pattern></defs>
      <rect class="se-paper" x="0" y="0" width="${def.width}" height="${def.height}"/><rect x="0" y="0" width="${def.width}" height="${def.height}" fill="url(#se-grid)" pointer-events="none"/>
      ${schematicSvg(def, (c) => tags.get(c) ?? c)}
      <g class="se-overlay">${overlay.join('')}</g>`;
    // the selected part and what belongs to it light up as on the live tab
    if (s?.kind === 'part') svg.querySelectorAll<SVGElement>(`[data-comp="${CSS.escape(s.id)}"]`).forEach((g) => g.classList.add('lit'));
    if (s?.kind === 'line') svg.querySelector(`g.line[data-line="${s.i}"]`)?.classList.add('lit');
    if (s?.kind === 'sensor') svg.querySelector(`[data-mark="${s.i}"]`)?.classList.add('lit');
  }

  private redraw(): void {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.drawCanvas());
  }

  // ── the properties panel ─────────────────────────────────────────────────
  private field(key: string, value: unknown, label: string, opts: { kind?: 'str' | 'num' | 'list' | 'lines' | 'point'; cls?: string; placeholder?: string; area?: boolean; onChange?: boolean } = {}): string {
    const kind = opts.kind ?? 'str';
    const text = value === undefined || value === null ? '' : kind === 'list' ? (value as string[]).join(', ') : kind === 'lines' ? (value as string[]).join('\n') : kind === 'point' ? (value as Pt).join(', ') : String(value);
    const attrs = `class="field ${opts.cls ?? ''}" data-sk="${key}" data-skind="${kind}"${opts.onChange ? ' data-on-change' : ''} aria-label="${esc(label)}"${opts.placeholder ? ` placeholder="${esc(opts.placeholder)}"` : ''} spellcheck="false"`;
    const input = opts.area || kind === 'lines' ? `<textarea ${attrs} rows="${kind === 'lines' ? 4 : 2}">${esc(text)}</textarea>` : `<input type="text" ${attrs} value="${esc(text)}" />`;
    return `<label class="se-f"><span>${esc(label)}</span>${input}</label>`;
  }

  private choice(key: string, value: string | undefined, options: Array<[string, string]>, label: string): string {
    return `<label class="se-f"><span>${esc(label)}</span><select class="field" data-sk="${key}" data-skind="str" aria-label="${esc(label)}">${options.map(([v, t]) => `<option value="${esc(v)}"${v === (value ?? '') ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
  }

  private check(key: string, value: boolean | undefined, label: string): string {
    return `<label class="se-c"><input type="checkbox" data-sk="${key}" data-skind="bool"${value ? ' checked' : ''} /> ${esc(label)}</label>`;
  }

  private props(def: SchematicDef): string {
    const s = this.sel;
    const parts: Array<[string, string]> = def.parts.filter((p) => !p.partOf).map((p) => [p.id, `${p.id} · ${p.name}`]);
    const media: Array<[string, string]> = def.media.map((m) => [m.id, m.name || m.id]);
    const channels: Array<[string, string]> = this.channelIds().map((c) => [c, c]);
    const del = (what: string) => `<button type="button" class="se-del" data-sact="delete">Remove ${what}</button>`;
    if (s?.kind === 'part') {
      const p = def.parts.find((x) => x.id === s.id);
      if (!p) return '';
      const valve = p.symbol === 'valve';
      return `<h3>Part <span class="muted">· ${esc(SYMBOL_NAME[p.symbol])}</span></h3>
        ${this.field('id', p.id, 'ID', { cls: 'mono', onChange: true })}
        ${this.field('name', p.name, 'Name (inspector title)')}
        ${this.choice('symbol', p.symbol, SYMBOLS.map((x) => [x, SYMBOL_NAME[x]]), 'Symbol')}
        <div class="se-row">${this.field('x', p.x, 'x', { kind: 'num' })}${this.field('y', p.y, 'y', { kind: 'num' })}${this.field('w', p.w, 'w', { kind: 'num' })}${this.field('h', p.h, 'h', { kind: 'num' })}</div>
        <div class="se-row">${this.choice('rotate', String(p.rotate ?? 0), [['0', '0°'], ['90', '90°'], ['180', '180°'], ['270', '270°']], 'Turn')}${this.choice('accent', p.accent, [['', '(none)'], ...media], 'Outline colour')}</div>
        <div class="se-row">${this.field('label', p.label, 'Label')}${this.field('sublabel', p.sublabel, 'Second line')}</div>
        <div class="se-row">${this.field('caption', p.caption, 'Caption')}${this.choice('captionAt', p.captionAt, [['', 'below'], ['above', 'above'], ['left', 'left'], ['right', 'right']], 'Caption at')}</div>
        ${this.choice('partOf', p.partOf, [['', '(its own part)'], ...parts.filter(([id]) => id !== p.id)], 'Shape of part')}
        ${p.partOf ? `<p class="muted">A shape of another part ${help('Clicking it opens that part’s inspector, so the inspector fields are on that part.')}</p>` : `
        ${this.field('description', p.description, 'What it is', { area: true })}
        ${this.field('notes', p.notes, 'How it shows in the readings (one note per line)', { kind: 'lines' })}
        ${this.field('inspect', p.inspect, 'Inspector channels (default: the sensors on it)', { kind: 'list', cls: 'mono', placeholder: 'PC, TC_WALL' })}
        ${this.field('inspectNote', p.inspectNote, 'Note above its sensors')}
        ${this.field('faults', p.faults, 'Failures that start or show here', { kind: 'list', cls: 'mono' })}
        ${this.check('compact', p.compact, 'Show its channels as a table')}`}
        <h3>Live</h3>
        <div class="se-row">${this.choice('heat.sensor', p.heat?.sensor, [['', '(no glow)'], ...channels], 'Glows with')}${this.field('heat.cold', p.heat?.cold, 'dark at', { kind: 'num' })}${this.field('heat.hot', p.heat?.hot, 'full at', { kind: 'num' })}</div>
        ${valve ? this.field('open', p.open, 'Open while (formula)', { cls: 'mono', placeholder: 'FV_CMD > 0.5' }) : ''}
        ${p.symbol === 'plume' || p.level ? this.field('level', p.level, 'Brightness 0–1 (formula)', { cls: 'mono', placeholder: 'PC / pcNominal' }) : ''}
        ${this.choice('standValve', p.standValve, [['', '(none)'], ...standTags(this.host.draft()).map((t): [string, string] => [t, t])], 'Stand valve it shows')}
        ${p.partOf ? '' : this.field('standValves', p.standValves, 'Stand valves its inspector lists', { kind: 'list', cls: 'mono' })}
        ${p.partOf ? '' : this.check('standState', p.standState, 'Inspector shows the firing-control state')}
        ${this.check('standOnly', p.standOnly, 'Only drawn when the source reports the stand')}
        ${del('part')}`;
    }
    if (s?.kind === 'line') {
      const l = def.lines[s.i];
      if (!l) return '';
      return `<h3>Line <span class="muted">· ${l.points.length >= 2 ? `${l.points.length} points` : 'not drawn'}</span></h3>
        ${this.choice('from', l.from, [['', '(open end)'], ...parts], 'From')}
        ${this.choice('to', l.to, [['', '(open end)'], ...parts], 'To')}
        ${this.choice('medium', l.medium, media, 'Medium')}
        ${this.field('flow', l.flow, 'Speed (formula; default: the medium’s)', { cls: 'mono', placeholder: 'FM_OX / oxNominal' })}
        ${this.check('standOnly', l.standOnly, 'Only drawn when the source reports the stand')}
        ${l.points.length >= 2 ? '' : `<p class="muted">Not drawn ${help('A connection the inspector lists but the drawing does not show (an injector face is the chamber’s head, say).')}</p>`}
        ${l.points.length >= 2 ? '<button type="button" data-sact="logical">Keep the connection, hide the line</button>' : ''}
        ${del('line')}`;
    }
    if (s?.kind === 'sensor') {
      const m = def.sensors[s.i];
      if (!m) return '';
      return `<h3>Sensor bubble</h3>
        ${this.choice('sensor', m.sensor, channels, 'Channel')}
        ${this.choice('also', m.also, [['', '(none)'], ...channels], 'Second channel in the bubble')}
        ${this.choice('part', m.part, parts, 'On part')}
        <div class="se-row">${this.field('x', m.x, 'x', { kind: 'num' })}${this.field('y', m.y, 'y', { kind: 'num' })}${this.choice('value', m.value, [['', 'right'], ['left', 'left'], ['above', 'above'], ['below', 'below']], 'Value')}</div>
        ${this.field('label', m.label, 'Bubble text, up to two lines (default: the tag)', { kind: 'list', placeholder: 'PT, OX' })}
        ${this.field('tap', m.tap, 'Stem to (x, y)', { kind: 'point', placeholder: 'none' })}
        ${this.field('states', m.states, 'Shown as words (below 0.5, above)', { kind: 'list', placeholder: 'CLOSED, OPEN' })}
        <div class="se-row">${this.field('heat.cold', m.heat?.cold, 'Glows from', { kind: 'num' })}${this.field('heat.hot', m.heat?.hot, 'to', { kind: 'num' })}</div>
        ${this.check('rms', m.rms, 'Show the rms (vibration)')}
        ${del('sensor')}`;
    }
    if (s?.kind === 'text') {
      const t = def.texts?.[s.i];
      if (!t) return '';
      return `<h3>Text</h3>
        ${this.field('text', t.text, 'Text')}
        <div class="se-row">${this.field('x', t.x, 'x', { kind: 'num' })}${this.field('y', t.y, 'y', { kind: 'num' })}</div>
        <div class="se-row">${this.choice('size', t.size, [['', 'normal'], ['small', 'small'], ['caps', 'caps']], 'Size')}${this.choice('anchor', t.anchor, [['', 'centred'], ['start', 'from x'], ['end', 'to x']], 'Align')}</div>
        ${del('text')}`;
    }
    return `<h3>Drawing</h3>
      <div class="se-row">${this.field('@width', def.width, 'Width', { kind: 'num' })}${this.field('@height', def.height, 'Height', { kind: 'num' })}</div>
      <p class="muted">Nothing selected.${this.unplaced().length ? ` Not drawn yet: <b>${esc(this.unplaced().join(', '))}</b>.` : ''}</p>
      <button type="button" data-sact="fit">Fit the page to the drawing</button>
      <button type="button" class="se-del" data-sact="remove-all">Remove the drawing</button>`;
  }

  private mediaTable(def: SchematicDef): string {
    const kinds: Array<[string, string]> = [['plumbing', 'plumbing'], ['electrical', 'electrical'], ['signal', 'signal'], ['mechanical', 'mechanical']];
    const rows = def.media
      .map((m, i) => {
        const opt = (list: Array<[string, string]>, v: string) => list.map(([a, b]) => `<option value="${a}"${a === v ? ' selected' : ''}>${b}</option>`).join('');
        return `<tr>
          <td><input class="field mono w-id" data-mk="${i}.id" value="${esc(m.id)}" aria-label="Medium id" data-on-change /></td>
          <td><input class="field w-name" data-mk="${i}.name" value="${esc(m.name)}" aria-label="Legend name" /></td>
          <td><select class="field" data-mk="${i}.kind" aria-label="Kind">${opt(kinds, m.kind)}</select></td>
          <td class="nowrap"><input type="color" data-mk="${i}.color" value="${esc(m.color)}" aria-label="Colour" /></td>
          <td><select class="field" data-mk="${i}.style" aria-label="Line style">${opt(LINE_STYLES.map((x) => [x, x]), m.style)}</select></td>
          <td><input class="field mono w-expr" data-mk="${i}.flow" value="${esc(m.flow ?? '')}" placeholder="${m.kind === 'electrical' || m.kind === 'signal' ? '0.5 (default)' : 'still (default)'}" aria-label="Speed formula" /></td>
          <td><input class="field w-num" data-mk="${i}.speed" value="${esc(m.speed ?? '')}" placeholder="by style" aria-label="Speed at nominal" /></td>
          <td><button type="button" class="row-del" data-sact="del-medium" data-i="${i}" aria-label="Remove medium ${esc(m.id)}" title="Remove">✕</button></td>
        </tr>`;
      })
      .join('');
    return `<div class="table-scroll"><table class="spec-table"><thead><tr><th>ID</th><th>Legend name</th><th>Kind</th><th>Colour</th><th>Style</th><th>Speed formula (fraction of nominal)</th><th>Units/s</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <button type="button" data-sact="add-medium">+ Add medium</button>`;
  }

  // ── model helpers ────────────────────────────────────────────────────────
  private channelIds(): string[] {
    const d = this.host.draft();
    return [...d.sensors, ...d.derived].map((c) => c.id).filter(Boolean);
  }

  private tagOf(): Map<string, string> {
    const d = this.host.draft();
    return new Map([...d.sensors, ...d.derived].map((c) => [c.id, c.tag ?? c.id]));
  }

  /** Measured channels with no bubble yet. */
  private unplaced(): string[] {
    const def = this.def;
    const drawn = new Set(def?.sensors.flatMap((m) => [m.sensor, m.also ?? '']) ?? []);
    return this.host.draft().sensors.map((s) => s.id).filter((id) => id && !drawn.has(id));
  }

  /** Remember the drawing before a change (consecutive changes with the same key make one step). */
  private checkpoint(key: string): void {
    const def = this.def;
    if (key && key === this.lastKey) return;
    this.lastKey = key;
    this.undo.push(def ? JSON.stringify(def) : 'null');
    if (this.undo.length > 100) this.undo.shift();
    this.redo = [];
  }

  private setDef(def: SchematicDef | undefined): void {
    const d = this.host.draft();
    if (def) d.schematic = def;
    else delete d.schematic;
  }

  private commit(full = false): void {
    this.host.changed();
    if (full) this.renderAll();
    else {
      this.drawCanvas();
      const undo = this.root?.querySelector<HTMLButtonElement>('[data-sact="undo"]');
      if (undo) undo.disabled = !this.undo.length;
      const redo = this.root?.querySelector<HTMLButtonElement>('[data-sact="redo"]');
      if (redo) redo.disabled = !this.redo.length;
    }
  }

  private step(back: boolean): void {
    const from = back ? this.undo : this.redo;
    const to = back ? this.redo : this.undo;
    const snap = from.pop();
    if (snap === undefined) return;
    to.push(this.def ? JSON.stringify(this.def) : 'null');
    this.setDef(snap === 'null' ? undefined : (JSON.parse(snap) as SchematicDef));
    this.lastKey = '';
    this.sel = this.selExists() ? this.sel : null;
    this.commit(true);
  }

  private selExists(): boolean {
    const def = this.def;
    const s = this.sel;
    if (!def || !s) return false;
    if (s.kind === 'part') return def.parts.some((p) => p.id === s.id);
    if (s.kind === 'line') return !!def.lines[s.i];
    if (s.kind === 'sensor') return !!def.sensors[s.i];
    return !!def.texts?.[s.i];
  }

  private freshId(prefix: string, taken: Iterable<string>): string {
    const set = new Set(taken);
    let n = 1;
    while (set.has(`${prefix}-${n}`)) n++;
    return `${prefix}-${n}`;
  }

  /** The top-level part a point is on (the smallest), skipping click regions. */
  private partAt(x: number, y: number, allowEnclosure = true): PartDef | null {
    const def = this.def!;
    const hits = def.parts
      .map((p) => ({ p, b: boundsOf(p) }))
      .filter(({ p, b }) => p.symbol !== 'region' && (allowEnclosure || p.symbol !== 'enclosure') && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h)
      .sort((a, b) => a.b.w * a.b.h - b.b.w * b.b.h);
    const p = hits[0]?.p;
    if (!p) return null;
    return p.partOf ? def.parts.find((q) => q.id === p.partOf) ?? p : p;
  }

  /** Rename a part everywhere it is named. */
  private renamePart(from: string, to: string): void {
    const def = this.def!;
    for (const p of def.parts) {
      if (p.id === from) p.id = to;
      if (p.partOf === from) p.partOf = to;
    }
    for (const l of def.lines) {
      if (l.from === from) l.from = to;
      if (l.to === from) l.to = to;
    }
    for (const m of def.sensors) if (m.part === from) m.part = to;
  }

  /** Remove a part, its shapes, the sensors on it, and the undrawn connections to it; drawn lines keep their route with an open end. */
  private removePart(id: string): void {
    const def = this.def!;
    const gone = new Set([id, ...def.parts.filter((p) => p.partOf === id).map((p) => p.id)]);
    def.parts = def.parts.filter((p) => !gone.has(p.id));
    def.sensors = def.sensors.filter((m) => !gone.has(m.part));
    def.lines = def.lines.filter((l) => !(l.points.length < 2 && ((l.from && gone.has(l.from)) || (l.to && gone.has(l.to)))));
    for (const l of def.lines) {
      if (l.from && gone.has(l.from)) delete l.from;
      if (l.to && gone.has(l.to)) delete l.to;
    }
  }

  // ── pointer ──────────────────────────────────────────────────────────────
  private at(e: PointerEvent | MouseEvent): Pt {
    const m = this.svg!.getScreenCTM();
    if (!m) return [0, 0];
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return [p.x, p.y];
  }

  private onDown(e: PointerEvent): void {
    const def = this.def;
    if (!def || e.button !== 0) return;
    this.root?.querySelector<HTMLElement>('.se-canvas')?.focus({ preventScroll: true }); // for Delete, arrows and Ctrl+Z
    const [x, y] = this.at(e);
    const t = e.target as Element;
    if (this.tool === 'line') return this.lineClick(x, y, e.shiftKey, t);
    if (this.tool === 'sensor') return this.placeSensor(x, y);
    if (this.tool === 'text') {
      this.checkpoint('');
      def.texts = [...(def.texts ?? []), { x: snap(x), y: snap(y), text: 'Text' }];
      this.sel = { kind: 'text', i: def.texts.length - 1 };
      this.tool = 'select';
      this.commit(true);
      this.root?.querySelector<HTMLInputElement>('.se-props [data-sk="text"]')?.select();
      return;
    }
    // select tool: a handle, then sensors, texts, lines and parts
    const handle = t.closest<SVGElement>('[data-handle]')?.dataset.handle;
    let what = handle ? `handle:${handle}` : '';
    if (!what) {
      const mark = t.closest<SVGElement>('[data-mark]');
      const text = t.closest<SVGElement>('[data-text]');
      const line = t.closest<SVGElement>('g.line');
      const part = t.closest<SVGElement>('[data-part]');
      if (mark) this.sel = { kind: 'sensor', i: Number(mark.dataset.mark) };
      else if (text) this.sel = { kind: 'text', i: Number(text.dataset.text) };
      else if (line) this.sel = { kind: 'line', i: Number(line.dataset.line) };
      else if (part) this.sel = { kind: 'part', id: part.dataset.part! };
      else this.sel = null;
      what = this.sel ? 'move' : '';
      this.renderProps();
      this.drawCanvas();
    }
    if (!what) return;
    this.drag = { start: [x, y], orig: JSON.stringify(def), what, moved: false };
    this.svg!.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  private onMove(e: PointerEvent): void {
    const def = this.def;
    if (!def) return;
    const [x, y] = this.at(e);
    if (!this.drag) {
      if (this.tool !== 'select') {
        let p: Pt = [snap(x), snap(y)];
        const last = this.drawing?.points[this.drawing.points.length - 1];
        if (last && !e.shiftKey) p = Math.abs(p[0] - last[0]) >= Math.abs(p[1] - last[1]) ? [p[0], last[1]] : [last[0], p[1]];
        this.hover = p;
        this.redraw();
      }
      return;
    }
    const d = this.drag;
    const dx = snap(x - d.start[0]);
    const dy = snap(y - d.start[1]);
    if (!d.moved && !dx && !dy) return;
    d.moved = true;
    const orig = JSON.parse(d.orig) as SchematicDef;
    const s = this.sel;
    if (d.what === 'move' && s) {
      if (s.kind === 'part') {
        const p = def.parts.find((q) => q.id === s.id);
        const o = orig.parts.find((q) => q.id === s.id);
        if (p && o) {
          p.x = o.x + dx;
          p.y = o.y + dy;
          // its shapes, and the bubbles on it, move with it
          def.parts.forEach((q, k) => {
            if (q.partOf === s.id) (q.x = orig.parts[k].x + dx), (q.y = orig.parts[k].y + dy);
          });
          def.sensors.forEach((m, k) => {
            if (m.part !== s.id) return;
            const om = orig.sensors[k];
            m.x = om.x + dx;
            m.y = om.y + dy;
            if (om.tap) m.tap = [om.tap[0] + dx, om.tap[1] + dy];
          });
        }
      } else if (s.kind === 'sensor') {
        const m = def.sensors[s.i];
        const o = orig.sensors[s.i];
        m.x = o.x + dx;
        m.y = o.y + dy;
      } else if (s.kind === 'text' && def.texts) {
        const o = orig.texts![s.i];
        def.texts[s.i].x = o.x + dx;
        def.texts[s.i].y = o.y + dy;
      } else if (s.kind === 'line') {
        def.lines[s.i].points = orig.lines[s.i].points.map(([px, py]) => [px + dx, py + dy]);
      }
    } else if (d.what === 'handle:resize' && s?.kind === 'part') {
      const p = def.parts.find((q) => q.id === s.id)!;
      const o = orig.parts.find((q) => q.id === s.id)!;
      const turned = p.rotate === 90 || p.rotate === 270;
      p.w = Math.max(GRID, o.w + (turned ? dy : dx));
      p.h = Math.max(GRID, o.h + (turned ? dx : dy));
    } else if (d.what.startsWith('handle:pt:') && s?.kind === 'line') {
      const k = Number(d.what.slice(10));
      const o = orig.lines[s.i].points[k];
      def.lines[s.i].points[k] = [o[0] + dx, o[1] + dy];
    } else if (d.what === 'handle:tap' && s?.kind === 'sensor') {
      const o = orig.sensors[s.i].tap!;
      def.sensors[s.i].tap = [o[0] + dx, o[1] + dy];
    }
    this.redraw();
  }

  private onUp(e: PointerEvent): void {
    const d = this.drag;
    this.drag = null;
    if (this.svg?.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
    if (!d?.moved) return;
    this.undo.push(d.orig);
    this.redo = [];
    this.lastKey = '';
    this.commit();
    this.renderProps();
  }

  private onDouble(e: MouseEvent): void {
    const def = this.def;
    if (!def) return;
    if (this.drawing) return this.finishLine(undefined);
    const s = this.sel;
    if (this.tool !== 'select' || s?.kind !== 'line') return;
    const l = def.lines[s.i];
    const t = e.target as Element;
    const handle = t.closest<SVGElement>('[data-handle]')?.dataset.handle;
    this.checkpoint('');
    if (handle?.startsWith('pt:')) {
      if (l.points.length <= 2) return;
      l.points.splice(Number(handle.slice(3)), 1);
    } else {
      // add a point on the nearest segment
      const [x, y] = this.at(e);
      let best = 0;
      let bestD = Infinity;
      for (let k = 0; k + 1 < l.points.length; k++) {
        const [ax, ay] = l.points[k];
        const [bx, by] = l.points[k + 1];
        const len = Math.hypot(bx - ax, by - ay) || 1;
        const u = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len ** 2));
        const dd = Math.hypot(ax + u * (bx - ax) - x, ay + u * (by - ay) - y);
        if (dd < bestD) (bestD = dd), (best = k);
      }
      l.points.splice(best + 1, 0, [snap(x), snap(y)]);
    }
    this.commit();
    this.renderProps();
  }

  private lineClick(x: number, y: number, free: boolean, target: Element): void {
    let p: Pt = [snap(x), snap(y)];
    // a line starts or ends on the part clicked; enclosures and click regions only hold bends
    const clicked = target.closest<SVGElement>('[data-comp]')?.dataset.comp;
    const kind = this.def!.parts.find((p) => p.id === clicked)?.symbol;
    const onPart = clicked && kind !== 'enclosure' && kind !== 'region' ? clicked : this.partAt(x, y, false)?.id;
    if (!this.drawing) {
      this.drawing = { from: onPart, points: [p] };
    } else {
      const last = this.drawing.points[this.drawing.points.length - 1];
      if (!free) p = Math.abs(p[0] - last[0]) >= Math.abs(p[1] - last[1]) ? [p[0], last[1]] : [last[0], p[1]];
      if (p[0] !== last[0] || p[1] !== last[1]) this.drawing.points.push(p);
      if (onPart && onPart !== this.drawing.from && this.drawing.points.length >= 2) return this.finishLine(onPart);
    }
    this.hover = null;
    this.renderHint();
    this.drawCanvas();
  }

  private finishLine(to: string | undefined): void {
    const def = this.def!;
    const dr = this.drawing;
    this.drawing = null;
    if (dr && dr.points.length >= 2 && this.medium) {
      this.checkpoint('');
      const line: LineDef = { ...(dr.from ? { from: dr.from } : {}), ...(to ? { to } : {}), medium: this.medium, points: dr.points };
      def.lines.push(line);
      this.sel = { kind: 'line', i: def.lines.length - 1 };
      this.commit(true);
      return;
    }
    this.renderHint();
    this.drawCanvas();
  }

  private placeSensor(x: number, y: number): void {
    const def = this.def!;
    if (!this.sensorPick) return;
    const [sx, sy] = [snap(x), snap(y)];
    const part = this.partAt(sx, sy, false) ?? this.partAt(sx, sy) ?? this.nearestPart(sx, sy);
    if (!part) return;
    this.checkpoint('');
    const m: SensorMarkDef = { sensor: this.sensorPick, part: part.id, x: sx, y: sy };
    const b = boundsOf(part);
    const inside = sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h;
    if (!inside) m.tap = [Math.min(b.x + b.w, Math.max(b.x, sx)), Math.min(b.y + b.h, Math.max(b.y, sy))];
    def.sensors.push(m);
    this.sel = { kind: 'sensor', i: def.sensors.length - 1 };
    this.tool = 'select';
    this.sensorPick = this.unplaced()[0] ?? this.sensorPick;
    this.commit(true);
  }

  private nearestPart(x: number, y: number): PartDef | null {
    const def = this.def!;
    let best: PartDef | null = null;
    let bestD = Infinity;
    for (const p of def.parts) {
      if (p.partOf || p.symbol === 'enclosure' || p.symbol === 'region') continue;
      const b = boundsOf(p);
      const d = Math.hypot(Math.max(b.x - x, 0, x - b.x - b.w), Math.max(b.y - y, 0, y - b.y - b.h));
      if (d < bestD) (bestD = d), (best = p);
    }
    return best;
  }

  private renderProps(): void {
    const el = this.root?.querySelector('.se-props');
    if (el && this.def) el.innerHTML = this.props(this.def);
  }

  private renderHint(): void {
    const el = this.root?.querySelector('.se-hint');
    if (el) el.innerHTML = this.hint();
  }

  // ── fields and buttons ───────────────────────────────────────────────────
  /** The object the properties panel edits. */
  private target(): Record<string, unknown> | null {
    const def = this.def;
    const s = this.sel;
    if (!def) return null;
    if (!s) return def as unknown as Record<string, unknown>;
    if (s.kind === 'part') return (def.parts.find((p) => p.id === s.id) as unknown as Record<string, unknown>) ?? null;
    if (s.kind === 'line') return (def.lines[s.i] as unknown as Record<string, unknown>) ?? null;
    if (s.kind === 'sensor') return (def.sensors[s.i] as unknown as Record<string, unknown>) ?? null;
    return (def.texts?.[s.i] as unknown as Record<string, unknown>) ?? null;
  }

  private writeField(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): boolean {
    const o = this.target();
    if (!o) return false;
    let key = el.dataset.sk!;
    const kind = el.dataset.skind;
    const raw = el.value.trim();
    let v: unknown;
    if (kind === 'bool') v = (el as HTMLInputElement).checked ? true : undefined;
    else if (kind === 'num') v = raw === '' ? undefined : Number.isFinite(Number(raw)) ? Number(raw) : raw;
    else if (kind === 'list') v = raw === '' ? undefined : raw.split(',').map((x) => x.trim()).filter(Boolean);
    else if (kind === 'lines') v = raw === '' ? undefined : el.value.split('\n').map((x) => x.trim()).filter(Boolean);
    else if (kind === 'point') {
      const n = raw.split(/[\s,]+/).filter(Boolean).map(Number);
      v = n.length === 2 && n.every(Number.isFinite) ? n : raw === '' ? undefined : raw;
    } else v = raw === '' ? undefined : raw;
    if (key === 'rotate') v = v === '0' ? undefined : Number(v);
    if (key.startsWith('@')) key = key.slice(1);
    this.checkpoint(`${JSON.stringify(this.sel)}:${key}`);
    if (key === 'id' && this.sel?.kind === 'part') {
      const to = String(v ?? '');
      if (!to || to === this.sel.id) return false;
      this.renamePart(this.sel.id, to);
      this.sel = { kind: 'part', id: to };
      return true;
    }
    if (key.startsWith('heat.')) {
      const h = { ...((o.heat as Record<string, unknown>) ?? {}) };
      h[key.slice(5)] = v;
      const sensorHeat = this.sel?.kind === 'sensor';
      const empty = sensorHeat ? h.cold === undefined && h.hot === undefined : h.sensor === undefined;
      if (empty) delete o.heat;
      else o.heat = { ...(sensorHeat ? {} : { sensor: h.sensor }), cold: h.cold ?? 20, hot: h.hot ?? 100 };
      return true;
    }
    if (v === undefined) delete o[key];
    else o[key] = v;
    return true;
  }

  private onInput(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (el.dataset.sk !== undefined && !('onChange' in el.dataset) && el.tagName !== 'SELECT' && el.type !== 'checkbox') {
      if (this.writeField(el)) this.commit();
    } else if (el.dataset.mk !== undefined && !('onChange' in el.dataset) && el.tagName !== 'SELECT') {
      if (this.writeMedium(el)) this.commit();
    }
  }

  private onChange(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (el.dataset.sact === 'drawio') {
      const f = el.files?.[0];
      el.value = '';
      if (f) void f.text().then((t) => this.importFile(t, f.name));
      return;
    }
    if (el.dataset.sact === 'medium') {
      this.medium = el.value;
      return;
    }
    if (el.dataset.sact === 'sensor-pick') {
      this.sensorPick = el.value;
      this.renderHint();
      return;
    }
    if (el.dataset.sk !== undefined && ('onChange' in el.dataset || el.tagName === 'SELECT' || el.type === 'checkbox')) {
      if (this.writeField(el)) this.commit();
      this.renderProps(); // a new symbol or partOf changes which fields apply
    } else if (el.dataset.mk !== undefined && ('onChange' in el.dataset || el.tagName === 'SELECT')) {
      if (this.writeMedium(el)) this.commit(true);
    }
  }

  private writeMedium(el: HTMLInputElement | HTMLSelectElement): boolean {
    const def = this.def;
    if (!def) return false;
    const [i, key] = el.dataset.mk!.split('.');
    const m = def.media[Number(i)] as unknown as Record<string, unknown>;
    if (!m) return false;
    const raw = el.value.trim();
    this.checkpoint(`medium:${el.dataset.mk}`);
    if (key === 'id') {
      if (!raw || raw === m.id) return false;
      const from = m.id as string;
      for (const l of def.lines) if (l.medium === from) l.medium = raw;
      for (const p of def.parts) if (p.accent === from) p.accent = raw;
      if (this.medium === from) this.medium = raw;
      m.id = raw;
      return true;
    }
    const v = key === 'speed' ? (raw === '' ? undefined : Number.isFinite(Number(raw)) ? Number(raw) : raw) : raw === '' && (key === 'flow') ? undefined : raw;
    if (v === undefined) delete m[key];
    else m[key] = v;
    return true;
  }

  private onClick(e: Event): void {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-sact]');
    if (!b || b.tagName === 'INPUT' || b.tagName === 'SELECT') return;
    const def = this.def;
    switch (b.dataset.sact) {
      case 'drawio-open':
        this.root?.querySelector<HTMLInputElement>('input[data-sact="drawio"]')?.click();
        break;
      case 'drawio-export': {
        if (!def) break;
        const d = this.host.draft();
        const tags = this.tagOf();
        const url = URL.createObjectURL(new Blob([exportDrawio(def, d.name || d.id, (c) => tags.get(c) ?? c)], { type: 'application/xml' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `${(d.id || 'schematic').replace(/[^\w.-]+/g, '-')}.drawio`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        break;
      }
      case 'undo':
        this.step(true);
        break;
      case 'redo':
        this.step(false);
        break;
      case 'blank':
        this.checkpoint('');
        this.setDef({ width: 1000, height: 500, media: clone(DEFAULT_MEDIA), parts: [], lines: [], sensors: [] });
        this.sel = null;
        this.commit(true);
        break;
      case 'remove-all':
        this.checkpoint('');
        this.setDef(undefined);
        this.sel = null;
        this.notes = [];
        this.commit(true);
        break;
      case 'tool':
        this.tool = b.dataset.tool as Tool;
        this.drawing = null;
        this.hover = null;
        this.renderAll();
        this.root?.querySelector<HTMLElement>('.se-canvas')?.focus({ preventScroll: true });
        break;
      case 'add-part': {
        if (!def) break;
        const symbol = b.dataset.symbol as SymbolKind;
        const [w, h] = NEW_SIZE[symbol];
        this.checkpoint('');
        const id = this.freshId(symbol, def.parts.map((p) => p.id));
        // place it in the middle, stepping down-right past anything already there
        let x = snap(def.width / 2 - w / 2);
        let y = snap(def.height / 2 - h / 2);
        while (def.parts.some((p) => p.x === x && p.y === y)) (x += GRID * 2), (y += GRID * 2);
        const part: PartDef = { id, name: `${SYMBOL_NAME[symbol]} ${id.split('-').pop()}`, symbol, x, y, w, h };
        if (symbol !== 'junction' && symbol !== 'region' && symbol !== 'mount' && symbol !== 'plume') part.label = SYMBOL_NAME[symbol];
        def.parts.push(part);
        this.sel = { kind: 'part', id };
        this.tool = 'select';
        this.commit(true);
        break;
      }
      case 'delete':
        this.deleteSelection();
        break;
      case 'logical': {
        const s = this.sel;
        if (!def || s?.kind !== 'line') break;
        this.checkpoint('');
        def.lines[s.i].points = [];
        this.commit(true);
        break;
      }
      case 'fit': {
        if (!def) break;
        this.checkpoint('');
        const xs: number[] = [];
        const ys: number[] = [];
        for (const p of def.parts) {
          const bb = boundsOf(p);
          xs.push(bb.x + bb.w);
          ys.push(bb.y + bb.h);
        }
        for (const l of def.lines) for (const [x, y] of l.points) xs.push(x), ys.push(y);
        for (const m of def.sensors) xs.push(m.x + SENSOR_R + 80), ys.push(m.y + SENSOR_R + 20);
        for (const t of def.texts ?? []) xs.push(t.x + 40), ys.push(t.y + 10);
        def.width = Math.max(200, snap(Math.max(0, ...xs) + 20));
        def.height = Math.max(150, snap(Math.max(0, ...ys) + 20));
        this.commit(true);
        break;
      }
      case 'add-medium': {
        if (!def) break;
        this.checkpoint('');
        def.media.push({ id: this.freshId('medium', def.media.map((m) => m.id)), name: 'New medium', kind: 'plumbing', color: '#9c9c9c', style: 'thin-pipe' });
        this.commit(true);
        break;
      }
      case 'del-medium': {
        if (!def) break;
        this.checkpoint('');
        def.media.splice(Number(b.dataset.i), 1);
        this.commit(true);
        break;
      }
    }
  }

  private deleteSelection(): void {
    const def = this.def;
    const s = this.sel;
    if (!def || !s) return;
    this.checkpoint('');
    if (s.kind === 'part') this.removePart(s.id);
    else if (s.kind === 'line') def.lines.splice(s.i, 1);
    else if (s.kind === 'sensor') def.sensors.splice(s.i, 1);
    else def.texts?.splice(s.i, 1);
    if (def.texts && !def.texts.length) delete def.texts;
    this.sel = null;
    this.commit(true);
  }

  private onKey(e: KeyboardEvent): void {
    const inField = (e.target as HTMLElement).closest('input, textarea, select');
    if (inField) return;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z')) {
      e.preventDefault();
      this.step(!e.shiftKey);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (k === 'y' || k === 'Y')) {
      e.preventDefault();
      this.step(false);
      return;
    }
    if (!(e.target as HTMLElement).closest('.se-canvas')) return;
    if (k === 'Escape') {
      if (this.drawing) {
        this.drawing = null;
        this.renderHint();
      } else this.sel = null;
      this.renderProps();
      this.drawCanvas();
    } else if (k === 'Enter' && this.drawing) {
      e.preventDefault();
      this.finishLine(undefined);
    } else if (k === 'Delete' || k === 'Backspace') {
      e.preventDefault();
      this.deleteSelection();
    } else if (k.startsWith('Arrow') && this.sel) {
      e.preventDefault();
      const n = e.shiftKey ? GRID : 1;
      const [dx, dy] = k === 'ArrowLeft' ? [-n, 0] : k === 'ArrowRight' ? [n, 0] : k === 'ArrowUp' ? [0, -n] : [0, n];
      this.nudge(dx, dy);
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const tool = ({ v: 'select', l: 'line', s: 'sensor', t: 'text' } as Record<string, Tool>)[k.toLowerCase()];
      if (tool) {
        this.tool = tool;
        this.drawing = null;
        this.renderAll();
        this.root?.querySelector<HTMLElement>('.se-canvas')?.focus({ preventScroll: true });
      }
    }
  }

  private nudge(dx: number, dy: number): void {
    const def = this.def;
    const s = this.sel;
    if (!def || !s) return;
    this.checkpoint(`nudge:${JSON.stringify(s)}`);
    if (s.kind === 'part') {
      for (const p of def.parts) if (p.id === s.id || p.partOf === s.id) (p.x += dx), (p.y += dy);
      for (const m of def.sensors) {
        if (m.part !== s.id) continue;
        m.x += dx;
        m.y += dy;
        if (m.tap) m.tap = [m.tap[0] + dx, m.tap[1] + dy];
      }
    } else if (s.kind === 'sensor') (def.sensors[s.i].x += dx), (def.sensors[s.i].y += dy);
    else if (s.kind === 'text' && def.texts) (def.texts[s.i].x += dx), (def.texts[s.i].y += dy);
    else if (s.kind === 'line') def.lines[s.i].points = def.lines[s.i].points.map(([x, y]) => [x + dx, y + dy]);
    this.commit();
    this.renderProps();
  }

  private async importFile(text: string, name: string): Promise<void> {
    const d = this.host.draft();
    try {
      const r = await importDrawio(text, { media: d.schematic?.media ?? DEFAULT_MEDIA, channels: [...d.sensors, ...d.derived].map((c) => ({ id: c.id, tag: c.tag ?? c.id })) });
      this.checkpoint('');
      this.setDef(r.schematic);
      this.sel = null;
      this.notes = [...(r.pages.length > 1 ? [`${name} has ${r.pages.length} pages (${r.pages.join(', ')}); the first was imported.`] : []), ...r.notes];
      if (!this.notes.length) this.notes = [`${name}: ${r.schematic.parts.length} parts, ${r.schematic.lines.length} lines, ${r.schematic.sensors.length} sensors, nothing guessed.`];
      this.commit(true);
    } catch (e) {
      this.notes = [`${name} could not be read: ${(e as Error).message}`];
      this.renderAll();
    }
  }
}

