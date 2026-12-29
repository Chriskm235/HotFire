/**
 * The Engine spec tab's failure library and script editor.
 *
 * A list on the left holds the failure modes and the rules, each with its scripts under it, then
 * the shared library and the simulation's model. A failure mode or a rule opens as a form: its
 * names, texts and settings, a rule's candidate causes, a mode's Game Master symptoms and knobs,
 * and buttons to add, duplicate, move and delete. A script opens as blocks or as Lua; both views
 * edit the same Lua in the draft, and the blocks are made from it each time a script is opened.
 *
 * Blockly is loaded the first time the block view is shown.
 */
import { FAILURE_CATEGORIES, type EngineSpec, type FailureModeDef, type RuleDef } from '../../shared/spec/types';
import { episodeWords } from '../../shared/spec/failures';
import { LuaSyntaxError, parseLua } from './lua-parse';
import type { BlockEditor, ScriptKind } from './block-editor';
import * as lib from './library-edit';

export interface ScriptsHost {
  draft(): EngineSpec;
  /** Something in the draft changed. */
  changed(): void;
}

interface Script {
  /** Dotted path of the Lua in the spec */
  path: string;
  label: string;
  kind: ScriptKind;
  /** Text fields shown with it: [dotted path, label, long] */
  texts: Array<[string, string, boolean]>;
  /** Heading it is listed under */
  group: string;
  /** May be absent (a test, a symptom script) */
  optional: boolean;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
type Obj = Record<string, unknown>;
const getPath = (root: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Obj)[k]), root);

/** Write a dotted path; `undefined` deletes the leaf and any object left empty on the way. */
function setPath(root: Obj, path: string, value: unknown): void {
  const keys = path.split('.');
  const trail: Array<[Obj, string]> = [];
  let o = root;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== 'object' || o[k] === null) o[k] = {};
    trail.push([o, k]);
    o = o[k] as Obj;
  }
  const leaf = keys[keys.length - 1];
  if (value !== undefined) {
    o[leaf] = value;
    return;
  }
  delete o[leaf];
  for (let i = trail.length - 1; i >= 0; i--) {
    const [parent, k] = trail[i];
    const child = parent[k] as Obj;
    if (Array.isArray(child) || Object.keys(child).length) break;
    delete parent[k];
  }
}

/** Every script of a spec, in the order the panel lists them. */
export function scriptsOf(spec: EngineSpec): Script[] {
  const out: Script[] = [];
  const f = spec.failures;
  if (f) {
    out.push({ path: 'failures.library', label: 'Shared library', kind: 'detector', texts: [], group: 'Failure library', optional: true });
    f.rules.forEach((r, i) => {
      const at = `failures.rules.${i}`;
      out.push({ path: `${at}.check`, label: `${r.id} · check`, kind: 'detector', texts: [[`${at}.title`, 'Title', false]], group: 'Rules', optional: false });
      r.candidates.forEach((c, j) =>
        out.push({
          path: `${at}.candidates.${j}.test`,
          label: `${r.id} · test: ${c.mode}`,
          kind: 'detector',
          texts: [[`${at}.candidates.${j}.because`, 'Because', true]],
          group: 'Rules',
          optional: true,
        }),
      );
    });
    f.modes.forEach((m, i) => {
      if (!m.symptoms) return;
      const at = `failures.modes.${i}`;
      const texts: Array<[string, string, boolean]> = [[`${at}.symptoms.clues`, 'Clues', true]];
      out.push({ path: `${at}.symptoms.physics`, label: `${m.id} · physics`, kind: 'simulation', texts, group: 'Failure symptoms (Game Master)', optional: true });
      out.push({ path: `${at}.symptoms.sensors`, label: `${m.id} · sensors`, kind: 'simulation', texts, group: 'Failure symptoms (Game Master)', optional: true });
    });
  }
  if (spec.simulation) out.push({ path: 'simulation.model', label: 'Model', kind: 'simulation', texts: [], group: 'Simulation (Game Master)', optional: false });
  return out;
}

/** One line of the list: a form (`mode:3`, `rule:5`) or a script (its path). */
interface Entry {
  key: string;
  label: string;
  group: string;
  sub: boolean;
  /** Text the filter matches */
  find: string;
}

function entriesOf(spec: EngineSpec): Entry[] {
  const out: Entry[] = [];
  const f = spec.failures ?? { modes: [], rules: [] };
  f.modes.forEach((m, i) => {
    out.push({ key: `mode:${i}`, label: m.id, group: 'Failure modes', sub: false, find: `${m.id} ${m.name}` });
    if (m.symptoms)
      for (const k of ['physics', 'sensors'])
        out.push({ key: `failures.modes.${i}.symptoms.${k}`, label: `${k} symptoms`, group: 'Failure modes', sub: true, find: `${m.id} ${m.name} ${k}` });
  });
  f.rules.forEach((r, i) => {
    out.push({ key: `rule:${i}`, label: r.id, group: 'Rules', sub: false, find: `${r.id} ${r.title}` });
    out.push({ key: `failures.rules.${i}.check`, label: 'check', group: 'Rules', sub: true, find: `${r.id} ${r.title} check` });
    r.candidates.forEach((c, j) => out.push({ key: `failures.rules.${i}.candidates.${j}.test`, label: `test: ${c.mode}`, group: 'Rules', sub: true, find: `${r.id} ${r.title} test ${c.mode}` }));
  });
  if (spec.failures) {
    out.push({ key: 'lib:firing', label: 'Firing and the log', group: 'Whole library', sub: false, find: 'firing log milestones episodes wording steady' });
    out.push({ key: 'failures.library', label: 'Shared library', group: 'Whole library', sub: false, find: 'shared library' });
  }
  if (spec.simulation) {
    const g = 'Simulation (Game Master)';
    out.push({ key: 'sim:sequence', label: 'Test sequence', group: g, sub: false, find: 'test sequence phases rates console' });
    out.push({ key: 'sim:presets', label: 'Quick anomalies', group: g, sub: false, find: 'quick anomalies presets' });
    out.push({ key: 'simulation.model', label: 'Model', group: g, sub: false, find: 'model' });
  }
  return out;
}

