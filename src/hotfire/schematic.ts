/**
 * Engine schematic tab: a live P&ID-style drawing of the stand and an inspector
 * that shows the sensors on whichever part is clicked.
 *
 * Every number shown here is a GPU readout (the same `Readout` the Telemetry tab
 * uses); the inspector's strip charts are drawn by the GPU chart renderer. This
 * file only places text and moves the flow animation.
 */
import { CH, CHANNELS } from '../shared/channels';
import { STAND_STATES, STAND_VALVE_BY_TAG, type StandSnapshot } from '../shared/stand';
import type { Readout } from './gpu/engine';
import type { ChartSpec } from './gpu/charts';
import { NOMINAL } from '../shared/operating-point';
import { FAILURE_MODES } from './failure-modes';
import { nf, hexToRgb } from './format';
import type { Anomaly } from './detect/detector';
import { causeSummary, sevIcon, shownSeverity, worstOf } from './anomaly-view';
import {
  COMPONENT_BY_ID, NOMINAL_SPEED, RESOURCES, RESOURCE_BY_ID, SCHEMATIC_VIEWBOX, SENSOR_MARKS,
  HEAT_GLOWS, flowFraction, heatGlow, outputsOf, schematicSvg, type ComponentId, type Resource,
} from './schematic-model';

interface SensorCard {
  ch: number;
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
  /** Hex colour of a channel's strip chart (same as on the Telemetry tab). */
  colorOf: (ch: number) => string;
  /** The engine's channel (GPU ring row) for a schematic channel, or −1 if the engine spec does not have it. */
  channelOf: (ch: number) => number;
  /** Called when inspector canvases appear or disappear, so the host can size them. */
  onLayout: () => void;
  /** An anomaly marker (or an inspector row) was chosen: open the anomaly inspector on these. */
  onAnomalies: (ids: number[]) => void;
}

/** Where an anomaly's marker goes: on the bubble of its first channel that has one. */
function markOf(a: Anomaly): (typeof SENSOR_MARKS)[number] | null {
  for (const ch of a.channels) {
    const m = SENSOR_MARKS.find((k) => k.ch === ch || k.also === ch);
    if (m) return m;
  }
  return null;
}

/** Which part a channel's redline belongs to: the part its bubble is drawn on, or for GPU-derived values, where they come from. */
const ALARM_HOME: Array<[number, ComponentId]> = [
  ...SENSOR_MARKS.flatMap((m): Array<[number, ComponentId]> => (m.also === undefined ? [[m.ch, m.comp]] : [[m.ch, m.comp], [m.also, m.comp]])),
  [CH.OF, 'chamber'],
  [CH.CSTAR, 'chamber'],
  [CH.ISP, 'nozzle'],
];

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(x) ? x : lo));

export class Schematic {
  /** GPU strip charts currently in the inspector; the frame loop draws these. */
  charts: ChartSpec[] = [];
  visible = false;

  private readonly svg: SVGSVGElement;
  private selected: ComponentId | null = null;
  private readonly flows: Array<{ el: SVGPathElement; key: string }> = [];
  private readonly rates: Record<string, number> = {};
  private readonly offsets: Record<string, number> = {};
  private cards: SensorCard[] = [];
  private windowLabel: HTMLElement | null = null;
  private lastAlarmHtml: string | null = null;
  private valveRows: Array<{ tag: string; cell: HTMLElement }> = [];
  private standCell: HTMLElement | null = null;
  private stand: StandView = { reported: false, state: null, forSeconds: null };
  /** Anomalies active at the readout's last sample, and what was last drawn for them. */
  private anomalies: Anomaly[] = [];
  private anomKey = '';
  private readonly anomLayer: SVGGElement;

