/**
 * Engine schematic tab: a live drawing of the engine and its stand, from the active engine
 * spec's schematic, and an inspector that shows the sensors on whichever part is clicked.
 *
 * Every number shown here is a GPU readout (the same `Readout` the Telemetry tab uses); the
 * inspector's strip charts are drawn by the GPU chart renderer. This file places text, moves the
 * flow animation, and evaluates the schematic's display formulas (line speeds, valve and plume
 * state) on the readout's latest values.
 */
import { STAND_STATES, STAND_VALVE_BY_TAG, type StandSnapshot } from '../shared/stand';
import type { ChannelSet } from '../shared/spec/channel-set';
import type { PartDef, SchematicDef, SensorMarkDef } from '../shared/spec/types';
import { SchematicFormulas, formulaEnv, heatGlow, homeOf, inspectOf, linksOf, type Link } from '../shared/spec/schematic';
import type { Readout } from './gpu/engine';
import type { ChartSpec } from './gpu/charts';
import { FAILURE_MODES } from './failure-modes';
import { nf, hexToRgb } from './format';
import type { Anomaly } from './detect/detector';
import { causeSummary, sevIcon, shownSeverity, worstOf } from './anomaly-view';
import { legendHtml, schematicSvg } from './schematic/draw';

interface SensorCard {
  /** Channel index in the active spec. */
  ch: number;
  rms: boolean;
  root: HTMLElement;
  now: HTMLElement;
  stats: HTMLElement;
  axisHi?: HTMLElement;
  axisLo?: HTMLElement;
  /** Compact (table) rows only. */
  cells?: HTMLElement[];
}

/** The stand's discretes for one readout: at its last sample, i.e. now, or at the timeline playhead. */
export interface StandView {
  /** The source has reported discretes at some point in this run. */
  reported: boolean;
  /** State in force at the readout's last sample; null if none had been reported by then. */
  state: StandSnapshot | null;
  /** Seconds the firing-control state had held by then. */
  forSeconds: number | null;
}

export interface SchematicOptions {
  /** Called when inspector canvases appear or disappear, so the host can size them. */
  onLayout: () => void;
  /** An anomaly marker (or an inspector row) was chosen: open the anomaly inspector on these. */
  onAnomalies: (ids: number[]) => void;
  /** The channel ids an anomaly is about (the detector numbers channels its own way). */
  anomalyChannels: (a: Anomaly) => string[];
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const NO_STAND: StandView = { reported: false, state: null, forSeconds: null };

export class Schematic {
  /** GPU strip charts currently in the inspector; the frame loop draws these. */
  charts: ChartSpec[] = [];
  visible = false;
  /** The spec's drawing, or null when it has none (the tab then says so). */
  readonly def: SchematicDef | null;

  private readonly svg: SVGSVGElement | null = null;
  private readonly formulas: SchematicFormulas | null = null;
  private readonly parts = new Map<string, PartDef>();
  private selected: string | null = null;
  private readonly flows: Array<{ el: SVGPathElement; line: number }> = [];
  private rates: number[] = [];
  private readonly offsets: number[] = [];
  private cards: SensorCard[] = [];
  private windowLabel: HTMLElement | null = null;
  private lastAlarmHtml: string | null = null;
  private valveRows: Array<{ tag: string; cell: HTMLElement }> = [];
  private standCell: HTMLElement | null = null;
  private stand: StandView = NO_STAND;
  /** Anomalies active at the readout's last sample, and what was last drawn for them. */
  private anomalies: Anomaly[] = [];
  private anomKey = '';
  private readonly anomLayer: SVGGElement | null = null;
  /** Live-value labels, valve, plume and heat elements, found once. */
  private readonly marks: Array<{ m: SensorMarkDef; ch: number; also: number; el: SVGTextElement | null }> = [];
  private readonly opens: Array<{ part: string; el: SVGElement }> = [];
  private readonly levels: Array<{ part: string; el: SVGElement }> = [];
  private readonly glows: Array<{ ch: number; cold: number; hot: number; el: SVGElement }> = [];
  /** Which part each channel's redline shows on. */
  private readonly alarmHome: Array<{ ch: number; part: string }> = [];