type Kind = 'str' | 'opt' | 'num' | 'list' | 'optlist' | 'bool' | 'notfalse' | 'tri' | 'options' | 'json';
const SIM = 'Simulation (Game Master)';

export class ScriptsPanel {
  private host: HTMLElement | null = null;
  private selected = '';
  private view: 'blocks' | 'lua' = 'blocks';
  private editor: BlockEditor | null = null;
  private loading: Promise<typeof import('./block-editor')> | null = null;
  private filter = '';
  /** A delete button waiting for its second click */
  private armed = '';
  private armTimer = 0;

  constructor(private readonly spec: ScriptsHost) {}

  /** Draw into `host` (the tab re-renders: the old block workspace goes with its element). */
  mount(host: HTMLElement): void {
    this.editor?.dispose();
    this.editor = null;
    this.host = host;
    const d = this.spec.draft();
    const entries = entriesOf(d);
    if (!entries.some((e) => e.key === this.selected)) this.selected = entries[0]?.key ?? '';
    host.innerHTML = `
      <h2>Failure library, simulation and scripts <span class="muted">· failure modes, rules, the Game Master's test sequence and quick anomalies, and their Lua as blocks or as Lua</span></h2>
      <p class="muted">A <b>failure mode</b> is a possible cause; a <b>rule</b> is an anomaly the detector looks for, with the causes that could explain it. Every check, test, symptom and model is Lua (<a href="https://github.com/Chriskm235/HotFire/blob/main/docs/FAILURES.md" target="_blank" rel="noopener">failure library</a>, <a href="https://github.com/Chriskm235/HotFire/blob/main/docs/SIMULATION.md" target="_blank" rel="noopener">simulation</a>). The block view is made from that Lua each time a script is opened and writes Lua back as you edit, so the bundle file stays plain Lua. Moving blocks around or only looking changes nothing.</p>
      <div class="scripts">
        <nav class="scripts-list" aria-label="Failure modes, rules and scripts">
          <input class="field scripts-filter" type="search" placeholder="Filter" aria-label="Filter the list" value="${esc(this.filter)}" />
          <div class="scripts-items"></div>
        </nav>
        <div class="scripts-main">
          <div class="scripts-head"></div>
          <div class="scripts-editor">
            <div class="scripts-tabs" role="tablist">
              <button type="button" role="tab" data-view="blocks">Blocks</button>
              <button type="button" role="tab" data-view="lua">Lua</button>
              <span class="scripts-note" role="status" aria-live="polite"></span>
            </div>
            <div class="scripts-blocks"></div>
            <textarea class="scripts-lua" spellcheck="false" aria-label="Lua"></textarea>
          </div>
        </div>
      </div>`;
    host.addEventListener('click', this.onClick);
    host.querySelector('.scripts-filter')!.addEventListener('input', (e) => {
      this.filter = (e.target as HTMLInputElement).value;
      this.drawList();
    });
    host.querySelector('.scripts-tabs')!.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-view]');
      if (b) this.setView(b.dataset.view as 'blocks' | 'lua');
    });
    host.querySelector('.scripts-lua')!.addEventListener('input', (e) => {
      const text = (e.target as HTMLTextAreaElement).value;
      this.writeScript(text);
      this.syntaxNote(text);
    });
    const head = host.querySelector<HTMLElement>('.scripts-head')!;
    head.addEventListener('input', (e) => this.onField(e, false));
    head.addEventListener('change', (e) => this.onField(e, true));
    this.drawList();
    this.open(this.selected);
  }

  private text(path: string): string {
    return String(getPath(this.spec.draft(), path) ?? '');
  }

  private script(): Script | undefined {
    return scriptsOf(this.spec.draft()).find((s) => s.path === this.selected);
  }

  // ── the list ──────────────────────────────────────────────────────────────
  private drawList(): void {
    const list = this.host?.querySelector('.scripts-items');
    if (!list) return;
    const d = this.spec.draft();
    const q = this.filter.trim().toLowerCase();
    const add: Record<string, string> = {
      'Failure modes': `<button type="button" class="lib-add" data-do="add-mode" title="Add a failure mode">+ mode</button>`,
      Rules: `<button type="button" class="lib-add" data-do="add-rule" title="Add a rule">+ rule</button>`,
      [SIM]: d.simulation ? '' : `<button type="button" class="lib-add" data-do="start-sim" title="Give this engine a Game Master simulation">+ start</button>`,
    };
    let group = '';
    let html = '';
    const groups = ['Failure modes', 'Rules', SIM];
    for (const e of entriesOf(d)) {
      if (q && !e.find.toLowerCase().includes(q)) continue;
      if (e.group !== group) {
        group = e.group;
        html += `<h4>${esc(group)}${add[group] ?? ''}</h4>`;
      }
      const isScript = !/^(mode|rule|sim|lib):/.test(e.key);
      const empty = isScript && !this.text(e.key).trim();
      html += `<button type="button" class="${e.key === this.selected ? 'on' : ''}${empty ? ' empty' : ''}${e.sub ? ' sub' : ''}" data-key="${esc(e.key)}" title="${esc(e.label)}${empty ? ' (none yet)' : ''}">${esc(e.label)}</button>`;
    }
    // a group with nothing in it still offers its + button
    const none: Record<string, string> = {
      'Failure modes': d.failures ? 'None yet.' : 'No failure library yet: HotFire checks the redlines but runs no detector.',
      Rules: 'None yet.',
      [SIM]: 'None: the Game Master cannot run this engine.',
    };
    for (const g of groups) if (!html.includes(`<h4>${esc(g)}`) && !q) html += `<h4>${esc(g)}${add[g]}</h4><p class="muted lib-none">${none[g]}</p>`;
    list.innerHTML = html || '<p class="muted">Nothing matches.</p>';
  }

  // ── opening an item ─────────────────────────────────────────────────────────
  private open(key: string): void {
    this.selected = key;
    this.armed = '';
    this.drawList();
    const h = this.host;
    if (!h) return;
    const head = h.querySelector<HTMLElement>('.scripts-head')!;
    const editor = h.querySelector<HTMLElement>('.scripts-editor')!;
    const d = this.spec.draft();
    const m = /^(mode|rule):(\d+)$/.exec(key);
    if (m || key.startsWith('sim:') || key.startsWith('lib:') || key === '') {
      editor.hidden = true;
      head.innerHTML = m
        ? m[1] === 'mode'
          ? this.modeForm(d, Number(m[2]))
          : this.ruleForm(d, Number(m[2]))
        : key === 'sim:sequence'
          ? this.sequenceForm(d)
          : key === 'sim:presets'
            ? this.presetsForm(d)
            : key === 'lib:firing'
              ? this.firingForm(d)
              : '<p class="muted">Add a failure mode or a rule to start a failure library, or start a Game Master simulation.</p>';
      return;
    }
    editor.hidden = false;
    const s = this.script();
    if (!s) return;
    const parent = /^failures\.(modes|rules)\.(\d+)\./.exec(s.path);
    const back = parent ? `<button type="button" class="lib-back" data-key="${parent[1] === 'modes' ? 'mode' : 'rule'}:${parent[2]}">‹ ${esc((getPath(d, `failures.${parent[1]}.${parent[2]}.id`) as string) ?? '')}</button>` : '';
    head.innerHTML = `<div class="scripts-title">${back}<b>${esc(s.label)}</b> <code>${esc(s.path)}</code>${s.optional ? ' <span class="muted">· optional: leave it empty for none</span>' : ''}</div>${s.texts
      .map(([p, label, long]) => `<label class="scripts-text${long ? ' long' : ''}">${esc(label)} <input class="field" data-f="${esc(p)}" data-kind="str" value="${esc(this.text(p))}" aria-label="${esc(label)}" /></label>`)
      .join('')}`;
    h.querySelector<HTMLTextAreaElement>('.scripts-lua')!.value = this.text(s.path);
    this.setView(this.view);
  }

  // ── forms ─────────────────────────────────────────────────────────────────
  private input(path: string, kind: Kind, label: string, opts: { cls?: string; placeholder?: string; area?: boolean; old?: string; list?: string } = {}): string {
    const v = getPath(this.spec.draft(), path);
    const text =
      kind === 'list' || kind === 'optlist' ? (Array.isArray(v) ? v.join(', ') : '') : kind === 'options' ? (Array.isArray(v) ? lib.optionsText(v as Array<{ value: string; label: string }>) : '') : kind === 'json' ? (v === undefined ? '' : JSON.stringify(v)) : (v ?? '');
    const attrs = `class="field" data-f="${esc(path)}" data-kind="${kind}"${opts.old !== undefined ? ` data-old="${esc(opts.old)}"` : ''} aria-label="${esc(label)}"${opts.list ? ` list="${opts.list}"` : ''}${opts.placeholder ? ` placeholder="${esc(opts.placeholder)}"` : ''} spellcheck="false"`;
    const field = opts.area ? `<textarea ${attrs} rows="2">${esc(text)}</textarea>` : `<input ${attrs} value="${esc(text)}" />`;
    return `<label class="lf ${opts.cls ?? ''}"><span>${esc(label)}</span>${field}</label>`;
  }

  private select(path: string, kind: Kind, label: string, options: Array<[string, string]>, cls = ''): string {
    const v = String(getPath(this.spec.draft(), path) ?? '');
    const list = options.some(([o]) => o === v) ? options : [...options, [v, `${v} (unknown)`] as [string, string]];
    return `<label class="lf ${cls}"><span>${esc(label)}</span><select class="field" data-f="${esc(path)}" data-kind="${kind}" aria-label="${esc(label)}">${list
      .map(([o, t]) => `<option value="${esc(o)}"${o === v ? ' selected' : ''}>${esc(t)}</option>`)
      .join('')}</select></label>`;
  }

  /** A box: `bool` is ticked when true (absent = false); `notfalse` is ticked unless false (absent = true). */
  private check(path: string, label: string, kind: 'bool' | 'notfalse' = 'bool'): string {
    const v = getPath(this.spec.draft(), path);
    const on = kind === 'bool' ? v === true : v !== false;
    return `<label class="lf-check"><input type="checkbox" data-f="${esc(path)}" data-kind="${kind}"${on ? ' checked' : ''} /> ${esc(label)}</label>`;
  }

  private sequenceForm(d: EngineSpec): string {
    const sim = d.simulation!;
    const total = sim.phases.reduce((a, p) => a + (Number(p.seconds) || 0), 0);
    const rows = sim.phases
      .map((p, i) => {
        const at = `simulation.phases.${i}`;
        const uses = lib.phaseMentions(d, p.id);
        return `<div class="lib-card">
          <div class="lib-row">
            ${this.input(`${at}.id`, 'str', 'ID', { cls: 'w-m mono', old: p.id })}
            ${this.input(`${at}.name`, 'str', 'Status text', { cls: 'grow' })}
            ${this.input(`${at}.label`, 'opt', 'Menu name', { cls: 'w-l', placeholder: 'the status text' })}
            ${this.input(`${at}.seconds`, 'num', 'seconds', { cls: 'w-s' })}
            ${this.select(`${at}.command`, 'num', 'Firing command', [['0', '0 · off'], ['1', '1 · on']])}
            <label class="lf-check"><input type="checkbox" data-do="pulse" data-i="${i}"${p.pulse ? ' checked' : ''} /> pulsed</label>
            ${p.pulse ? this.input(`${at}.pulse.on`, 'num', 'on, s', { cls: 'w-s' }) + this.input(`${at}.pulse.off`, 'num', 'off, s', { cls: 'w-s' }) : ''}
            ${this.check(`${at}.hold`, 'can be held', 'notfalse')}
            <span class="lib-tools">
              <button type="button" data-do="up-phase" data-i="${i}"${i === 0 ? ' disabled' : ''} aria-label="Move up">↑</button>
              <button type="button" data-do="down-phase" data-i="${i}"${i === sim.phases.length - 1 ? ' disabled' : ''} aria-label="Move down">↓</button>
              <button type="button" class="row-del" data-do="del-phase" data-i="${i}"${sim.phases.length === 1 ? ' disabled title="The sequence needs a phase"' : ''} aria-label="Remove phase ${esc(p.id)}" title="Remove">✕</button>
            </span>
          </div>
          ${uses.length ? `<p class="muted lib-uses">Named in Lua by ${esc(uses.join(', '))}: renaming the phase does not change the scripts.</p>` : ''}
        </div>`;
      })
      .join('');
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Test sequence</b> <code>simulation</code></div>
        <p class="muted lib-uses">The Game Master loops through these phases, or holds the stand in one. The model reads the phase as <code>phase</code> and <code>tPhase</code>, and the firing command as <code>command</code>.</p>
        <div class="lib-row">
          ${this.input('simulation.sampleRate', 'num', 'Samples per second', { cls: 'w-m' })}
          ${this.input('simulation.modelRate', 'num', 'Model steps per second', { cls: 'w-m', placeholder: '1000' })}
          ${this.check('simulation.console', 'offer the operator console (the biprop stand’s sensors)')}
        </div>
        <h3>Phases <span class="muted">· one pass is ${esc(String(Math.round(total * 1000) / 1000))} s</span></h3>
        ${rows}
        <div class="inline-row lib-actions"><button type="button" data-do="add-phase">+ Add phase</button><button type="button" data-key="simulation.model">Edit the model</button></div>
      </div>`;
  }

  /** When the detector counts the engine as firing, and how the run log words a firing. */
  private firingForm(d: EngineSpec): string {
    const dflt = episodeWords({ ...d, failures: { ...d.failures!, episodes: undefined } });
    const cmd = d.roles.firingCommand;
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Firing and the log</b> <code>failures</code></div>
        <p class="muted lib-uses">The detector follows the firing from the firing command, <code>${esc(cmd)}</code>. Rules read <code>firing</code> and <code>off</code>; the run log gets a milestone as each firing starts, settles and ends. An empty field keeps the default, shown greyed.</p>
        <div class="lib-row">
          ${this.input('failures.steadyAfter', 'num', 'firing once on for, s', { cls: 'w-m', placeholder: '0.5' })}
          ${this.input('failures.settledAfter', 'num', 'off once off for, s', { cls: 'w-m', placeholder: '1' })}
        </div>
        <h3>Log wording</h3>
        <div class="lib-row">
          ${this.input('failures.episodes.on', 'opt', 'The command turning on', { cls: 'w-l', placeholder: dflt.on })}
          ${this.input('failures.episodes.off', 'opt', 'The command turning off', { cls: 'w-l', placeholder: dflt.off })}
          ${this.input('failures.episodes.pulsing', 'opt', 'A pulse train', { cls: 'w-l', placeholder: dflt.pulsing })}
        </div>
        <div class="lib-row">
          ${this.input('failures.episodes.steady', 'optlist', 'Channels the steady-firing entry quotes', { cls: 'grow mono', placeholder: dflt.steady.join(', ') })}
        </div>
        <h3>The log will read <span class="muted">· with each run's own numbers</span></h3>
        <ul class="lib-preview">${this.firingPreview(d)}</ul>
      </div>`;
  }

  private firingPreview(d: EngineSpec): string {
    const w = episodeWords(d);
    const all = [...d.sensors, ...d.derived];
    const ch = (id: string) => all.find((c) => c.id === id);
    const quote = (id: string) => {
      const c = ch(id);
      return c ? `${c.tag ?? c.id} …${c.unit ? ' ' + c.unit : ''}` : `${id} (no such channel)`;
    };
    const peak = d.headline[0] && ch(d.headline[0]) ? `, peak ${quote(d.headline[0])}` : '';
    return [
      `${w.on}: firing`,
      `Steady firing${w.steady.length ? ': ' + w.steady.map(quote).join(', ') : ''}`,
      `${w.off}: firing lasted 3.00 s${peak}`,
      w.pulsing,
      `Pulsed firing: 1.50 s at about 33 % duty${peak}`,
    ]
      .map((t) => `<li>${esc(t)}</li>`)
      .join('');
  }

  private presetsForm(d: EngineSpec): string {
    const presets = d.simulation!.presets ?? [];
    const modes = lib.injectable(d);
    const modeOpts: Array<[string, string]> = modes.map((m) => [m.id, `${m.id} · ${m.name}`]);
    const sensors: Array<[string, string]> = [['', '(its default)'], ...d.sensors.map((x): [string, string] => [x.id, x.id])];
    const cards = presets
      .map((p, i) => {
        const at = `simulation.presets.${i}`;
        const m = d.failures?.modes.find((x) => x.id === p.mode);
        const knobs = (m?.symptoms?.params ?? [])
          .map((q) => {
            const pa = `${at}.params.${q.key}`;
            if (q.type === 'number') return this.input(pa, 'num', `${q.label}${q.unit ? `, ${q.unit}` : ''}`, { cls: 'w-m', placeholder: `${q.default} (default)` });
            if (q.type === 'choice') return this.select(pa, 'opt', q.label, [['', `(its default: ${q.default})`], ...q.options.map((o): [string, string] => [o.value, o.label])], 'w-m');
            return this.select(pa, 'opt', q.label, sensors, 'w-m');
          })
          .join('');
        const t = m?.symptoms?.timing ?? {};
        const def = (v: unknown, unit = 's') => (v === undefined ? 'its own' : `its own: ${String(v)} ${unit}`);
        return `<div class="lib-card">
          <div class="lib-row">
            ${this.input(`${at}.id`, 'str', 'ID', { cls: 'w-m mono' })}
            ${this.input(`${at}.label`, 'str', 'Button', { cls: 'w-m' })}
            ${this.input(`${at}.title`, 'opt', 'Tooltip: what it does', { cls: 'grow' })}
            ${this.select(`${at}.mode`, 'str', 'Injects', modeOpts, 'w-l')}
            <span class="lib-tools">
              <button type="button" data-do="up-preset" data-i="${i}"${i === 0 ? ' disabled' : ''} aria-label="Move up">↑</button>
              <button type="button" data-do="down-preset" data-i="${i}"${i === presets.length - 1 ? ' disabled' : ''} aria-label="Move down">↓</button>
              <button type="button" class="row-del" data-do="del-preset" data-i="${i}" aria-label="Remove ${esc(p.label)}" title="Remove">✕</button>
            </span>
          </div>
          ${knobs ? `<div class="lib-row"><span class="lib-label">Knobs</span>${knobs}</div>` : ''}
          <div class="lib-row"><span class="lib-label">Timing</span>
            ${this.select(`${at}.timing.start`, 'opt', 'Starts', [['', `its own (${t.start ?? 'now'})`], ['now', 'now'], ['next-ignition', 'at the next ignition'], ['firing', 'whenever firing']])}
            ${this.input(`${at}.timing.delayS`, 'num', 'delay, s', { cls: 'w-s', placeholder: def(t.delayS) })}
            ${this.input(`${at}.timing.rampS`, 'num', 'ramp, s', { cls: 'w-s', placeholder: def(t.rampS) })}
            ${this.input(`${at}.timing.durationS`, 'num', 'lasts, s', { cls: 'w-s', placeholder: def(t.durationS) })}
            ${this.select(`${at}.timing.endAtShutdown`, 'tri', 'Ends at shutdown', [['', `its own (${t.endAtShutdown ? 'yes' : 'no'})`], ['true', 'yes'], ['false', 'no']])}
          </div>
        </div>`;
      })
      .join('');
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Quick anomalies</b> <code>simulation.presets</code></div>
        <p class="muted lib-uses">One-click buttons on the Game Master's failure tab: each injects one failure mode with its knobs and timing set. An empty field keeps the mode's own value.</p>
        ${cards || '<p class="muted">None yet.</p>'}
        <div class="inline-row lib-actions"><button type="button" data-do="add-preset"${modes.length ? '' : ' disabled title="No failure mode has symptoms yet: give one symptoms first"'}>+ Add quick anomaly</button></div>
      </div>`;
  }

  private danger(act: string, label: string, i: number | string = ''): string {
    const key = `${act}:${i}`;
    return `<button type="button" class="lib-danger${this.armed === key ? ' armed' : ''}" data-do="${act}" data-i="${i}">${this.armed === key ? 'Click again to delete' : esc(label)}</button>`;
  }

  private modeForm(d: EngineSpec, i: number): string {
    const m = d.failures!.modes[i];
    if (!m) return '';
    const at = `failures.modes.${i}`;
    const uses = lib.modeUses(d, m.id);
    const where = [
      uses.rules.length ? `a candidate cause in ${uses.rules.length === 1 ? 'rule' : `${uses.rules.length} rules:`} ${uses.rules.join(', ')}` : 'not a candidate in any rule yet, so the detector never names it',
      ...(uses.parts.length ? [`linked from part ${uses.parts.join(', ')}`] : []),
      ...(uses.presets.length ? [`injected by the quick anomaly ${uses.presets.join(', ')}`] : []),
    ];
    const s = m.symptoms;
    const sensors: Array<[string, string]> = d.sensors.map((x) => [x.id, x.id]);
    let sym: string;
    if (!s)
      sym = `<p class="muted">The Game Master cannot inject this failure: it has no symptoms.${d.simulation ? '' : ' (This spec has no Game Master simulation yet either.)'}</p><button type="button" data-do="add-symptoms" data-i="${i}">Let the Game Master inject it</button>`;
    else {
      const ps = s.params ?? [];
      const prow = (j: number) => {
        const p = ps[j];
        const pa = `${at}.symptoms.params.${j}`;
        let detail = '';
        if (p.type === 'number')
          detail = ['min', 'max', 'step', 'default'].map((k) => this.input(`${pa}.${k}`, 'num', k, { cls: 'w-s' })).join('') + this.input(`${pa}.unit`, 'str', 'unit', { cls: 'w-s' });
        else if (p.type === 'choice') detail = this.input(`${pa}.options`, 'options', 'options (value: label, …)', { cls: 'grow' }) + this.input(`${pa}.default`, 'str', 'default', { cls: 'w-m' });
        else detail = this.select(`${pa}.default`, 'str', 'default sensor', sensors, 'w-m') + this.input(`${pa}.options`, 'optlist', 'offered (empty: every sensor)', { cls: 'grow', placeholder: 'every sensor' });
        return `<div class="lib-row">${this.input(`${pa}.key`, 'str', 'key (p.key)', { cls: 'w-m' })}${this.input(`${pa}.label`, 'str', 'label', { cls: 'w-m' })}${this.select(`${pa}.type`, 'str', 'type', [
          ['number', 'number'],
          ['choice', 'choice'],
          ['channel', 'sensor'],
        ])}${detail}<button type="button" class="row-del" data-do="del-param" data-i="${i}" data-j="${j}" aria-label="Remove knob ${esc(p.key)}" title="Remove">✕</button></div>`;
      };
      sym = `
        ${this.input(`${at}.symptoms.clues`, 'str', 'Clues: what an operator should be able to spot', { cls: 'full', area: true })}
        <div class="lib-row">
          ${this.select(`${at}.symptoms.timing.start`, 'opt', 'Starts', [
            ['', 'now (default)'],
            ['next-ignition', 'at the next ignition'],
            ['firing', 'whenever firing'],
          ])}
          ${this.input(`${at}.symptoms.timing.delayS`, 'num', 'delay, s', { cls: 'w-s', placeholder: '0' })}
          ${this.input(`${at}.symptoms.timing.rampS`, 'num', 'ramp, s', { cls: 'w-s', placeholder: '0' })}
          ${this.input(`${at}.symptoms.timing.durationS`, 'num', 'lasts, s', { cls: 'w-s', placeholder: 'until cleared' })}
          ${this.check(`${at}.symptoms.timing.endAtShutdown`, 'ends at shutdown')}
        </div>
        <h4>Knobs <span class="muted">· what the Game Master's card offers; p.&lt;key&gt; in the scripts</span></h4>
        ${ps.map((_, j) => prow(j)).join('') || '<p class="muted">None.</p>'}
        <div class="inline-row">
          <button type="button" data-do="add-param" data-i="${i}">+ Add knob</button>
          <button type="button" data-key="${at}.symptoms.physics">Edit the physics script</button>
          <button type="button" data-key="${at}.symptoms.sensors">Edit the sensors script</button>
          ${this.danger('del-symptoms', 'Stop simulating it', i)}
        </div>`;
    }
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Failure mode</b> <code>${esc(at)}</code></div>
        <div class="lib-row">
          ${this.input(`${at}.id`, 'str', 'ID', { cls: 'w-m mono', old: m.id })}
          ${this.input(`${at}.name`, 'str', 'Name', { cls: 'w-l' })}
          ${this.select(`${at}.category`, 'opt', 'Category', [['', '(none)'], ...FAILURE_CATEGORIES.map((c): [string, string] => [c, c])])}
        </div>
        ${this.input(`${at}.summary`, 'str', 'Summary: what it is and how it shows, for the operator', { cls: 'full', area: true })}
        <p class="muted lib-uses">It is ${esc(where.join('; '))}.</p>
        <h3>Game Master symptoms</h3>
        ${sym}
        <div class="inline-row lib-actions">${this.danger('del-mode', 'Delete this failure mode', i)}</div>
      </div>`;
  }

  private ruleForm(d: EngineSpec, i: number): string {
    const r = d.failures!.rules[i];
    if (!r) return '';
    const at = `failures.rules.${i}`;
    const modes: Array<[string, string]> = d.failures!.modes.map((m) => [m.id, `${m.id} · ${m.name}`]);
    const cands = r.candidates
      .map((c, j) => {
        const ca = `${at}.candidates.${j}`;
        const test = `${ca}.test`;
        return `<div class="lib-row">${this.select(`${ca}.mode`, 'str', 'Cause (failure mode)', modes, 'w-l')}${this.input(`${ca}.on`, 'opt', 'on (sensor faults)', { cls: 'w-m mono', placeholder: 'its channel, or {ch}' })}${this.input(`${ca}.because`, 'str', 'Because: how it would cause this', { cls: 'grow' })}<button type="button" data-key="${test}">${this.text(test).trim() ? 'Edit test' : 'Add a test'}</button><button type="button" class="row-del" data-do="del-cand" data-i="${i}" data-j="${j}" aria-label="Remove candidate ${esc(c.mode)}" title="Remove">✕</button></div>`;
      })
      .join('');
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Rule</b> <code>${esc(at)}</code></div>
        <div class="lib-row">
          ${this.input(`${at}.id`, 'str', 'ID', { cls: 'w-m mono' })}
          ${this.input(`${at}.title`, 'str', 'Title ({ch}, {tag}, {unit} allowed)', { cls: 'grow' })}
          ${this.input(`${at}.part`, 'opt', 'Shows on part', { cls: 'w-m mono', placeholder: 'its first channel’s part', list: 'lib-parts' })}
          <datalist id="lib-parts">${(d.schematic?.parts ?? []).map((p) => `<option value="${esc(p.id)}">${esc(p.name ?? '')}</option>`).join('')}</datalist>
        </div>
        <div class="lib-row">
          ${this.input(`${at}.channels`, 'list', 'Channels (main first)', { cls: 'w-l mono' })}
          ${this.input(`${at}.each`, 'optlist', 'Each: one copy per channel', { cls: 'w-l mono', placeholder: 'none: one rule' })}
          ${this.input(`${at}.needs`, 'optlist', 'Also reads', { cls: 'w-m mono', placeholder: 'none' })}
          ${this.check(`${at}.sensor`, 'about one sensor’s own reading')}
        </div>
        <div class="lib-row">
          ${this.input(`${at}.persist`, 'num', 'opens after, s', { cls: 'w-s', placeholder: '0.2' })}
          ${this.input(`${at}.clear`, 'num', 'clears after, s', { cls: 'w-s', placeholder: '1' })}
          ${this.input(`${at}.hold`, 'num', 'verdict hold, s', { cls: 'w-s', placeholder: '0.5' })}
          ${r.each ? this.input(`${at}.vars`, 'json', 'vars per channel (JSON)', { cls: 'grow mono', placeholder: '{ "FM_OX": { "side": "ox" } }' }) : ''}
        </div>
        <h3>Candidate causes <span class="muted">· in the order the operator should read them</span></h3>
        ${cands || '<p class="muted">None yet: an anomaly with no candidate causes explains nothing.</p>'}
        <div class="inline-row lib-actions">
          <button type="button" data-do="add-cand" data-i="${i}"${d.failures!.modes.length ? '' : ' disabled title="Add a failure mode first"'}>+ Add candidate</button>
          <button type="button" data-key="${at}.check">Edit the check</button>
          <span class="grow"></span>
          <button type="button" data-do="dup-rule" data-i="${i}">Duplicate</button>
          <button type="button" data-do="up-rule" data-i="${i}"${i === 0 ? ' disabled' : ''} aria-label="Move up">↑</button>
          <button type="button" data-do="down-rule" data-i="${i}"${i === d.failures!.rules.length - 1 ? ' disabled' : ''} aria-label="Move down">↓</button>
          ${this.danger('del-rule', 'Delete this rule', i)}
        </div>
      </div>`;
  }

  // ── form edits ────────────────────────────────────────────────────────────
  private parse(kind: Kind, el: HTMLInputElement): unknown {
    if (kind === 'bool') return el.checked ? true : undefined;
    if (kind === 'notfalse') return el.checked ? undefined : false;
    if (kind === 'tri') return el.value === '' ? undefined : el.value === 'true';
    const t = el.value.trim();
    switch (kind) {
      case 'str':
        return t;
      case 'opt':
        return t === '' ? undefined : t;
      case 'num': {
        if (t === '') return undefined;
        const n = Number(t);
        return Number.isFinite(n) ? n : t; // a bad number stays in, so the checks name it
      }
      case 'list':
      case 'optlist': {
        const parts = t.split(',').map((x) => x.trim()).filter(Boolean);
        return parts.length || kind === 'list' ? parts : undefined;
      }
      case 'options':
        return lib.parseOptions(t);
      case 'json':
        if (t === '') return undefined;
        try {
          return JSON.parse(t) as unknown;
        } catch {
          return t; // the checks say what is wrong with it
        }
    }
  }

  private onField(e: Event, committed: boolean): void {
    const el = e.target as HTMLInputElement;
    const path = el.dataset?.f;
    if (!path) return;
    const kind = el.dataset.kind as Kind;
    // a select or a box takes effect on change; text as it is typed
    const isText = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type !== 'checkbox');
    if (!committed && !isText) return;
    if (committed && isText && kind !== 'str' && kind !== 'opt') return; // already written while typing
    const d = this.spec.draft();
    const pm = /^failures\.modes\.(\d+)\.symptoms\.params\.(\d+)\.type$/.exec(path);
    if (pm) {
      // a knob's type decides its other fields
      const params = d.failures!.modes[Number(pm[1])].symptoms!.params!;
      const j = Number(pm[2]);
      params[j] = lib.paramOfType(params[j], el.value as 'number' | 'choice' | 'channel', d);
    } else if (/^simulation\.presets\.\d+\.mode$/.test(path)) lib.setPresetMode(d, Number(path.split('.')[2]), el.value);
    else if (!(committed && isText)) setPath(d as unknown as Obj, path, this.parse(kind, el));
    // a failure mode renamed: rename it wherever it is named, once the edit is done
    if (committed && el.dataset.old !== undefined && /^failures\.modes\.\d+\.id$/.test(path)) {
      lib.renameMode(d, el.dataset.old, el.value.trim());
      el.dataset.old = el.value.trim();
    }
    // a phase renamed: Lua that tests for the old name is not rewritten, so say where it is
    if (committed && el.dataset.old !== undefined && /^simulation\.phases\.\d+\.id$/.test(path)) {
      const old = el.dataset.old;
      el.dataset.old = el.value.trim();
      const left = old && old !== el.value.trim() ? lib.phaseMentions(d, old) : [];
      if (left.length) {
        this.spec.changed();
        this.open(this.selected);
        this.host?.querySelector('.scripts-head')?.insertAdjacentHTML('afterbegin', `<p class="lib-note" role="status">${esc(`${left.join(', ')} still test${left.length === 1 ? 's' : ''} for the phase "${old}": change ${left.length === 1 ? 'it' : 'them'} to "${el.value.trim()}" too.`)}</p>`);
        return;
      }
    }
    this.spec.changed();
    if (this.selected === 'lib:firing') {
      const ul = this.host?.querySelector('.lib-preview');
      if (ul) ul.innerHTML = this.firingPreview(d);
    }
    if (/\.(id|mode)$/.test(path)) this.drawList();
    if (committed && !isText) this.open(this.selected); // the form's shape may follow
  }

  // ── buttons ───────────────────────────────────────────────────────────────
  private readonly onClick = (e: Event): void => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-key], [data-do]');
    if (!b || !this.host?.contains(b) || (b as HTMLButtonElement).disabled) return;
    if (b.dataset.key !== undefined) {
      this.open(b.dataset.key);
      return;
    }
    const d = this.spec.draft();
    const i = Number(b.dataset.i);
    const act = b.dataset.do!;
    if (act.startsWith('del-') && !['del-cand', 'del-param', 'del-phase', 'del-preset'].includes(act)) {
      const key = `${act}:${b.dataset.i ?? ''}`;
      if (this.armed !== key) {
        // a delete takes a second click
        this.armed = key;
        b.textContent = 'Click again to delete';
        b.classList.add('armed');
        clearTimeout(this.armTimer);
        this.armTimer = window.setTimeout(() => {
          if (this.armed === key) this.open(this.selected);
        }, 4000);
        return;
      }
      this.armed = '';
    }
    let go = this.selected;
    let note = '';
    switch (act) {
      case 'start-library':
        lib.ensureLibrary(d);
        go = `mode:${lib.addMode(d)}`;
        break;
      case 'start-sim':
        lib.startSimulation(d);
        go = 'sim:sequence';
        break;
      case 'add-phase':
        lib.addPhase(d);
        break;
      case 'up-phase':
      case 'down-phase':
        lib.movePhase(d, i, act === 'up-phase' ? -1 : 1);
        break;
      case 'del-phase':
        d.simulation!.phases.splice(i, 1);
        break;
      case 'pulse': {
        const ph = d.simulation!.phases[i];
        if (ph.pulse) delete ph.pulse;
        else ph.pulse = { on: 0.05, off: 0.1 };
        break;
      }
      case 'add-preset':
        lib.addPreset(d);
        break;
      case 'up-preset':
      case 'down-preset':
        lib.movePreset(d, i, act === 'up-preset' ? -1 : 1);
        break;
      case 'del-preset':
        lib.deletePreset(d, i);
        break;
      case 'add-mode':
        go = `mode:${lib.addMode(d)}`;
        break;
      case 'add-rule':
        go = `rule:${lib.addRule(d)}`;
        break;
      case 'dup-rule':
        go = `rule:${lib.duplicateRule(d, i)}`;
        break;
      case 'up-rule':
      case 'down-rule':
        go = `rule:${lib.moveRule(d, i, act === 'up-rule' ? -1 : 1)}`;
        break;
      case 'del-rule':
        lib.deleteRule(d, i);
        go = d.failures!.rules.length ? `rule:${Math.min(i, d.failures!.rules.length - 1)}` : 'failures.library';
        break;
      case 'del-mode': {
        const id = d.failures!.modes[i].id;
        const removed = lib.deleteMode(d, i);
        note = `Deleted ${id}${removed.length ? `, and ${removed.join(', ')}` : ''}.`;
        go = d.failures!.modes.length ? `mode:${Math.min(i, d.failures!.modes.length - 1)}` : 'failures.library';
        break;
      }
      case 'add-cand':
        lib.addCandidate(d, d.failures!.rules[i] as RuleDef);
        break;
      case 'del-cand':
        d.failures!.rules[i].candidates.splice(Number(b.dataset.j), 1);
        break;
      case 'add-symptoms':
        lib.addSymptoms(d.failures!.modes[i] as FailureModeDef);
        break;
      case 'del-symptoms': {
        const removed = lib.removeSymptoms(d, d.failures!.modes[i]);
        if (removed.length) note = `Also removed ${removed.join(', ')}.`;
        break;
      }
      case 'add-param':
        lib.addParam(d, d.failures!.modes[i]);
        break;
      case 'del-param':
        d.failures!.modes[i].symptoms?.params?.splice(Number(b.dataset.j), 1);
        if (d.failures!.modes[i].symptoms?.params?.length === 0) delete d.failures!.modes[i].symptoms!.params;
        break;
      default:
        return;
    }
    this.spec.changed();
    if (act === 'start-library') {
      this.selected = go;
      this.mount(this.host);
      return;
    }
    this.open(go);
    if (note) {
      const head = this.host.querySelector<HTMLElement>('.scripts-head');
      head?.insertAdjacentHTML('afterbegin', `<p class="lib-note" role="status">${esc(note)}</p>`);
    }
  };

  // ── scripts ───────────────────────────────────────────────────────────────
  private setView(view: 'blocks' | 'lua'): void {
    const h = this.host;
    const s = this.script();
    if (!h || !s) return;
    const lua = this.text(s.path);
    this.view = view;
    if (view === 'blocks') {
      let err: string | null = null;
      try {
        parseLua(lua);
      } catch (e) {
        err = e instanceof LuaSyntaxError ? `line ${e.message}` : String(e);
      }
      if (err) {
        this.view = 'lua';
        this.note(`Fix this Lua to see it as blocks: ${err}`, true);
      }
    }
    for (const b of h.querySelectorAll<HTMLElement>('[data-view]')) b.setAttribute('aria-selected', String(b.dataset.view === this.view));
    const blocks = h.querySelector<HTMLElement>('.scripts-blocks')!;
    const ta = h.querySelector<HTMLTextAreaElement>('.scripts-lua')!;
    blocks.hidden = this.view !== 'blocks';
    ta.hidden = this.view !== 'lua';
    if (this.view === 'lua') {
      ta.value = lua;
      if (!this.noteIsError) this.syntaxNote(lua);
      this.noteIsError = false;
      return;
    }
    void this.showBlocks(s, lua);
  }

  private async showBlocks(s: Script, lua: string): Promise<void> {
    const blocks = this.host?.querySelector<HTMLElement>('.scripts-blocks');
    if (!blocks) return;
    if (!this.editor) {
      this.note('Loading the block editor…');
      this.loading ??= import('./block-editor');
      const { BlockEditor } = await this.loading;
      if (!blocks.isConnected) return;
      this.editor = new BlockEditor(blocks, (out) => this.writeScript(out));
    }
    const d = this.spec.draft();
    const channels = [...d.sensors, ...d.derived].map((c) => c.id);
    const err = this.editor.load(lua, s.kind, channels, d.constants.map((c) => c.id));
    this.editor.resize();
    this.note(err ? `Fix this Lua to see it as blocks: ${err}` : `${s.kind === 'detector' ? "The detector's" : "The Game Master's"} Lua API is in the toolbox's first categories. Right-click a block for help, to duplicate it or to add a comment.`, !!err);
  }

  /** Write the open script's new Lua into the draft. */
  private writeScript(lua: string): void {
    const s = this.script();
    if (!s) return;
    setPath(this.spec.draft() as unknown as Obj, s.path, s.optional && !lua.trim() ? undefined : lua);
    this.spec.changed();
    this.drawList();
  }

  private noteIsError = false;
  private note(text: string, error = false): void {
    const el = this.host?.querySelector<HTMLElement>('.scripts-note');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('bad', error);
    this.noteIsError = error;
  }

  private syntaxNote(lua: string): void {
    try {
      parseLua(lua);
      this.note('Lua. Switch to Blocks to edit it visually.');
    } catch (e) {
      this.note(`Syntax: ${e instanceof LuaSyntaxError ? `line ${e.message}` : String(e)}`, true);
    }
  }
}