  constructor(
    host: HTMLElement,
    legend: HTMLElement,
    private readonly panel: HTMLElement,
    private readonly alarmBar: HTMLElement,
    private readonly opts: SchematicOptions,
  ) {
    alarmBar.addEventListener('click', (e) => {
      const go = (e.target as HTMLElement).closest<HTMLElement>('[data-goto]');
      if (go) this.select(go.dataset.goto as ComponentId);
    });
    host.innerHTML = `<svg class="schem" viewBox="${SCHEMATIC_VIEWBOX}" role="group" aria-label="Engine and test-stand schematic. Select a part to inspect its sensors.">${schematicSvg()}</svg>`;
    this.svg = host.querySelector('svg')!;
    this.svg.classList.add('no-stand');
    this.svg.querySelectorAll<SVGPathElement>('path.flow').forEach((el) => this.flows.push({ el, key: el.dataset.rate! }));
    this.anomLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    this.anomLayer.classList.add('anom-layer');
    this.svg.append(this.anomLayer);

    legend.innerHTML = RESOURCES.map(
      (r) => `<span class="lg-item"><svg width="34" height="12" aria-hidden="true"><path class="pipe r-${r.id}" d="M2,6 H32"/><path class="flow r-${r.id} still" d="M2,6 H32"/></svg>${r.name}</span>`,
    ).join('') + '<span class="lg-item"><svg width="16" height="16" aria-hidden="true"><circle class="lg-bubble" cx="8" cy="8" r="6.5"/></svg>Sensor (live value beside it)</span>';

    const pick = (target: EventTarget | null) => {
      const mark = (target as Element | null)?.closest<SVGElement>('[data-anoms]');
      if (mark) return opts.onAnomalies(mark.dataset.anoms!.split(',').map(Number));
      const el = (target as Element | null)?.closest<SVGElement>('[data-comp]');
      if (!el) return;
      this.select(el.dataset.comp as ComponentId, el.dataset.ch === undefined ? undefined : Number(el.dataset.ch));
    };
    this.svg.addEventListener('click', (e) => pick(e.target));
    this.svg.addEventListener('keydown', (e) => {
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
      if (go) this.select(go.dataset.goto as ComponentId);
    });
    addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.visible && this.selected) this.select(null);
    });
  }

  /** Open the inspector on a part (null closes it). `focusCh` highlights one sensor card. */
  select(id: ComponentId | null, focusCh?: number): void {
    if (id !== this.selected) {
      this.selected = id;
      this.build();
    }
    this.svg.classList.toggle('has-selection', id !== null);
    const comp = id ? COMPONENT_BY_ID[id] : null;
    this.svg.querySelectorAll<SVGElement>('[data-comp]').forEach((el) => {
      const ch = el.dataset.ch === undefined ? null : Number(el.dataset.ch);
      const mine = el.dataset.comp === id || (ch !== null && !!comp?.sensors.includes(ch));
      el.classList.toggle('lit', mine);
    });
    if (focusCh !== undefined) {
      const card = this.cards.find((c) => c.ch === focusCh);
      if (card) {
        card.root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        card.root.classList.remove('flash');
        void card.root.offsetWidth; // restart the CSS animation
        card.root.classList.add('flash');
      }
    }
  }

  private build(): void {
    const id = this.selected;
    this.panel.hidden = id === null;
    this.panel.parentElement?.classList.toggle('inspecting', id !== null);
    this.cards = [];
    this.charts = [];
    if (!id) {
      this.panel.innerHTML = '';
      this.opts.onLayout();
      return;
    }
    const c = COMPONENT_BY_ID[id];
    const chips = (list: Array<{ id: ComponentId; via: Resource[] }>) =>
      list.length
        ? list.map((l) => `<button type="button" class="chip" data-goto="${l.id}">${l.via.map((v) => `<span class="sw r-${v}" title="${RESOURCE_BY_ID[v].name}"></span>`).join('')}${COMPONENT_BY_ID[l.id].name}<span class="via">${l.via.map((v) => RESOURCE_BY_ID[v].name.replace(/ \(.*\)/, '').toLowerCase()).join(', ')}</span></button>`).join('')
        : '<span class="muted">none</span>';
    const merge = (pairs: Array<{ id: ComponentId; via: Resource }>) => {
      const m = new Map<ComponentId, Resource[]>();
      for (const p of pairs) m.set(p.id, [...new Set([...(m.get(p.id) ?? []), p.via])]);
      return [...m].map(([k, via]) => ({ id: k, via }));
    };
    const inputs = merge(c.inputs.map((i) => ({ id: i.from, via: i.via })));
    const outputs = merge(outputsOf(id).map((o) => ({ id: o.to, via: o.via })));

    const sensorsHtml = c.compact
      ? `<table class="stats insp-table"><thead><tr><th scope="col">Channel</th><th scope="col">Now</th><th scope="col">σ</th><th scope="col">Status</th></tr></thead><tbody>${c.sensors
          .map((ch) => `<tr data-ch="${ch}"><td><b>${CHANNELS[ch].tag}</b> <span class="muted">${CHANNELS[ch].name}</span></td><td></td><td></td><td></td></tr>`)
          .join('')}</tbody></table>`
      : c.sensors
          .map((ch) => {
            const d = CHANNELS[ch];
            const derived = d.group === 'derived' ? '<span class="pill">GPU-derived</span>' : '';
            return `<article class="is-card" data-ch="${ch}">
              <div class="chart-head"><span class="chart-tag">${d.tag}</span><span class="chart-name">${d.name}</span>${derived}<span class="chart-now">—</span></div>
              <div class="chart-body is-chart"><canvas aria-label="${d.name} strip chart"></canvas><div class="axis-y"><span>—</span><span>—</span></div></div>
              <div class="is-stats">—</div>
            </article>`;
          })
          .join('');

    const faults = c.faults.map((k) => FAILURE_MODES[k]);
    const valves = c.valves ?? [];
    const standHtml =
      this.stand.reported && (valves.length || c.standState)
        ? `<section>
        <h3>Stand state <span class="muted">· reported by the source</span></h3>
        <table class="stats insp-table insp-valves"><tbody>${
          c.standState ? '<tr data-stand><td><b>Firing control</b></td><td class="v"></td></tr>' : ''
        }${valves.map((tag) => `<tr data-valve="${tag}"><td><b>${tag}</b> <span class="muted">${STAND_VALVE_BY_TAG[tag].name}</span></td><td class="v"></td></tr>`).join('')}</tbody></table>
      </section>`
        : '';
    this.panel.innerHTML = `
      <header class="insp-head">
        <div><span class="kicker">Inspector</span><h2>${c.name}</h2></div>
        <button type="button" class="insp-close" aria-label="Close inspector" title="Close (Esc)">✕</button>
      </header>
      <p class="what">${c.what}</p>
      <section class="insp-anoms" data-anom-section hidden>
        <h3>Anomalies <span class="muted">· from the failure detector</span></h3>
        <ul class="anom-list"></ul>
      </section>
      <section>
        <h3>Sensor readings <span class="muted" data-window></span></h3>
        ${c.sensorNote ? `<p class="note">${c.sensorNote}</p>` : ''}
        <div class="insp-sensors">${sensorsHtml}</div>
      </section>
      ${standHtml}
      <section>
        <h3>Connections</h3>
        <div class="links"><span class="dir">In</span><div>${chips(inputs)}</div><span class="dir">Out</span><div>${chips(outputs)}</div></div>
      </section>
      <section>
        <h3>How it affects the readings</h3>
        <ul class="bullets">${c.interactions.map((t) => `<li>${t}</li>`).join('')}</ul>
      </section>
      ${faults.length ? `<details class="insp-faults"><summary>Failures that start or show up here (${faults.length})</summary><ul class="bullets">${faults.map((f) => `<li><b>${f.name}.</b> ${f.summary}</li>`).join('')}</ul></details>` : ''}`;
    this.windowLabel = this.panel.querySelector('[data-window]');
    this.valveRows = Array.from(this.panel.querySelectorAll<HTMLElement>('tr[data-valve]')).map((row) => ({ tag: row.dataset.valve!, cell: row.querySelector('.v')! }));
    this.standCell = this.panel.querySelector('tr[data-stand] .v');

    if (c.compact) {
      this.panel.querySelectorAll<HTMLTableRowElement>('tr[data-ch]').forEach((row) => {
        const cells = Array.from(row.children) as HTMLElement[];
        this.cards.push({ ch: Number(row.dataset.ch), root: row, now: cells[1], stats: cells[2], cells });
      });
    } else {
      this.panel.querySelectorAll<HTMLElement>('.is-card').forEach((root) => {
        const ch = Number(root.dataset.ch);
        const canvas = root.querySelector('canvas')!;
        const channel = this.opts.channelOf(ch);
        if (channel >= 0) this.charts.push({ canvas, channel, color: hexToRgb(this.opts.colorOf(ch)) });
        this.cards.push({
          ch, root,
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
    const key = this.anomalies.map((a) => `${a.id}:${shownSeverity(a)}:${causeSummary(a)}`).join('|') + '#' + this.selected;
    if (key === this.anomKey) return;
    this.anomKey = key;
    const byMark = new Map<number, Anomaly[]>();
    for (const a of this.anomalies) {
      const m = markOf(a);
      if (m) byMark.set(m.ch, [...(byMark.get(m.ch) ?? []), a]);
    }
    this.anomLayer.innerHTML = [...byMark]
      .map(([ch, list]) => {
        const m = SENSOR_MARKS.find((k) => k.ch === ch)!;
        const sev = worstOf(list.map((a) => ({ ...a, severity: shownSeverity(a) })))!;
        const shape = sev === 'error' ? '<circle r="9"/>' : '<path d="M0,-10 L10,8 H-10 Z"/>';
        const count = list.length > 1 ? `<text class="anom-n" x="11" y="-7">${list.length}</text>` : '';
        const title = list.map((a) => `${a.title}. ${causeSummary(a)}`).join('\n');
        return `<g class="anom-mark ${sev}" data-anoms="${list.map((a) => a.id).join(',')}" transform="translate(${m.x + 14},${m.y - 15})" tabindex="0" role="button" aria-label="${list.length} anomal${list.length === 1 ? 'y' : 'ies'} on ${CHANNELS[ch].tag}: inspect"><title>${title.replace(/[<&]/g, '')}</title>${shape}<text class="anom-bang" y="${sev === 'error' ? 4 : 5}" text-anchor="middle">!</text>${count}</g>`;
      })
      .join('');
    const section = this.panel.querySelector<HTMLElement>('[data-anom-section]');
    if (!section || !this.selected) return;
    const comp = COMPONENT_BY_ID[this.selected];
    const mine = this.anomalies.filter((a) => a.comp === this.selected || a.channels.some((ch) => comp.sensors.includes(ch)));
    section.hidden = mine.length === 0;
    section.querySelector('ul')!.innerHTML = mine
      .map((a) => `<li><button type="button" class="anom-row" data-anoms="${a.id}">${sevIcon(shownSeverity(a))}<span><b>${a.title}</b><span class="muted">${causeSummary(a)}</span></span><span class="go">Inspect →</span></button></li>`)
      .join('');
  }

  /** New GPU readout (≈10 Hz): live values on the drawing, flow speeds, inspector numbers, the stand's discretes. */
  update(r: Readout, stand: StandView = { reported: false, state: null, forSeconds: null }): void {
    const rebuild = stand.reported !== this.stand.reported;
    this.stand = stand;
    if (rebuild && this.selected) this.build(); // the inspector gains (or loses) its stand-state section
    const open = (tag: string): boolean | null => (stand.state && tag in stand.state.valves ? stand.state.valves[tag] : null);
    const now = (ch: number) => r.now[ch].mean;
    // Flow speeds come from the sensors, so a fault that fools a sensor fools the drawing too, as it would on a real stand.
    const ox = flowFraction(now(CH.MDOT_OX), NOMINAL.ox_gps);
    const fu = flowFraction(now(CH.MDOT_FU), NOMINAL.fu_gps);
    const pc = flowFraction(now(CH.PC), NOMINAL.pc_psia);
    const cmd = now(CH.VALVE) > 0.5;
    Object.assign(this.rates, {
      ox: ox * NOMINAL_SPEED.ox,
      fu: fu * NOMINAL_SPEED.fu,
      'he-ox': ox * NOMINAL_SPEED.he,
      'he-fu': fu * NOMINAL_SPEED.he,
      he: ((ox + fu) / 2) * NOMINAL_SPEED.he,
      exhaust: pc * NOMINAL_SPEED.exhaust,
      power: NOMINAL_SPEED.power * 0.5,
      'valve-power': cmd ? NOMINAL_SPEED.power : 0,
      signal: NOMINAL_SPEED.signal,
      // reported discretes: purge gas and venting tanks flow while their valve is open
      n2: open('PG-401') ? NOMINAL_SPEED.n2 : 0,
      'vent-ox': open('VV-202') ? NOMINAL_SPEED.he : 0,
      'vent-fu': open('VV-302') ? NOMINAL_SPEED.he : 0,
    });
    for (const f of this.flows) f.el.classList.toggle('idle', !(this.rates[f.key] > 0));

    if (!this.visible) return;
    this.drawStand(stand);
    for (const m of SENSOR_MARKS) {
      const d = CHANNELS[m.ch];
      const el = this.svg.getElementById(`sv-${m.ch}`) as SVGTextElement;
      const v = m.rms ? r.now[m.ch].std : now(m.ch);
      el.textContent = m.ch === CH.VALVE ? (cmd ? 'OPEN' : 'CLOSED') : `${nf(v, m.rms ? 1 : d.decimals)} ${d.unit}`;
      const alarm = r.window[m.ch].exceedances > 0 || (m.also !== undefined && r.window[m.also].exceedances > 0);
      el.previousElementSibling?.classList.toggle('alarm', alarm);
      el.classList.toggle('alarm', alarm);
    }
    // A part turns red when a sensor drawn on it, or a value the GPU derives for it, is over a redline.
    const partAlarm = new Map<ComponentId, string[]>();
    for (const [ch, comp] of ALARM_HOME) {
      if (r.window[ch].exceedances > 0) partAlarm.set(comp, [...(partAlarm.get(comp) ?? []), CHANNELS[ch].tag]);
    }
    this.svg.querySelectorAll<SVGElement>('g.comp').forEach((g) => g.classList.toggle('alarm', partAlarm.has(g.dataset.comp as ComponentId)));
    const summary = [...partAlarm].map(([comp, tags]) => `<button type="button" class="chip alarm" data-goto="${comp}">${COMPONENT_BY_ID[comp].name} <span class="via">${tags.join(', ')}</span></button>`).join('');
    if (summary !== this.lastAlarmHtml) {
      this.lastAlarmHtml = summary;
      this.alarmBar.innerHTML = summary ? `<span class="icon" aria-hidden="true">⚠</span><span>Over redline in the ${r.window[0].windowSeconds.toFixed(0)} s ${r.view.live ? "up to now" : "before the playhead"}:</span>${summary}` : '<span class="icon ok" aria-hidden="true">✓</span><span>No part over a redline in the window</span>';
      this.alarmBar.classList.toggle('active', !!summary);
    }
    this.svg.getElementById('valve-ox')?.classList.toggle('open', cmd);
    this.svg.getElementById('valve-fu')?.classList.toggle('open', cmd);
    // every part with a thermocouple glows with the heat it reads, relative to its own expected range
    for (const g of HEAT_GLOWS) (this.svg.getElementById(g.id) as SVGElement).style.opacity = String(heatGlow(now(g.ch), g.coldC, g.hotC));
    (this.svg.getElementById('plume') as SVGElement).style.opacity = String(clamp(now(CH.PC) / NOMINAL.pc_psia, 0, 1));

    for (const row of this.valveRows) row.cell.textContent = this.valveText(row.tag, open(row.tag));
    if (this.standCell) this.standCell.textContent = stand.state?.stand ? STAND_STATES[stand.state.stand].label : 'not reported';

    if (!this.cards.length) return;
    if (this.windowLabel) this.windowLabel.textContent = r.view.live ? `· now = last 50 ms · stats over ${r.window[0].windowSeconds.toFixed(1)} s` : `· at the timeline playhead: now = the 50 ms before it · stats over ${r.window[0].windowSeconds.toFixed(1)} s`;
    for (const card of this.cards) {
      const d = CHANNELS[card.ch];
      const w = r.window[card.ch];
      const n = r.now[card.ch];
      const hasHi = Number.isFinite(d.limits.hi);
      const hasLo = Number.isFinite(d.limits.lo);
      const red = hasHi && hasLo ? `${d.limits.lo}–${d.limits.hi}` : hasHi ? `≤ ${d.limits.hi}` : hasLo ? `≥ ${d.limits.lo}` : '';
      const status = w.exceedances > 0 ? `<span class="badge">⚠ ${w.exceedances.toLocaleString('en-US')} over redline</span>` : red ? '<span class="ok">✓ in limits</span>' : '<span class="muted">no redline</span>';
      card.root.classList.toggle('alarm', w.exceedances > 0);
      // Vibration averages to ~0 g; its useful "now" number is the rms (σ of the last 50 ms).
      const vib = d.group === 'vibration';
      const nowV = vib ? n.std : n.mean;
      const unit = vib ? `${d.unit} rms` : d.unit;
      if (card.cells) {
        card.cells[1].textContent = `${nf(nowV, d.decimals)} ${unit}`;
        card.cells[2].textContent = nf(w.std, d.decimals + 1);
        card.cells[3].innerHTML = status;
        continue;
      }
      card.now.innerHTML = `${nf(nowV, d.decimals)}<small>${unit}</small>`;
      card.axisHi!.textContent = nf(w.axisHi, d.decimals);
      card.axisLo!.textContent = nf(w.axisLo, d.decimals);
      card.stats.innerHTML = `μ ${nf(w.mean, d.decimals)} · σ ${nf(w.std, d.decimals + 1)} · min ${nf(w.min, d.decimals)} · max ${nf(w.max, d.decimals)}${red ? ` · redline ${red}` : ''} · ${status}`;
    }
  }

  private valveText(tag: string, open: boolean | null): string {
    const v = STAND_VALVE_BY_TAG[tag];
    return open === null ? 'not reported' : open ? v.on : v.off;
  }

  /** The stand valves on the drawing. Hidden entirely for a source that has never reported discretes. */
  private drawStand(stand: StandView): void {
    this.svg.classList.toggle('no-stand', !stand.reported);
    this.svg.querySelectorAll<SVGGElement>('g.svalve').forEach((g) => {
      const tag = g.dataset.valve!;
      const open = stand.state && tag in stand.state.valves ? stand.state.valves[tag] : null;
      g.classList.toggle('open', open === true);
      g.classList.toggle('unknown', open === null);
      g.querySelector('title')!.textContent = `${tag} ${STAND_VALVE_BY_TAG[tag].name}: ${this.valveText(tag, open)}`;
      const st = g.querySelector('.v-state');
      if (st) st.textContent = this.valveText(tag, open);
    });
  }

  /** Every frame while visible: move the flow dashes. */
  tick(dt: number): void {
    if (!this.visible) return;
    for (const k in this.rates) this.offsets[k] = ((this.offsets[k] ?? 0) - this.rates[k] * dt) % 1000;
    for (const f of this.flows) f.el.style.strokeDashoffset = String(this.offsets[f.key] ?? 0);
  }
}