  constructor(
    host: HTMLElement,
    legend: HTMLElement,
    private readonly panel: HTMLElement,
    private readonly alarmBar: HTMLElement,
    private readonly set: ChannelSet,
    private readonly opts: SchematicOptions,
  ) {
    this.def = set.spec.schematic ?? null;
    const def = this.def;
    if (!def) {
      host.innerHTML = '';
      legend.innerHTML = '';
      return;
    }
    for (const p of def.parts) this.parts.set(p.id, p);
    this.formulas = new SchematicFormulas(def);
    alarmBar.addEventListener('click', (e) => {
      const go = (e.target as HTMLElement).closest<HTMLElement>('[data-goto]');
      if (go) this.select(go.dataset.goto!);
    });
    const tagOf = (id: string) => set.channels[set.index(id)]?.tag ?? id;
    host.innerHTML = `<svg class="schem" viewBox="0 0 ${def.width} ${def.height}" role="group" aria-label="${esc(set.spec.name)} schematic. Select a part to inspect its sensors.">${schematicSvg(def, tagOf)}</svg>`;
    const svg = host.querySelector('svg')!;
    this.svg = svg;
    svg.classList.add('no-stand');
    svg.querySelectorAll<SVGPathElement>('path.flow').forEach((el) => this.flows.push({ el, line: Number(el.dataset.flow) }));
    this.anomLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    this.anomLayer.classList.add('anom-layer');
    svg.append(this.anomLayer);
    legend.innerHTML = legendHtml(def);

    const byAttr = (attr: string, value: string) => svg.querySelector<SVGElement>(`[${attr}="${CSS.escape(value)}"]`);
    for (const m of def.sensors) {
      this.marks.push({ m, ch: set.index(m.sensor), also: m.also ? set.index(m.also) : -1, el: svg.querySelector<SVGTextElement>(`#sv-${CSS.escape(m.sensor)}`) });
      const el = m.heat && byAttr('data-heat', m.sensor);
      if (m.heat && el) this.glows.push({ ch: set.index(m.sensor), cold: m.heat.cold, hot: m.heat.hot, el });
    }
    for (const p of def.parts) {
      const o = p.open && byAttr('data-open', p.id);
      if (o) this.opens.push({ part: p.id, el: o });
      const l = p.level && byAttr('data-level', p.id);
      if (l) this.levels.push({ part: p.id, el: l });
      const g = p.heat && byAttr('data-glow', p.id);
      if (p.heat && g) this.glows.push({ ch: set.index(p.heat.sensor), cold: p.heat.cold, hot: p.heat.hot, el: g });
    }
    for (const c of set.channels) {
      const part = homeOf(def, c.id);
      if (part) this.alarmHome.push({ ch: c.index, part });
    }

    const pick = (target: EventTarget | null) => {
      const mark = (target as Element | null)?.closest<SVGElement>('[data-anoms]');
      if (mark) return opts.onAnomalies(mark.dataset.anoms!.split(',').map(Number));
      const el = (target as Element | null)?.closest<SVGElement>('[data-comp]');
      if (!el) return;
      this.select(el.dataset.comp!, el.dataset.ch);
    };
    svg.addEventListener('click', (e) => pick(e.target));
    svg.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pick(e.target);
      }
    });
    panel.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('.insp-close')) this.select(null);
      const an = t.closest<HTMLElement>('[data-anoms]');
      if (an) opts.onAnomalies(an.dataset.anoms!.split(',').map(Number));
      const go = t.closest<HTMLElement>('[data-goto]');
      if (go) this.select(go.dataset.goto!);
    });
    addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.visible && this.selected) this.select(null);
    });
  }

  /** A top-level part of the drawing (one with an inspector). */
  hasPart(id: string): boolean {
    const p = this.parts.get(id);
    return !!p && !p.partOf;
  }

  /** The inspector title of a part, or the id when the drawing does not have it. */
  partName(id: string): string {
    return this.parts.get(id)?.name ?? id;
  }

  /** Open the inspector on a part (null closes it). `focus` (a channel id) highlights one sensor card. */
  select(id: string | null, focus?: string): void {
    if (!this.svg || !this.def) return;
    if (id !== null && !this.hasPart(id)) id = null;
    if (id !== this.selected) {
      this.selected = id;
      this.build();
    }
    this.svg.classList.toggle('has-selection', id !== null);
    const shown = id ? new Set(inspectOf(this.def, id)) : new Set<string>();
    this.svg.querySelectorAll<SVGElement>('[data-comp]').forEach((el) => {
      const ch = el.dataset.ch;
      el.classList.toggle('lit', el.dataset.comp === id || (ch !== undefined && shown.has(ch)));
    });
    this.svg.querySelectorAll<SVGElement>('g.line').forEach((el) => el.classList.toggle('lit', id !== null && (el.dataset.from === id || el.dataset.to === id)));
    if (focus !== undefined) {
      const card = this.cards.find((c) => this.set.channels[c.ch].id === focus);
      if (card) {
        card.root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        card.root.classList.remove('flash');
        void card.root.offsetWidth; // restart the CSS animation
        card.root.classList.add('flash');
      }
    }
  }

  private chips(list: Link[]): string {
    const def = this.def!;
    if (!list.length) return '<span class="muted">none</span>';
    const medium = (id: string) => def.media.find((m) => m.id === id);
    return list
      .map((l) => {
        const sw = l.media.map((id) => `<span class="sw" style="--c:${esc(medium(id)?.color)}" title="${esc(medium(id)?.name)}"></span>`).join('');
        const via = l.media.map((id) => (medium(id)?.name ?? id).replace(/ \(.*\)/, '').toLowerCase()).join(', ');
        return `<button type="button" class="chip" data-goto="${esc(l.part)}">${sw}${esc(this.partName(l.part))}<span class="via">${esc(via)}</span></button>`;
      })
      .join('');
  }

  /** True when a channel's "now" is its rms (σ of the last 50 ms): vibration, whose mean is ~0. */
  private rmsOf(id: string): boolean {
    return !!this.def?.sensors.some((m) => m.rms && (m.sensor === id || m.also === id));
  }

  private build(): void {
    const id = this.selected;
    const def = this.def!;
    this.panel.hidden = id === null;
    this.panel.parentElement?.classList.toggle('inspecting', id !== null);
    this.cards = [];
    this.charts = [];
    if (!id) {
      this.panel.innerHTML = '';
      this.opts.onLayout();
      return;
    }
    const c = this.parts.get(id)!;
    const { inputs, outputs } = linksOf(def, id);
    const shown = inspectOf(def, id).map((k) => this.set.index(k)).filter((k) => k >= 0);

    const sensorsHtml = c.compact
      ? `<table class="stats insp-table"><thead><tr><th scope="col">Channel</th><th scope="col">Now</th><th scope="col">σ</th><th scope="col">Status</th></tr></thead><tbody>${shown
          .map((ch) => `<tr data-ch="${ch}"><td><b>${esc(this.set.channels[ch].tag)}</b> <span class="muted">${esc(this.set.channels[ch].name)}</span></td><td></td><td></td><td></td></tr>`)
          .join('')}</tbody></table>`
      : shown
          .map((ch) => {
            const d = this.set.channels[ch];
            const derived = d.kind === 'derived' ? '<span class="pill">GPU-derived</span>' : '';
            return `<article class="is-card" data-ch="${ch}">
              <div class="chart-head"><span class="chart-tag">${esc(d.tag)}</span><span class="chart-name">${esc(d.name)}</span>${derived}<span class="chart-now">—</span></div>
              <div class="chart-body is-chart"><canvas aria-label="${esc(d.name)} strip chart"></canvas><div class="axis-y"><span>—</span><span>—</span></div></div>
              <div class="is-stats">—</div>
            </article>`;
          })
          .join('');

    // the spec's own failure modes first, then HotFire's built-in catalogue (the example biprop's)
    const own = new Map((this.set.spec.failures?.modes ?? []).map((m) => [m.id, m]));
    const faults = (c.faults ?? []).map((k) => own.get(k) ?? (k in FAILURE_MODES ? FAILURE_MODES[k as keyof typeof FAILURE_MODES] : { name: k, summary: '' }));
    const valves = c.standValves ?? [];
    const standHtml =
      this.stand.reported && (valves.length || c.standState)
        ? `<section>
        <h3>Stand state <span class="muted">· reported by the source</span></h3>
        <table class="stats insp-table insp-valves"><tbody>${
          c.standState ? '<tr data-stand><td><b>Firing control</b></td><td class="v"></td></tr>' : ''
        }${valves.map((tag) => `<tr data-valve="${esc(tag)}"><td><b>${esc(tag)}</b> <span class="muted">${esc(STAND_VALVE_BY_TAG[tag]?.name)}</span></td><td class="v"></td></tr>`).join('')}</tbody></table>
      </section>`
        : '';
    const notes = c.notes ?? [];
    this.panel.innerHTML = `
      <header class="insp-head">
        <div><span class="kicker">Inspector</span><h2>${esc(c.name)}</h2></div>
        <button type="button" class="insp-close" aria-label="Close inspector" title="Close (Esc)">✕</button>
      </header>
      ${c.description ? `<p class="what">${esc(c.description)}</p>` : ''}
      <section class="insp-anoms" data-anom-section hidden>
        <h3>Anomalies <span class="muted">· from the failure detector</span></h3>
        <ul class="anom-list"></ul>
      </section>
      <section>
        <h3>Sensor readings <span class="muted" data-window></span></h3>
        ${c.inspectNote ? `<p class="note">${esc(c.inspectNote)}</p>` : ''}
        <div class="insp-sensors">${sensorsHtml || '<p class="muted">No sensor on this part.</p>'}</div>
      </section>
      ${standHtml}
      <section>
        <h3>Connections</h3>
        <div class="links"><span class="dir">In</span><div>${this.chips(inputs)}</div><span class="dir">Out</span><div>${this.chips(outputs)}</div></div>
      </section>
      ${notes.length ? `<section><h3>How it affects the readings</h3><ul class="bullets">${notes.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></section>` : ''}
      ${faults.length ? `<details class="insp-faults"><summary>Failures that start or show up here (${faults.length})</summary><ul class="bullets">${faults.map((f) => `<li><b>${esc(f.name)}.</b> ${esc(f.summary)}</li>`).join('')}</ul></details>` : ''}`;
    this.windowLabel = this.panel.querySelector('[data-window]');
    this.valveRows = Array.from(this.panel.querySelectorAll<HTMLElement>('tr[data-valve]')).map((row) => ({ tag: row.dataset.valve!, cell: row.querySelector('.v')! }));
    this.standCell = this.panel.querySelector('tr[data-stand] .v');

    if (c.compact) {
      this.panel.querySelectorAll<HTMLTableRowElement>('tr[data-ch]').forEach((row) => {
        const cells = Array.from(row.children) as HTMLElement[];
        const ch = Number(row.dataset.ch);
        this.cards.push({ ch, rms: this.rmsOf(this.set.channels[ch].id), root: row, now: cells[1], stats: cells[2], cells });
      });
    } else {
      this.panel.querySelectorAll<HTMLElement>('.is-card').forEach((root) => {
        const ch = Number(root.dataset.ch);
        const canvas = root.querySelector('canvas')!;
        this.charts.push({ canvas, channel: ch, color: hexToRgb(this.set.groupOf(ch).color) });
        this.cards.push({
          ch, root,
          rms: this.rmsOf(this.set.channels[ch].id),
          now: root.querySelector('.chart-now')!,
          stats: root.querySelector('.is-stats')!,
          axisHi: root.querySelector('.axis-y span:first-child')!,
          axisLo: root.querySelector('.axis-y span:last-child')!,
        });
      });
    }
    this.panel.scrollTop = 0;
    this.anomKey = '';
    this.drawAnomalies();
    this.opts.onLayout();
  }

  /** The failure detector's anomalies active at the readout's last sample (now, or the playhead). */
  setAnomalies(list: Anomaly[]): void {
    this.anomalies = list;
    this.drawAnomalies();
  }

  /** Markers on the sensor bubbles, and the selected part's anomalies in its inspector. */
  private drawAnomalies(): void {
    if (!this.def || !this.anomLayer) return;
    const def = this.def;
    const key = this.anomalies.map((a) => `${a.id}:${shownSeverity(a)}:${causeSummary(a)}`).join('|') + '#' + this.selected;
    if (key === this.anomKey) return;
    this.anomKey = key;
    // each anomaly's marker goes on the bubble of its first channel that has one
    const byMark = new Map<SensorMarkDef, Anomaly[]>();
    for (const a of this.anomalies) {
      const ids = this.opts.anomalyChannels(a);
      const m = ids.map((ch) => def.sensors.find((k) => k.sensor === ch || k.also === ch)).find((k) => k);
      if (m) byMark.set(m, [...(byMark.get(m) ?? []), a]);
    }
    this.anomLayer.innerHTML = [...byMark]
      .map(([m, list]) => {
        const sev = worstOf(list.map((a) => ({ ...a, severity: shownSeverity(a) })))!;
        const shape = sev === 'error' ? '<circle r="9"/>' : '<path d="M0,-10 L10,8 H-10 Z"/>';
        const count = list.length > 1 ? `<text class="anom-n" x="11" y="-7">${list.length}</text>` : '';
        const title = list.map((a) => `${a.title}. ${causeSummary(a)}`).join('\n');
        const tag = this.set.channels[this.set.index(m.sensor)]?.tag ?? m.sensor;
        return `<g class="anom-mark ${sev}" data-anoms="${list.map((a) => a.id).join(',')}" transform="translate(${m.x + 14},${m.y - 15})" tabindex="0" role="button" aria-label="${list.length} anomal${list.length === 1 ? 'y' : 'ies'} on ${esc(tag)}: inspect"><title>${esc(title)}</title>${shape}<text class="anom-bang" y="${sev === 'error' ? 4 : 5}" text-anchor="middle">!</text>${count}</g>`;
      })
      .join('');
    const section = this.panel.querySelector<HTMLElement>('[data-anom-section]');
    if (!section || !this.selected) return;
    const shown = new Set(inspectOf(def, this.selected));
    const mine = this.anomalies.filter((a) => a.comp === this.selected || this.opts.anomalyChannels(a).some((ch) => shown.has(ch)));
    section.hidden = mine.length === 0;
    section.querySelector('ul')!.innerHTML = mine
      .map((a) => `<li><button type="button" class="anom-row" data-anoms="${a.id}">${sevIcon(shownSeverity(a))}<span><b>${esc(a.title)}</b><span class="muted">${esc(causeSummary(a))}</span></span><span class="go">Inspect →</span></button></li>`)
      .join('');
  }

  /** New GPU readout (≈10 Hz): live values on the drawing, flow speeds, inspector numbers, the stand's discretes. */
  update(r: Readout, stand: StandView = NO_STAND): void {
    if (!this.svg || !this.def || !this.formulas) return;
    const rebuild = stand.reported !== this.stand.reported;
    this.stand = stand;
    if (rebuild && this.selected) this.build(); // the inspector gains (or loses) its stand-state section
    const open = (tag: string): boolean | null => (stand.state && tag in stand.state.valves ? stand.state.valves[tag] : null);
    const set = this.set;
    const now = (ch: number) => (ch >= 0 ? r.now[ch]?.mean ?? NaN : NaN);
    // Formulas see each channel's latest value, so a fault that fools a sensor fools the drawing too, as it would on a real stand.
    const env = formulaEnv(set.spec, (id) => now(set.index(id)), open);
    this.rates = this.formulas.lineSpeeds(env);
    for (const f of this.flows) f.el.classList.toggle('idle', !(this.rates[f.line] > 0));

    if (!this.visible) return;
    this.drawStand(stand);
    for (const { m, ch, also, el } of this.marks) {
      if (!el || ch < 0) continue;
      const d = set.channels[ch];
      const v = m.rms ? r.now[ch].std : now(ch);
      el.textContent = m.states ? m.states[v > 0.5 ? 1 : 0] : `${nf(v, m.rms ? 1 : d.decimals)} ${d.unit}`;
      const alarm = r.window[ch].exceedances > 0 || (also >= 0 && r.window[also].exceedances > 0);
      el.previousElementSibling?.classList.toggle('alarm', alarm);
      el.classList.toggle('alarm', alarm);
    }
    // A part turns red when a sensor drawn on it, or a value derived for it, is over a redline.
    const partAlarm = new Map<string, string[]>();
    for (const { ch, part } of this.alarmHome) {
      if (r.window[ch]?.exceedances > 0) partAlarm.set(part, [...(partAlarm.get(part) ?? []), set.channels[ch].tag]);
    }
    this.svg.querySelectorAll<SVGElement>('g.comp').forEach((g) => g.classList.toggle('alarm', partAlarm.has(g.dataset.comp!)));
    const summary = [...partAlarm].map(([part, tags]) => `<button type="button" class="chip alarm" data-goto="${esc(part)}">${esc(this.partName(part))} <span class="via">${esc(tags.join(', '))}</span></button>`).join('');
    if (summary !== this.lastAlarmHtml) {
      this.lastAlarmHtml = summary;
      this.alarmBar.innerHTML = summary ? `<span class="icon" aria-hidden="true">⚠</span><span>Over redline in the ${r.window[0].windowSeconds.toFixed(0)} s ${r.view.live ? 'up to now' : 'before the playhead'}:</span>${summary}` : '<span class="icon ok" aria-hidden="true">✓</span><span>No part over a redline in the window</span>';
      this.alarmBar.classList.toggle('active', !!summary);
    }
    for (const o of this.opens) o.el.classList.toggle('open', this.formulas.isOpen(o.part, env) === true);
    for (const l of this.levels) l.el.style.opacity = String(this.formulas.levelOf(l.part, env) ?? 0);
    // every part with a temperature sensor glows with the heat it reads, relative to its own expected range
    for (const g of this.glows) g.el.style.opacity = String(heatGlow(now(g.ch), g.cold, g.hot));

    for (const row of this.valveRows) row.cell.textContent = this.valveText(row.tag, open(row.tag));
    if (this.standCell) this.standCell.textContent = stand.state?.stand ? STAND_STATES[stand.state.stand].label : 'not reported';

    if (!this.cards.length) return;
    if (this.windowLabel) this.windowLabel.textContent = r.view.live ? `· now = last 50 ms · stats over ${r.window[0].windowSeconds.toFixed(1)} s` : `· at the timeline playhead: now = the 50 ms before it · stats over ${r.window[0].windowSeconds.toFixed(1)} s`;
    for (const card of this.cards) {
      const d = set.channels[card.ch];
      const w = r.window[card.ch];
      const n = r.now[card.ch];
      const hasHi = Number.isFinite(d.limits.hi);
      const hasLo = Number.isFinite(d.limits.lo);
      const red = hasHi && hasLo ? `${d.limits.lo}–${d.limits.hi}` : hasHi ? `≤ ${d.limits.hi}` : hasLo ? `≥ ${d.limits.lo}` : '';
      const status = w.exceedances > 0 ? `<span class="badge">⚠ ${w.exceedances.toLocaleString('en-US')} over redline</span>` : red ? '<span class="ok">✓ in limits</span>' : '<span class="muted">no redline</span>';
      card.root.classList.toggle('alarm', w.exceedances > 0);
      const nowV = card.rms ? n.std : n.mean;
      const unit = card.rms ? `${d.unit} rms` : d.unit;
      if (card.cells) {
        card.cells[1].textContent = `${nf(nowV, d.decimals)} ${unit}`;
        card.cells[2].textContent = nf(w.std, d.decimals + 1);
        card.cells[3].innerHTML = status;
        continue;
      }
      card.now.innerHTML = `${nf(nowV, d.decimals)}<small>${esc(unit)}</small>`;
      card.axisHi!.textContent = nf(w.axisHi, d.decimals);
      card.axisLo!.textContent = nf(w.axisLo, d.decimals);
      card.stats.innerHTML = `μ ${nf(w.mean, d.decimals)} · σ ${nf(w.std, d.decimals + 1)} · min ${nf(w.min, d.decimals)} · max ${nf(w.max, d.decimals)}${red ? ` · redline ${red}` : ''} · ${status}`;
    }
  }

  private valveText(tag: string, open: boolean | null): string {
    const v = STAND_VALVE_BY_TAG[tag];
    return open === null || !v ? 'not reported' : open ? v.on : v.off;
  }

  /** The stand valves on the drawing. Hidden entirely for a source that has never reported discretes. */
  private drawStand(stand: StandView): void {
    const svg = this.svg!;
    svg.classList.toggle('no-stand', !stand.reported);
    svg.querySelectorAll<SVGGElement>('g.svalve').forEach((g) => {
      const tag = g.dataset.valve!;
      const open = stand.state && tag in stand.state.valves ? stand.state.valves[tag] : null;
      g.classList.toggle('open', open === true);
      g.classList.toggle('unknown', open === null);
      g.querySelector('title')!.textContent = `${tag} ${STAND_VALVE_BY_TAG[tag]?.name ?? ''}: ${this.valveText(tag, open)}`;
      const st = g.querySelector('.v-state');
      if (st) st.textContent = this.valveText(tag, open);
    });
  }

  /** Every frame while visible: move the flow dashes. */
  tick(dt: number): void {
    if (!this.visible) return;
    for (const f of this.flows) {
      const k = f.line;
      this.offsets[k] = ((this.offsets[k] ?? 0) - (this.rates[k] ?? 0) * dt) % 1000;
      f.el.style.strokeDashoffset = String(this.offsets[k]);
    }
  }
}
