/**
 * The Edit tab: see, edit, import and export the engine spec HotFire runs, in four sub-tabs
 * (engine: examples and the bundle file; channels; schematic; failures and simulation) under one
 * header that shows the draft's checks and applies or discards it.
 *
 * Edits go to a draft. Every keystroke re-runs the same checks a bundle file gets on import
 * (shared/spec/validate.ts), and the draft can be applied (kept in this browser, then the page
 * reloads on it) or exported as a `*.hotfire.json` bundle only when it passes them.
 */
import { EXAMPLES, clearSavedSpec, saveSpec, type ActiveSpec } from '../shared/spec/active-spec';
import type { EngineSpec } from '../shared/spec/types';
import { bundleFileName, serializeBundle, validateSpec } from '../shared/spec/validate';
import { checkFailures } from './detect/lua-host';
import { checkModules } from '../shared/spec/lua-modules';
import { ChannelSet } from '../shared/spec/channel-set';
import { SchematicEditor } from './schematic/editor';
import { ScriptsPanel } from './library/scripts-panel';
import { help } from '../shared/help';

/** The Edit tab's sub-tabs, by the id the page address uses (`#spec/schematic`): an icon, named on hover. */
const SUBS = [
  // a thrust chamber and its nozzle
  ['engine', 'Engine', '<path d="M9 3h6v6l4 9H5l4-9z"/><path d="M9 9h6M10 21h4"/>'],
  // signal traces
  ['channels', 'Channels', '<path d="M3 8h3l2-4 3 8 2-4h8"/><path d="M3 17h5l2 3 3-6 2 3h6"/>'],
  // two parts joined by a line
  ['schematic', 'Schematic', '<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M9 6h5a2 2 0 0 1 2 2v7"/>'],
  // a warning sign
  ['failures', 'Failures & simulation', '<path d="M10.3 4.2L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5M12 17.5h.01"/>'],
] as const;
const subIcon = (d: string) => `<svg class="tab-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
type Sub = (typeof SUBS)[number][0];

export interface SpecViewOptions {
  /** Example recordings by spec id (a URL the viewer can replay). */
  recordings: Record<string, string>;
  /** Replay a recording now (the running spec matches it). */
  play: (url: string) => void;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

type Kind = 'str' | 'num' | 'list' | 'coeffs';
type Obj = Record<string, unknown>;

/** Read a dotted path (`sensors.3.range.lo`). */
function getPath(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Obj)[k]), root);
}

/** Write a dotted path, creating objects on the way; `undefined` deletes the leaf and any object left empty. */
function setPath(root: Obj, path: string, value: unknown): void {
  const keys = path.split('.');
  const trail: Array<[Obj, string]> = [];
  let o: Obj = root;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== 'object' || o[k] === null) o[k] = {};
    trail.push([o, k]);
    o = o[k] as Obj;
  }
  const leaf = keys[keys.length - 1];
  if (value === undefined) {
    delete o[leaf];
    for (let i = trail.length - 1; i >= 0; i--) {
      const [parent, k] = trail[i];
      const child = parent[k] as Obj;
      if (Array.isArray(child) || Object.keys(child).length) break;
      delete parent[k];
    }
  } else o[leaf] = value;
}

export class SpecView {
  private draft: EngineSpec;
  private rendered = false;
  private sub: Sub = 'engine';
  private edited = false;
  private readonly running: EngineSpec;
  private readonly schem = new SchematicEditor({
    draft: () => this.draft,
    changed: () => {
      this.edited = true;
      this.updateStatus();
    },
  });

  private readonly scripts = new ScriptsPanel({
    draft: () => this.draft,
    changed: () => {
      this.edited = true;
      this.updateStatusSoon();
    },
    // a script's "go to definition" of a constant or a channel: its row on the Channels sub-tab
    reveal: (path) => {
      this.showSub('channels');
      const el = this.host.querySelector<HTMLInputElement>(`[data-k="${path}"]`);
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      el.select();
    },
  });

  constructor(
    private readonly host: HTMLElement,
    private readonly active: ActiveSpec,
    private readonly opts: SpecViewOptions,
  ) {
    this.running = active.set.spec;
    this.draft = clone(this.running);
    const asked = /^#spec\/(\w+)/.exec(location.hash)?.[1];
    if (SUBS.some(([id]) => id === asked)) this.sub = asked as Sub;
    host.addEventListener('input', (e) => this.onInput(e));
    host.addEventListener('change', (e) => this.onChange(e));
    host.addEventListener('click', (e) => this.onClick(e));
  }

  /** Build the tab the first time it is opened. */
  show(): void {
    if (this.rendered) return;
    this.rendered = true;
    this.render();
  }

  private render(): void {
    const scroll = window.scrollY;
    const a = this.active;
    const run = this.running;
    const origin = a.origin === 'saved' ? 'saved in this browser' : a.origin === 'url' ? 'chosen by the page address' : 'built-in example';
    const recording = this.opts.recordings[run.id];
    const intro = `An engine spec describes one engine and its stand: the sensors (a unique ID, unit, range, calibration, redlines and the reading expected while firing), the channels the GPU derives from them with a formula, the constants those formulas use, and which channels head the Telemetry tab. It also holds the engine's schematic, the failure library the detector runs and, optionally, the Game Master's simulation of the engine. It travels as one <code>.hotfire.json</code> bundle file. Edits go to a draft: <b>Apply</b> keeps it in this browser and reloads HotFire on it.`;
    this.host.innerHTML = `
      <section class="panel spec-head">
        <h2 class="sr-only">Engine spec: running ${esc(run.name)} (${origin})</h2>
        <div class="spec-title">
          <div class="spec-status" id="spec-status" role="status" aria-live="polite"></div>
          <div class="inline-row">
            <button type="button" data-act="discard" title="Forget the draft's edits">Discard</button>
            <button type="button" class="primary" data-act="apply" title="Keep this spec in this browser and reload HotFire on it">Apply</button>
          </div>
        </div>
        ${a.problem ? `<p class="spec-problem">⚠ ${esc(a.problem)}</p>` : ''}
        <div class="tabs spec-subs" role="tablist" aria-label="Edit">${SUBS.map(([id, label, icon]) => `<button type="button" role="tab" data-sub="${id}" aria-label="${label}" data-tip="${label}" aria-selected="${id === this.sub}"${id === this.sub ? '' : ' tabindex="-1"'}>${subIcon(icon)}</button>`).join('')}</div>
      </section>
      <section class="panel spec-engine-pane" data-pane="engine"${this.sub === 'engine' ? '' : ' hidden'}>
        <div class="spec-title">
          <h2>Engine <span class="muted">· running <b>${esc(run.name)}</b>, ${origin}</span> ${help(intro)}</h2>
          <div class="inline-row">
            ${recording ? `<button type="button" data-act="play" title="Replay this engine's example recording">▶ Example run</button>` : ''}
            <button type="button" data-act="import-open" title="Load a .hotfire.json bundle into the editor">Import…</button><input type="file" accept=".json,application/json" data-act="import" hidden />
            <button type="button" data-act="export" title="Download the draft as one bundle file">Export</button>
          </div>
        </div>
        <h3>Examples</h3>
        <div class="spec-examples">${EXAMPLES.map((ex) => this.exampleCard(ex.spec, ex.blurb)).join('')}</div>
      </section>
      <section class="panel spec-edit" data-pane="channels"${this.sub === 'channels' ? '' : ' hidden'}>${this.editor()}</section>
      <section class="panel spec-schem" id="spec-schem" data-pane="schematic" aria-label="Schematic editor"${this.sub === 'schematic' ? '' : ' hidden'}></section>
      <section class="panel spec-scripts" id="spec-scripts" data-pane="failures" aria-label="Failure library and simulation"${this.sub === 'failures' ? '' : ' hidden'}></section>`;
    this.schem.mount(this.host.querySelector<HTMLElement>('#spec-schem')!);
    this.scripts.mount(this.host.querySelector<HTMLElement>('#spec-scripts')!);
    this.updateStatus();
    window.scrollTo({ top: scroll });
  }

  private exampleCard(spec: EngineSpec, blurb: string): string {
    const isRunning = spec.id === this.running.id;
    /** The running spec is this example with saved edits. */
    const edited = isRunning && serializeBundle(this.running) !== serializeBundle(spec);
    return `<article class="spec-example${isRunning ? ' running' : ''}">
      <h3>${esc(spec.name)} ${isRunning ? `<span class="tag-running">${edited ? 'running, edited' : 'running'}</span>` : ''} ${help(`${esc(blurb)}<br><span class="muted">${spec.sensors.length} sensors · ${spec.derived.length} derived · <code>${esc(spec.id)}</code></span>`)}</h3>
      <div class="inline-row">
        ${isRunning && !edited ? '' : `<button type="button" data-act="run" data-id="${esc(spec.id)}" title="${isRunning ? 'Forget the saved edits and run the built-in example' : 'Run this example'}">${isRunning ? 'Restore the original' : 'Run it'}</button>`}
        <button type="button" data-act="edit-example" data-id="${esc(spec.id)}">Edit a copy</button>
      </div>
    </article>`;
  }

  // ── the editor tables ────────────────────────────────────────────────────
  private field(path: string, kind: Kind, attrs: { label: string; cls?: string; placeholder?: string; rerender?: boolean }): string {
    const v = getPath(this.draft, path);
    const text = kind === 'list' || kind === 'coeffs' ? (Array.isArray(v) ? v.join(', ') : '') : v ?? '';
    const type = kind === 'num' ? 'text" inputmode="decimal' : 'text';
    return `<input class="field ${attrs.cls ?? ''}" type="${type}" data-k="${path}" data-kind="${kind}"${attrs.rerender ? ' data-rerender' : ''} value="${esc(text)}" aria-label="${esc(attrs.label)}"${attrs.placeholder ? ` placeholder="${esc(attrs.placeholder)}"` : ''} spellcheck="false" />`;
  }

  private select(path: string, options: Array<[string, string]>, label: string, rerender = false): string {
    const v = String(getPath(this.draft, path) ?? '');
    return `<select class="field" data-k="${path}" data-kind="str"${rerender ? ' data-rerender' : ''} aria-label="${esc(label)}">${options
      .map(([val, text]) => `<option value="${esc(val)}"${val === v ? ' selected' : ''}>${esc(text)}</option>`)
      .join('')}</select>`;
  }

  private remove(list: string, i: number, what: string): string {
    return `<button type="button" class="row-del" data-act="del" data-list="${list}" data-i="${i}" aria-label="Remove ${esc(what)}" title="Remove">✕</button>`;
  }

  private editor(): string {
    const d = this.draft;
    const groups: Array<[string, string]> = d.groups.map((g) => [g.id, g.name || g.id]);
    const sensorIds: Array<[string, string]> = [['', '(none)'], ...d.sensors.map((s): [string, string] => [s.id, s.id])];
    const common = (list: 'sensors' | 'derived', i: number) => {
      const p = `${list}.${i}`;
      return `
        <td>${this.field(`${p}.id`, 'str', { label: 'ID', cls: 'mono w-id', rerender: true })}</td>
        <td>${this.field(`${p}.tag`, 'str', { label: 'Tag', cls: 'mono w-tag', placeholder: getPath(d, `${p}.id`) as string })}</td>
        <td>${this.field(`${p}.name`, 'str', { label: 'Name', cls: 'w-name' })}</td>
        <td>${this.field(`${p}.unit`, 'str', { label: 'Unit', cls: 'w-unit' })}</td>
        <td>${this.select(`${p}.group`, groups, 'Group')}</td>`;
    };
    const limits = (p: string) => `
        <td>${this.field(`${p}.redline.lo`, 'num', { label: 'Redline low', cls: 'w-num' })}</td>
        <td>${this.field(`${p}.redline.hi`, 'num', { label: 'Redline high', cls: 'w-num' })}</td>
        <td class="nowrap">${this.field(`${p}.expected.firing.value`, 'num', { label: 'Expected while firing', cls: 'w-num' })} ± ${this.field(`${p}.expected.firing.tolerance`, 'num', { label: 'Tolerance while firing', cls: 'w-num' })}</td>
        <td>${this.field(`${p}.display.decimals`, 'num', { label: 'Decimals', cls: 'w-dec', placeholder: '1' })}</td>`;

    const sensorRows = d.sensors
      .map((s, i) => {
        const p = `sensors.${i}`;
        const cal = s.calibration?.type ?? 'linear';
        return `<tr>
          ${common('sensors', i)}
          <td class="nowrap">${this.field(`${p}.range.lo`, 'num', { label: 'Range low', cls: 'w-num' })} … ${this.field(`${p}.range.hi`, 'num', { label: 'Range high', cls: 'w-num' })}</td>
          <td>${this.select(`${p}.calibration.type`, [['linear', 'linear'], ['quadratic', 'quadratic'], ['polynomial', 'polynomial']], 'Calibration', true)}${
            cal === 'polynomial' ? `<br />${this.field(`${p}.calibration.coefficients`, 'coeffs', { label: 'Polynomial coefficients c0, c1, c2, c3', cls: 'mono w-coef', placeholder: 'c0, c1, c2, c3' })}` : ''
          }</td>
          ${limits(p)}
          <td>${this.field(`${p}.aliases`, 'list', { label: 'Other column names', cls: 'mono w-alias', placeholder: 'none' })}</td>
          <td>${this.remove('sensors', i, s.id)}</td>
        </tr>`;
      })
      .join('');
    const derivedRows = d.derived
      .map((c, i) => {
        const p = `derived.${i}`;
        return `<tr>
          ${common('derived', i)}
          <td>${this.field(`${p}.expression`, 'str', { label: 'Formula', cls: 'mono w-expr' })}</td>
          <td>${this.field(`${p}.when`, 'str', { label: 'Only where', cls: 'mono w-expr', placeholder: 'always' })}</td>
          ${limits(p)}
          <td>${this.remove('derived', i, c.id)}</td>
        </tr>`;
      })
      .join('');
    const constRows = d.constants
      .map((c, i) => {
        const p = `constants.${i}`;
        return `<tr>
          <td>${this.field(`${p}.id`, 'str', { label: 'ID', cls: 'mono w-id' })}</td>
          <td>${this.field(`${p}.value`, 'num', { label: 'Value', cls: 'w-val' })}</td>
          <td>${this.field(`${p}.unit`, 'str', { label: 'Unit', cls: 'w-unit' })}</td>
          <td>${this.field(`${p}.description`, 'str', { label: 'Description', cls: 'w-desc' })}</td>
          <td>${this.remove('constants', i, c.id)}</td>
        </tr>`;
      })
      .join('');
    const groupRows = d.groups
      .map((g, i) => {
        const p = `groups.${i}`;
        return `<tr>
          <td>${this.field(`${p}.id`, 'str', { label: 'ID', cls: 'mono w-id', rerender: true })}</td>
          <td>${this.field(`${p}.name`, 'str', { label: 'Title', cls: 'w-desc', rerender: true })}</td>
          <td><span class="swatch-lg" style="background:${esc(g.color ?? 'transparent')}"></span>${this.field(`${p}.color`, 'str', { label: 'Colour', cls: 'mono w-tag', placeholder: 'auto', rerender: true })}</td>
          <td>${this.remove('groups', i, g.id)}</td>
        </tr>`;
      })
      .join('');
    const head = (cols: string[]) => `<thead><tr>${cols.map((c) => `<th scope="col">${c}</th>`).join('')}<th scope="col"><span class="sr-only">Remove</span></th></tr></thead>`;
    const commonCols = ['ID', 'Tag', 'Name', 'Unit', 'Group'];
    const limitCols = ['Redline lo', 'Redline hi', 'Expected firing ± tol', 'Dec.'];
    return `
      <fieldset class="spec-engine">
        <label>ID ${this.field('id', 'str', { label: 'Spec ID', cls: 'mono' })}</label>
        <label>Name ${this.field('name', 'str', { label: 'Engine name', cls: 'w-wide' })}</label>
        <label class="grow">Description ${this.field('description', 'str', { label: 'Description', cls: 'w-full' })}</label>
      </fieldset>

      <h3>Sensors <span class="muted">· ${d.sensors.length}</span> ${help('In the order a source sends them in when it names no columns.')}</h3>
      <div class="table-scroll"><table class="spec-table">${head([...commonCols, 'Range', 'Calibration', ...limitCols, 'Other column names'])}<tbody>${sensorRows}</tbody></table></div>
      <button type="button" data-act="add" data-list="sensors">+ Add sensor</button>

      <h3>Derived channels <span class="muted">· ${d.derived.length}</span> ${help('Computed per sample on the GPU. Formulas are Lua expressions (+ − * / % ^, and, or, not, math.sqrt, math.min, …). <b>Only where</b> writes 0 where it is false.')}</h3>
      <div class="table-scroll"><table class="spec-table">${head([...commonCols, 'Formula', 'Only where', ...limitCols])}<tbody>${derivedRows}</tbody></table></div>
      <button type="button" data-act="add" data-list="derived">+ Add derived channel</button>

      <div class="spec-cols">
        <div>
          <h3>Constants ${help('Named numbers the formulas use.')}</h3>
          <div class="table-scroll"><table class="spec-table">${head(['ID', 'Value', 'Unit', 'Description'])}<tbody>${constRows}</tbody></table></div>
          <button type="button" data-act="add" data-list="constants">+ Add constant</button>
        </div>
        <div>
          <h3>Groups ${help('Chart sections, in order.')}</h3>
          <div class="table-scroll"><table class="spec-table">${head(['ID', 'Title', 'Colour'])}<tbody>${groupRows}</tbody></table></div>
          <button type="button" data-act="add" data-list="groups">+ Add group</button>
        </div>
      </div>

      <h3>Roles and headline</h3>
      <fieldset class="spec-engine">
        <label>Firing command (0/1) ${this.select('roles.firingCommand', sensorIds, 'Firing command sensor')}</label>
        <label>Vibration spectrum ${this.select('roles.spectrum', sensorIds, 'Spectrum sensor')}</label>
        <label class="grow">Headline gauges, in order ${this.field('headline', 'list', { label: 'Headline channel ids', cls: 'mono w-full', placeholder: 'PC, LC_F, …' })}</label>
      </fieldset>`;
  }

  // ── events ───────────────────────────────────────────────────────────────
  private parse(kind: Kind, raw: string): unknown {
    const t = raw.trim();
    if (kind === 'str') return t === '' ? undefined : t;
    if (kind === 'num') {
      if (t === '') return undefined;
      const n = Number(t);
      return Number.isFinite(n) ? n : t; // leave a bad number in, so the checks name it
    }
    const parts = t === '' ? [] : t.split(',').map((x) => x.trim()).filter(Boolean);
    if (kind === 'coeffs') return parts.map((x) => (Number.isFinite(Number(x)) ? Number(x) : x));
    return parts.length ? parts : kind === 'list' ? [] : undefined;
  }

  private write(el: HTMLInputElement | HTMLSelectElement): void {
    const path = el.dataset.k!;
    let value = this.parse(el.dataset.kind as Kind, el.value);
    // optional single-valued fields: empty means absent
    if (path.startsWith('roles.') && value === '') value = undefined;
    if (/^(sensors|derived)\.\d+\.aliases$/.test(path) && Array.isArray(value) && !value.length) value = undefined;
    if (path.endsWith('.calibration.type')) {
      const i = Number(path.split('.')[1]);
      const s = this.draft.sensors[i];
      s.calibration =
        value === 'polynomial' ? { type: 'polynomial', coefficients: [s.range.lo, (s.range.hi - s.range.lo) / 65535, 0, 0] } : value === 'quadratic' ? { type: 'quadratic' } : undefined;
      if (!s.calibration) delete s.calibration;
    } else if (path === 'description' && value === undefined) delete this.draft.description;
    else setPath(this.draft as unknown as Obj, path, value);
    this.edited = true;
  }

  private onInput(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (!el.dataset?.k || el.tagName === 'SELECT') return;
    this.write(el);
    this.updateStatus();
  }

  private onChange(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (el.dataset?.act === 'import') {
      const f = el.files?.[0];
      el.value = '';
      if (f) void f.text().then((t) => this.importText(t, f.name));
      return;
    }
    if (!el.dataset?.k) return;
    if (el.tagName === 'SELECT') {
      this.write(el);
      this.updateStatus();
    }
    // a changed id or group name shows up in other rows' pickers
    if ('rerender' in el.dataset) this.render();
  }

  private onClick(e: Event): void {
    const tab = (e.target as HTMLElement).closest<HTMLElement>('.spec-subs [data-sub]');
    if (tab) return this.showSub(tab.dataset.sub as Sub);
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b || b.tagName === 'INPUT') return;
    const d = this.draft as unknown as Record<string, unknown[]>;
    switch (b.dataset.act) {
      case 'import-open':
        this.host.querySelector<HTMLInputElement>('input[data-act="import"]')?.click();
        break;
      case 'del':
        d[b.dataset.list!].splice(Number(b.dataset.i), 1);
        this.edited = true;
        this.render();
        break;
      case 'add':
        d[b.dataset.list!].push(this.blank(b.dataset.list!));
        this.edited = true;
        this.render();
        break;
      case 'discard':
        this.draft = clone(this.running);
        this.edited = false;
        this.render();
        break;
      case 'edit-example': {
        const ex = EXAMPLES.find((x) => x.spec.id === b.dataset.id);
        if (ex) {
          this.draft = clone(ex.spec);
          this.edited = true;
          this.render();
        }
        break;
      }
      case 'run': {
        const ex = EXAMPLES.find((x) => x.spec.id === b.dataset.id);
        if (!ex) break;
        if (ex === EXAMPLES[0]) clearSavedSpec();
        else saveSpec(ex.spec);
        this.reload();
        break;
      }
      case 'apply': {
        const c = validateSpec(this.draft);
        if (!c.spec) break;
        saveSpec(c.spec);
        this.reload();
        break;
      }
      case 'export': {
        const c = validateSpec(this.draft);
        if (!c.spec) break;
        const url = URL.createObjectURL(new Blob([serializeBundle(c.spec)], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = bundleFileName(c.spec);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        break;
      }
      case 'play': {
        const url = this.opts.recordings[this.running.id];
        if (url) this.opts.play(url);
        break;
      }
    }
  }

  private showSub(sub: Sub): void {
    this.sub = sub;
    for (const t of this.host.querySelectorAll<HTMLElement>('.spec-subs [data-sub]')) {
      const on = t.dataset.sub === sub;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    }
    for (const p of this.host.querySelectorAll<HTMLElement>('[data-pane]')) p.hidden = p.dataset.pane !== sub;
    history.replaceState(null, '', `${location.pathname}${location.search}#spec/${sub}`);
  }

  /** Reload on the saved spec, at this tab, without the URL's ?engine= choice. */
  private reload(): void {
    const params = new URLSearchParams(location.search);
    params.delete('engine');
    const q = params.toString();
    history.replaceState(null, '', `${location.pathname}${q ? `?${q}` : ''}#spec/${this.sub}`);
    location.reload();
  }

  private blank(list: string): unknown {
    const d = this.draft;
    const group = d.groups[0]?.id ?? '';
    const fresh = (prefix: string, taken: string[]) => {
      let n = 1;
      while (taken.includes(`${prefix}${n}`)) n++;
      return `${prefix}${n}`;
    };
    const ids = [...d.sensors, ...d.derived, ...d.constants].map((x) => x.id);
    switch (list) {
      case 'sensors':
        return { id: fresh('SENSOR_', ids), name: 'New sensor', unit: '', group, range: { lo: 0, hi: 100 } };
      case 'derived':
        return { id: fresh('CALC_', ids), name: 'New derived channel', unit: '', group, expression: d.sensors[0]?.id ?? '0' };
      case 'constants':
        return { id: fresh('k', ids), value: 1 };
      default:
        return { id: fresh('group', d.groups.map((g) => g.id)), name: 'New group' };
    }
  }

  private importText(text: string, name: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      this.showStatus([`${name} is not valid JSON: ${(e as Error).message}`]);
      return;
    }
    const o = json as Partial<EngineSpec> | null;
    if (!o || typeof o !== 'object' || !Array.isArray(o.sensors) || !Array.isArray(o.groups)) {
      this.showStatus([`${name} is not a HotFire engine spec (no sensors or groups).`]);
      return;
    }
    // load it even if it fails a check, so the problems can be fixed here
    this.draft = { constants: [], derived: [], roles: {}, headline: [], ...o } as EngineSpec;
    this.edited = true;
    this.render();
  }

  // ── validation status ────────────────────────────────────────────────────
  private statusRun = 0;
  private statusTimer = 0;
  /** After a burst of script edits: compiling a whole failure library on every keystroke would lag. */
  private updateStatusSoon(): void {
    clearTimeout(this.statusTimer);
    this.statusTimer = window.setTimeout(() => this.updateStatus(), 300);
  }

  private updateStatus(): void {
    const c = validateSpec(this.draft);
    this.showStatus(c.errors);
    // the failure library's Lua is compiled too, off the click: a syntax error there stops apply and export like any other
    const run = ++this.statusRun;
    const spec = c.spec;
    // and every Lua module, the Game Master's too (the detector compiles only its own side's)
    if (spec)
      void Promise.all([spec.failures ? checkFailures(new ChannelSet(spec), spec.failures) : [], checkModules(spec)]).then(([a, b]) => {
        const errors = [...new Set([...b, ...a])];
        if (run === this.statusRun && errors.length) this.showStatus(errors);
      });
  }

  private showStatus(errors: string[]): void {
    const el = this.host.querySelector<HTMLElement>('#spec-status');
    if (!el) return;
    const d = this.draft;
    const ok = errors.length === 0;
    el.className = `spec-status ${ok ? 'ok' : 'bad'}`;
    el.innerHTML = ok
      ? `✓ Valid · ${d.sensors.length} sensors · ${d.derived.length} derived · ${d.constants.length} constants${d.failures ? ` · ${d.failures.rules.length} rules` : ''}${d.simulation ? ` · ${d.failures?.modes.filter((m) => m.symptoms).length ?? 0} injectable failures` : ''}${this.edited ? ' · <b>edited, not applied</b>' : ''}`
      : `<b>⚠ ${errors.length} problem${errors.length === 1 ? '' : 's'}</b><ul>${errors
          .slice(0, 12)
          .map((x) => `<li>${esc(x)}</li>`)
          .join('')}${errors.length > 12 ? `<li>… and ${errors.length - 12} more</li>` : ''}</ul>`;
    for (const act of ['apply', 'export']) {
      const b = this.host.querySelector<HTMLButtonElement>(`[data-act="${act}"]`);
      if (b) b.disabled = !ok;
    }
    const dirty = this.host.querySelector('#spec-dirty');
    if (dirty) dirty.textContent = this.edited ? '· edited, not applied' : '';
  }
}
