/**
 * The Edit tab's failure library, simulation and script editor.
 *
 * A list on the left holds the failure modes and the rules, each with its scripts under it, then
 * the shared library and the simulation's model. A failure mode or a rule opens as a form: its
 * names, texts and settings, a rule's candidate causes, a mode's Game Master symptoms and knobs,
 * and buttons to add, duplicate, move and delete. A script opens in a Lua editor (lua-editor.ts,
 * loaded when the first script is opened), compiled by real Lua as it is typed so a syntax error
 * is marked on its line at once, and read by luacheck for names no script defines, globals set by
 * mistake and unused locals. A right-click on a name goes to its definition (in this script, the
 * shared library or the model, or a constant's or channel's row on the Channels tab), finds every
 * reference to it, or renames it, everywhere it means the same thing. An outline beside the editor
 * lists the script's functions, tables and variables, and a picker goes to any of them, in this
 * script or in every script. Lua modules (plain Lua the scripts load with require) are listed and
 * edited the same way, and added empty, from files or from the web; the Project items export and
 * import every script as files for an external editor, and keep them in a GitHub repository
 * (project-panel.ts).
 */
import { FAILURE_CATEGORIES, type EngineSpec, type FailureModeDef, type RuleDef } from '../../shared/spec/types';
import { episodeWords } from '../../shared/spec/failures';
import { newLuaEngine } from '../../shared/lua-engine';
import * as lib from './library-edit';
import { help } from '../../shared/help';
import { SYMBOL_MARK, apiOf, codeMask, contextOf, describe, isBody, isDetector, roleOf, syntaxDiagnostic, unknownChannels, unknownModules, type LuaContext } from './lua-api';
import { ProjectTools } from './project-panel';
import { renameModule } from './lua-import';
import { declarationOf, globalUses, LUA_GLOBALS, nameProblem, occurrencesOf, replaceRanges, reservedNames, symbolAt } from './lua-refs';
import type { LuaEditor, LuaReference, NavInfo, PickItem } from './lua-editor';
import type { OutlineItem } from './luacheck';

/** Each script's outline, by its text: worked out once per version of it. */
const outlineCache = new Map<string, Promise<OutlineItem[] | null>>();
function outlineOf(text: string): Promise<OutlineItem[] | null> {
  let p = outlineCache.get(text);
  if (!p) {
    if (outlineCache.size > 400) outlineCache.clear();
    p = import('./luacheck').then((lc) => lc.luaOutline(text)).catch(() => null);
    outlineCache.set(text, p);
  }
  return p;
}

const OUTLINE_KEY = 'hotfire.outline';
import { referencesIn, type Reach } from './lua-refs';

type Found = NavInfo & { reach?: Reach };

/** The globals a library or a model defines, by its text: worked out once per version of it. */
const definedCache = new Map<string, Promise<string[]>>();
async function definedBy(src: string, role: 'library' | 'model'): Promise<string[]> {
  const key = role + '\0' + src;
  let p = definedCache.get(key);
  if (!p) {
    if (definedCache.size > 20) definedCache.clear();
    p = import('./luacheck').then((lc) => lc.definedGlobals(src, role)).catch(() => []);
    definedCache.set(key, p);
  }
  return p;
}

/** Whose Lua API a script uses: the detector's (checks, tests, the shared library) or the Game Master's. */
export type ScriptKind = 'detector' | 'simulation' | 'module';

/**
 * One Lua state that only compiles, the way the detector and the Game Master do: the script alone,
 * then (for a function body: a check, a test, a symptom) inside a function on its first line, which
 * catches what only a function refuses, such as `...`. '' for a script that compiles.
 */
let syntaxLoad: Promise<(src: string, body: boolean) => string> | null = null;
/**
 * The syntax error in a Lua script as real Lua 5.4 reports it ("line 3: unexpected symbol near 'end'"),
 * or null if it compiles; always a line of the script itself, as the spec checks report it. It is
 * only compiled, never run. `body`: the script is a function body (checks, tests, symptoms).
 */
export async function luaSyntaxError(lua: string, body = false): Promise<string | null> {
  syntaxLoad ??= newLuaEngine().then(
    (L) =>
      L.doStringSync(
        "return function(src, body) local f, e = load(src, '=script', 't') if not f then return e end if body then f, e = load('return function() ' .. src .. '\\nend', '=script', 't') end return e or '' end",
      ) as (src: string, body: boolean) => string,
  );
  const err = (await syntaxLoad)(lua, body);
  return err ? err.replace(/^script:(\d+):\s*/, 'line $1: ') : null;
}

export interface ScriptsHost {
  draft(): EngineSpec;
  /** Something in the draft changed. */
  changed(): void;
  /** Show the field at a dotted path of the spec on its own sub-tab (a constant's or a channel's id). */
  reveal?(path: string): void;
}

/** The word at `pos` (the cursor just after it counts), matching `re` (one character). */
function wordAround(text: string, pos: number, re: RegExp): { from: number; to: number; name: string } | null {
  let a = pos;
  let b = pos;
  while (a > 0 && re.test(text[a - 1])) a--;
  while (b < text.length && re.test(text[b])) b++;
  return b > a ? { from: a, to: b, name: text.slice(a, b) } : null;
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
  (spec.lua?.modules ?? []).forEach((m, i) => out.push({ path: `lua.modules.${i}.code`, label: m.name, kind: 'module', texts: [], group: MODS, optional: false }));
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
  (spec.lua?.modules ?? []).forEach((m, i) => out.push({ key: `lua.modules.${i}.code`, label: m.name, group: MODS, sub: false, find: `module ${m.name} ${m.source?.repo ?? ''}` }));
  out.push({ key: 'proj:files', label: 'Files (zip)', group: PROJ, sub: false, find: 'project files zip export import folder ide' });
  out.push({ key: 'proj:git', label: 'GitHub', group: PROJ, sub: false, find: 'project github git pull push commit' });
  return out;
}

const MODS = 'Lua modules';
const PROJ = 'Project';

type Kind = 'str' | 'opt' | 'num' | 'list' | 'optlist' | 'bool' | 'notfalse' | 'tri' | 'options' | 'json';
const SIM = 'Simulation (Game Master)';

export class ScriptsPanel {
  private host: HTMLElement | null = null;
  private selected = '';
  private filter = '';
  /** A delete button waiting for its second click */
  private armed = '';
  private armTimer = 0;
  /** The Lua editor, once loaded, and the element it was made in (a re-render makes a new one) */
  private editor: LuaEditor | null = null;
  private editorIn: HTMLElement | null = null;
  private editorLoad: Promise<LuaEditor> | null = null;
  /** Where to put the cursor once the script being opened shows (going to a definition) */
  private pendingSelect: { path: string; from: number; to: number } | null = null;
  /** Said in the note after the next check, if it finds nothing (what a rename did) */
  private flashNote = '';
  /** The outline beside the editor: shown or not (kept in this browser), and what it lists */
  private outlineOn = (() => {
    try {
      return localStorage.getItem(OUTLINE_KEY) !== '0';
    } catch {
      return true;
    }
  })();
  private outline: OutlineItem[] = [];
  private cursorFrame = 0;
  private cursorAt = 0;

  private readonly project: ProjectTools;

  constructor(private readonly spec: ScriptsHost) {
    this.project = new ProjectTools({
      draft: () => this.spec.draft(),
      changed: () => this.spec.changed(),
      open: (key) => this.open(key),
      remount: (key) => {
        this.selected = key;
        if (this.host) this.mount(this.host);
      },
      selected: () => this.selected,
      defined: async () => ({ library: await definedBy(this.spec.draft().failures?.library ?? '', 'library'), model: await definedBy(this.spec.draft().simulation?.model ?? '', 'model') }),
    });
  }

  /** Draw into `host` (the tab re-renders: the old block workspace goes with its element). */
  mount(host: HTMLElement): void {
    this.host = host;
    const d = this.spec.draft();
    const entries = entriesOf(d);
    if (!entries.some((e) => e.key === this.selected)) this.selected = entries[0]?.key ?? '';
    host.innerHTML = `
      <h2>Failure library and simulation ${help(`A <b>failure mode</b> is a possible cause; a <b>rule</b> is an anomaly the detector looks for, with the causes that could explain it. The <b>simulation</b> is the Game Master's test sequence, quick anomalies and model. Every check, test, symptom and model is Lua (<a href="https://github.com/Chriskm235/HotFire/blob/main/docs/FAILURES.md" target="_blank" rel="noopener">failure library</a>, <a href="https://github.com/Chriskm235/HotFire/blob/main/docs/SIMULATION.md" target="_blank" rel="noopener">simulation</a>).`)}</h2>
      <div class="scripts">
        <nav class="scripts-list" aria-label="Failure modes, rules and scripts">
          <input class="field scripts-filter" type="search" placeholder="Filter" aria-label="Filter the list" value="${esc(this.filter)}" />
          <div class="scripts-items"></div>
        </nav>
        <div class="scripts-main">
          <div class="scripts-head"></div>
          <div class="scripts-editor">
            <div class="scripts-bar">
              <span class="scripts-api"></span>
              <span class="scripts-note" role="status" aria-live="polite"></span>
              <button type="button" class="scripts-outline-btn" data-do="outline" aria-pressed="${this.outlineOn}" aria-label="Outline" title="Outline">☰</button>
            </div>
            <div class="scripts-code${this.outlineOn ? ' with-outline' : ''}">
              <div class="scripts-lua"></div>
              <nav class="scripts-outline" aria-label="Outline"${this.outlineOn ? '' : ' hidden'}></nav>
            </div>
          </div>
        </div>
      </div>`;
    host.addEventListener('click', this.onClick);
    host.querySelector('.scripts-filter')!.addEventListener('input', (e) => {
      this.filter = (e.target as HTMLInputElement).value;
      this.drawList();
    });
    const head = host.querySelector<HTMLElement>('.scripts-head')!;
    head.addEventListener('input', (e) => this.onField(e, false));
    head.addEventListener('change', (e) => {
      if (!this.project.onChange(e)) this.onField(e, true);
    });
    this.project.restore();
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
      [MODS]: `<button type="button" class="lib-add" data-key="mod:add" title="Add Lua modules: empty, from files or from the web">+ module</button>`,
    };
    let group = '';
    let html = '';
    const groups = ['Failure modes', 'Rules', SIM, MODS];
    for (const e of entriesOf(d)) {
      if (q && !e.find.toLowerCase().includes(q)) continue;
      if (e.group !== group) {
        group = e.group;
        html += `<h4>${esc(group)}${add[group] ?? ''}</h4>`;
      }
      const isScript = !/^(mode|rule|sim|lib|mod|proj):/.test(e.key);
      const empty = isScript && !this.text(e.key).trim();
      html += `<button type="button" class="${e.key === this.selected ? 'on' : ''}${empty ? ' empty' : ''}${e.sub ? ' sub' : ''}" data-key="${esc(e.key)}" title="${esc(e.label)}${empty ? ' (none yet)' : ''}">${esc(e.label)}</button>`;
    }
    // a group with nothing in it still offers its + button
    const none: Record<string, string> = {
      'Failure modes': d.failures ? 'None yet.' : 'None yet.',
      Rules: 'None yet.',
      [SIM]: 'None yet.',
      [MODS]: 'None yet.',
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
    if (m || /^(sim|lib|mod|proj):/.test(key) || key === '') {
      editor.hidden = true;
      if (/^(mod|proj):/.test(key)) {
        head.innerHTML = this.project.form(key);
        if (key === 'proj:git') void this.project.recount();
        return;
      }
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
              : '';
      return;
    }
    editor.hidden = false;
    const s = this.script();
    if (!s) return;
    const parent = /^failures\.(modes|rules)\.(\d+)\./.exec(s.path);
    const back = parent ? `<button type="button" class="lib-back" data-key="${parent[1] === 'modes' ? 'mode' : 'rule'}:${parent[2]}">‹ ${esc((getPath(d, `failures.${parent[1]}.${parent[2]}.id`) as string) ?? '')}</button>` : '';
    const mi = /^lua\.modules\.(\d+)\.code$/.exec(s.path);
    if (mi) head.innerHTML = this.moduleHead(d, Number(mi[1]));
    else head.innerHTML = `<div class="scripts-title">${back}<b>${esc(s.label)}</b> <code>${esc(s.path)}</code>${s.optional ? ` ${help('Optional: leave it empty for none.')}` : ''}</div>${s.texts
      .map(([p, label, long]) => `<label class="scripts-text${long ? ' long' : ''}">${esc(label)} <input class="field" data-f="${esc(p)}" data-kind="str" value="${esc(this.text(p))}" aria-label="${esc(label)}" /></label>`)
      .join('')}`;
    const lua = this.text(s.path);
    void this.showScript(s.path, lua);
    h.querySelector<HTMLElement>('.scripts-api')!.innerHTML =
      s.kind === 'module'
        ? `Lua · a module ${help('Plain Lua 5.4 that a script loads with <code>local m = require "name"</code>: what it returns is what <code>require</code> gives (a table of functions, usually), and it runs once per side. It is checked as plain Lua, so the API is not offered in it: hand it what it needs as arguments. <b>Loaded by</b> says whose scripts can load it. A require of a module that is not here is marked in the scripts.')}`
        : s.kind === 'detector'
        ? `Lua · the detector's API ${help('A check returns 0 (healthy), 1 (a warning) or 2 (an error), or <code>nil</code> when it cannot be made now. A test returns <code>likely(why)</code>, <code>ruled_out(why)</code> or <code>nil</code>. Both read the window statistics (<code>m(id)</code>, <code>sd(id)</code>, <code>lo</code>, <code>hi</code>, <code>slope</code>, …), the stand (<code>command</code>, <code>onFor</code>, <code>firing</code>, <code>off</code>) and the shared library. See <a href="https://github.com/Chriskm235/HotFire/blob/main/docs/FAILURES.md" target="_blank" rel="noopener">FAILURES.md</a>. <b>In the editor</b>: Ctrl-Space completes a name or a channel, Ctrl-F finds, Ctrl-/ comments a line out, the pointer over a name shows what it is, and a right-click on a name goes to its definition (F12), lists its references (Shift+F12) or renames it everywhere it means the same thing (F2). Ctrl+Shift+O goes to any function, table or variable, here or in any script; ☰ shows the outline. A wavy line marks an error (red) or a warning (yellow, from luacheck): point at it to read it.')}`
        : `Lua · the Game Master's API ${help('The model sets each sensor every step with <code>out(id, value, noise)</code>, <code>tone</code>, <code>band</code> and the rest, and reads <code>phase</code>, <code>tPhase</code> and <code>command</code>. Symptoms change the physics through <code>fx</code> or what a sensor reports with <code>pin</code>, <code>out</code> and <code>quiet</code>. See <a href="https://github.com/Chriskm235/HotFire/blob/main/docs/SIMULATION.md" target="_blank" rel="noopener">SIMULATION.md</a>. <b>In the editor</b>: Ctrl-Space completes a name or a channel, Ctrl-F finds, Ctrl-/ comments a line out, the pointer over a name shows what it is, and a right-click on a name goes to its definition (F12) or renames it everywhere it means the same thing (F2). A wavy line marks an error (red) or a warning (yellow, from luacheck): point at it to read it.')}`;
  }

  /** A module's name (renaming it rewrites every require of it), who loads it, and where it came from. */
  private moduleHead(d: EngineSpec, i: number): string {
    const m = d.lua!.modules[i];
    const at = `lua.modules.${i}`;
    return `<div class="lib-row mod-head">
      ${this.input(`${at}.name`, 'str', 'Module', { cls: 'w-l mono', old: m.name })}
      ${this.select(`${at}.side`, 'opt', 'Loaded by', [
        ['', 'both sides'],
        ['detector', 'the detector'],
        ['simulation', 'the Game Master'],
      ])}
      ${this.project.sourceHtml(m, i)}
      <span class="grow"></span>
      ${this.danger('del-module', 'Delete', i)}
    </div>`;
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
        <div class="scripts-title"><b>Test sequence</b> <code>simulation</code> ${help('The Game Master loops through these phases, or holds the stand in one. The model reads the phase as <code>phase</code> and <code>tPhase</code>, and the firing command as <code>command</code>.')}</div>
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
        <div class="scripts-title"><b>Firing and the log</b> <code>failures</code> ${help(`The detector follows the firing from the firing command, <code>${esc(cmd)}</code>. Rules read <code>firing</code> and <code>off</code>; the run log gets a milestone as each firing starts, settles and ends. An empty field keeps the default, shown greyed.`)}</div>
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
        <h3>The log will read</h3>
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
            ${this.input(`${at}.title`, 'opt', 'Tooltip', { cls: 'grow' })}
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
        <div class="scripts-title"><b>Quick anomalies</b> <code>simulation.presets</code> ${help("One-click buttons on the Game Master's failure tab: each injects one failure mode with its knobs and timing set. An empty field keeps the mode's own value.")}</div>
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
      sym = `<p class="muted">Not injectable.</p><button type="button" data-do="add-symptoms" data-i="${i}">Let the Game Master inject it</button>`;
    else {
      const ps = s.params ?? [];
      const prow = (j: number) => {
        const p = ps[j];
        const pa = `${at}.symptoms.params.${j}`;
        let detail = '';
        if (p.type === 'number')
          detail = ['min', 'max', 'step', 'default'].map((k) => this.input(`${pa}.${k}`, 'num', k, { cls: 'w-s' })).join('') + this.input(`${pa}.unit`, 'str', 'unit', { cls: 'w-s' });
        else if (p.type === 'choice') detail = this.input(`${pa}.options`, 'options', 'options', { cls: 'grow', placeholder: 'value: label, …' }) + this.input(`${pa}.default`, 'str', 'default', { cls: 'w-m' });
        else detail = this.select(`${pa}.default`, 'str', 'default sensor', sensors, 'w-m') + this.input(`${pa}.options`, 'optlist', 'offered', { cls: 'grow', placeholder: 'every sensor' });
        return `<div class="lib-row">${this.input(`${pa}.key`, 'str', 'key', { cls: 'w-m' })}${this.input(`${pa}.label`, 'str', 'label', { cls: 'w-m' })}${this.select(`${pa}.type`, 'str', 'type', [
          ['number', 'number'],
          ['choice', 'choice'],
          ['channel', 'sensor'],
        ])}${detail}<button type="button" class="row-del" data-do="del-param" data-i="${i}" data-j="${j}" aria-label="Remove knob ${esc(p.key)}" title="Remove">✕</button></div>`;
      };
      sym = `
        ${this.input(`${at}.symptoms.clues`, 'str', 'Clues', { cls: 'full', area: true })}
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
        <h4>Knobs ${help("What the Game Master's failure card offers. The scripts read each as <code>p.&lt;key&gt;</code>.")}</h4>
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
        ${this.input(`${at}.summary`, 'str', 'Summary', { cls: 'full', area: true })}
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
        return `<div class="lib-row">${this.select(`${ca}.mode`, 'str', 'Cause (failure mode)', modes, 'w-l')}${this.input(`${ca}.on`, 'opt', 'on', { cls: 'w-m mono', placeholder: 'its channel, or {ch}' })}${this.input(`${ca}.because`, 'str', 'Because', { cls: 'grow' })}<button type="button" data-key="${test}">${this.text(test).trim() ? 'Edit test' : 'Add a test'}</button><button type="button" class="row-del" data-do="del-cand" data-i="${i}" data-j="${j}" aria-label="Remove candidate ${esc(c.mode)}" title="Remove">✕</button></div>`;
      })
      .join('');
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Rule</b> <code>${esc(at)}</code></div>
        <div class="lib-row">
          ${this.input(`${at}.id`, 'str', 'ID', { cls: 'w-m mono' })}
          ${this.input(`${at}.title`, 'str', 'Title', { cls: 'grow' })}
          ${this.input(`${at}.part`, 'opt', 'Shows on part', { cls: 'w-m mono', placeholder: 'its first channel’s part', list: 'lib-parts' })}
          <datalist id="lib-parts">${(d.schematic?.parts ?? []).map((p) => `<option value="${esc(p.id)}">${esc(p.name ?? '')}</option>`).join('')}</datalist>
        </div>
        <div class="lib-row">
          ${this.input(`${at}.channels`, 'list', 'Channels', { cls: 'w-l mono' })}
          ${this.input(`${at}.each`, 'optlist', 'Each', { cls: 'w-l mono', placeholder: 'none: one rule' })}
          ${this.input(`${at}.needs`, 'optlist', 'Also reads', { cls: 'w-m mono', placeholder: 'none' })}
          ${this.check(`${at}.sensor`, 'about one sensor’s own reading')}
        </div>
        <div class="lib-row">
          ${this.input(`${at}.persist`, 'num', 'opens after, s', { cls: 'w-s', placeholder: '0.2' })}
          ${this.input(`${at}.clear`, 'num', 'clears after, s', { cls: 'w-s', placeholder: '1' })}
          ${this.input(`${at}.hold`, 'num', 'verdict hold, s', { cls: 'w-s', placeholder: '0.5' })}
          ${r.each ? this.input(`${at}.vars`, 'json', 'vars per channel (JSON)', { cls: 'grow mono', placeholder: '{ "FM_OX": { "side": "ox" } }' }) : ''}
        </div>
        <div class="lib-row">
          ${this.input(`${at}.trigger`, 'opt', 'Trigger, every sample', { cls: 'grow mono', placeholder: r.each ? 'none (e.g. {ch} > hi)' : 'none (e.g. PC > 160)' })}
          ${help(`A formula the GPU checks on <b>every sample</b>, in the language of derived channels: channel ids, constants, <code>and</code>, <code>or</code> and comparisons${r.each ? ', with <code>{ch}</code> for each channel' : ''}. It times the anomaly; the check still judges it. While the trigger holds, a check that returns 1 or 2 opens the anomaly at once, with no persist time, starting at the first sample of the trigger's run. A check that returns 0 opens nothing.`)}
        </div>
        <h3>Candidate causes ${help('In the order the operator should read them. Each test rules its cause out, or marks it likely, from the other channels.')}</h3>
        ${cands || '<p class="muted">None yet.</p>'}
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
    // a module renamed: every require of it follows
    if (committed && el.dataset.old !== undefined && /^lua\.modules\.\d+\.name$/.test(path)) {
      const old = el.dataset.old;
      const now = el.value.trim();
      el.dataset.old = now;
      if (old && now && old !== now) {
        const n = renameModule(
          d,
          old,
          now,
          scriptsOf(d).map((x) => ({ path: x.path, get: () => this.text(x.path), set: (t: string) => setPath(d as unknown as Obj, x.path, t) })),
        );
        this.spec.changed();
        this.drawList();
        if (n) {
          this.flashNote = `Renamed the module: ${n} require${n === 1 ? '' : 's'} changed.`;
          this.note(this.flashNote);
        }
        return;
      }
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
    const ol = (e.target as HTMLElement).closest<HTMLElement>('[data-ol]');
    if (ol) {
      const it = this.outline[Number(ol.dataset.ol)];
      if (it) this.editor?.select(it.from, it.to);
      return;
    }
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-key], [data-do]');
    if (!b || !this.host?.contains(b) || (b as HTMLButtonElement).disabled) return;
    if (b.dataset.key !== undefined) {
      this.open(b.dataset.key);
      return;
    }
    if (b.dataset.do === 'outline') return this.toggleOutline();
    if (b.dataset.do?.startsWith('pj-')) {
      this.project.onClick(b.dataset.do, b);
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
      case 'del-module': {
        const name = d.lua!.modules[i].name;
        d.lua!.modules.splice(i, 1);
        if (!d.lua!.modules.length) delete d.lua;
        note = `Deleted the module ${name}.`;
        go = d.lua?.modules.length ? `lua.modules.${Math.min(i, d.lua.modules.length - 1)}.code` : 'mod:add';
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
    if (act === 'start-library' || act === 'del-module') {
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
  /** Write the open script's new Lua into the draft. */
  private writeScript(lua: string): void {
    const s = this.script();
    if (!s) return;
    setPath(this.spec.draft() as unknown as Obj, s.path, s.optional && !lua.trim() ? undefined : lua);
    this.spec.changed();
    this.drawList();
  }

  private note(text: string, tone: '' | 'bad' | 'warn' = ''): void {
    const el = this.host?.querySelector<HTMLElement>('.scripts-note');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('bad', tone === 'bad');
    el.classList.toggle('warn', tone === 'warn');
  }

  /** The editor in this render of the panel, made the first time it is needed. */
  private async lua(): Promise<LuaEditor> {
    const el = this.host!.querySelector<HTMLElement>('.scripts-lua')!;
    if (this.editor && this.editorIn === el) return this.editor;
    this.editorLoad ??= import('./lua-editor').then((m) => {
      this.editor?.destroy();
      const ed = new m.LuaEditor(el, {
        onChange: (text) => {
          this.writeScript(text);
          const flash = this.flashNote;
          this.flashNote = '';
          void this.lint(text, undefined, flash);
        },
        nav: (text, pos) => this.navAt(text, pos),
        symbols: (all) => this.symbols(all),
        onCursor: (pos) => {
          this.cursorAt = pos;
          cancelAnimationFrame(this.cursorFrame);
          this.cursorFrame = requestAnimationFrame(() => this.markOutline());
        },
      });
      this.editor = ed;
      this.editorIn = el;
      this.editorLoad = null;
      return ed;
    });
    return this.editorLoad;
  }

  /** What the editor should know of the script at `path`: the library's or the model's globals included. */
  private async context(path: string): Promise<LuaContext> {
    const d = this.spec.draft();
    const role = roleOf(path);
    const defined = role === 'check' || role === 'test' ? await definedBy(d.failures?.library ?? '', 'library') : role === 'physics' || role === 'sensors' ? await definedBy(d.simulation?.model ?? '', 'model') : [];
    return contextOf(d, path, defined);
  }

  private async showScript(path: string, lua: string): Promise<void> {
    const seq = ++this.checkSeq;
    const [ed, ctx] = await Promise.all([this.lua(), this.context(path)]);
    if (seq !== this.checkSeq || this.selected !== path) return;
    ed.open(lua, ctx);
    const go = this.pendingSelect;
    this.pendingSelect = null;
    if (go?.path === path) ed.select(go.from, go.to);
    await this.lint(lua, ctx);
  }

  // ── the outline and the symbol picker ───────────────────────────────────────
  /** List the open script's symbols; null: it does not compile, so the last list stays, greyed. */
  private drawOutline(items: OutlineItem[] | null): void {
    const nav = this.host?.querySelector<HTMLElement>('.scripts-outline');
    if (!nav) return;
    nav.classList.toggle('stale', items === null);
    if (items === null) return;
    this.outline = items;
    nav.innerHTML = items.length
      ? items
          .map((it, i) => {
            const [glyph, kind] = SYMBOL_MARK[it.kind] ?? ['·', it.kind];
            // a field shows its own name: the indent says whose it is
            const name = it.kind === 'field' ? it.name.slice(it.name.lastIndexOf('.') + 1) : it.name;
            return `<button type="button" data-ol="${i}" style="padding-left:${6 + it.depth * 12}px" title="${esc(`${kind} ${it.name}${it.detail} · line ${it.line}`)}"><span class="ol-kind k-${it.kind.replace(' ', '-')}">${glyph}</span><span class="ol-name">${esc(name)}</span><span class="ol-detail">${esc(it.detail)}</span></button>`;
          })
          .join('')
      : '<p class="muted">No symbols.</p>';
    this.markOutline();
  }

  /** Mark the symbol the cursor is in or after. */
  private markOutline(): void {
    const nav = this.host?.querySelector<HTMLElement>('.scripts-outline');
    if (!nav || nav.hidden) return;
    let k = -1;
    this.outline.forEach((it, i) => {
      if (it.from <= this.cursorAt) k = i;
    });
    for (const b of nav.querySelectorAll<HTMLElement>('[data-ol]')) b.classList.toggle('on', Number(b.dataset.ol) === k);
    // keep it in view, scrolling the outline alone (not the page)
    const on = nav.querySelector<HTMLElement>('.on');
    if (on) {
      const top = on.offsetTop;
      if (top < nav.scrollTop) nav.scrollTop = top - 4;
      else if (top + on.offsetHeight > nav.scrollTop + nav.clientHeight) nav.scrollTop = top + on.offsetHeight - nav.clientHeight + 4;
    }
  }

  private toggleOutline(): void {
    this.outlineOn = !this.outlineOn;
    try {
      localStorage.setItem(OUTLINE_KEY, this.outlineOn ? '1' : '0');
    } catch {
      /* a private window: it holds for this page */
    }
    const h = this.host;
    if (!h) return;
    h.querySelector('.scripts-code')?.classList.toggle('with-outline', this.outlineOn);
    h.querySelector<HTMLElement>('.scripts-outline')!.hidden = !this.outlineOn;
    h.querySelector('.scripts-outline-btn')?.setAttribute('aria-pressed', String(this.outlineOn));
    this.markOutline();
  }

  /** The picker's symbols: the open script's, or every script's (each script itself among them). */
  private async symbols(all: boolean): Promise<PickItem[]> {
    const s = this.script();
    if (!s) return [];
    const text = this.editor?.text() ?? this.text(s.path);
    if (!all) {
      const items = (await outlineOf(text)) ?? this.outline;
      return items.map((it) => ({ kind: it.kind, name: it.name, detail: it.detail, where: `line ${it.line}`, go: () => this.editor?.select(it.from, it.to) }));
    }
    const out: PickItem[] = [];
    for (const sc of scriptsOf(this.spec.draft())) {
      const t = sc.path === s.path ? text : this.text(sc.path);
      if (!t.trim()) continue;
      out.push({ kind: 'script', name: sc.label, detail: '', where: sc.path, go: () => this.open(sc.path) });
      const items = (await outlineOf(t)) ?? [];
      // a check's or a test's own locals are many and alike: only a library's or a model's are listed
      const body = isBody(roleOf(sc.path));
      for (const it of items) if (!(body && it.kind === 'local')) out.push({ kind: it.kind, name: it.name, detail: it.detail, where: `${sc.label} · line ${it.line}`, go: () => this.goTo(sc.path, it.from, it.to) });
    }
    return out;
  }

  /** Open a script and select a range in it. */
  private goTo(path: string, from: number, to: number): void {
    if (path === this.selected) return this.editor?.select(from, to);
    this.pendingSelect = { path, from, to };
    this.open(path);
  }

  /** Open a form and bring one of its fields into view. */
  private goToField(key: string, field: string): void {
    this.open(key);
    const el = this.host?.querySelector<HTMLElement>(`[data-f="${field}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.focus();
  }

  /** Every script on the same side as the open one (the detector's, or the Game Master's), with its text. */
  private sideScripts(kind: ScriptKind): Array<{ path: string; text: string }> {
    return scriptsOf(this.spec.draft())
      .filter((x) => x.kind === kind)
      .map((x) => ({ path: x.path, text: this.text(x.path) }))
      .filter((x) => x.text.trim());
  }

  /** What the name at `pos` in the open script is, where it is defined, and how it can be renamed. */
  private async navAt(text: string, pos: number): Promise<NavInfo | null> {
    const found = await this.navCore(text, pos);
    if (!found) return null;
    const { reach, ...info } = found;
    return { ...info, references: () => this.references(text, info, reach) };
  }

  /** Every place that refers to what `info` names: in the open script, and as far as `reach` goes. */
  private async references(text: string, info: NavInfo, reach?: Reach): Promise<{ refs: LuaReference[]; skipped: string[] }> {
    const s = this.script();
    if (!s) return { refs: [], skipped: [] };
    const lc = await import('./luacheck');
    const scripts = scriptsOf(this.spec.draft()).map((x) => ({ path: x.path, label: x.label, kind: x.kind, text: x.path === s.path ? text : this.text(x.path) }));
    const found = await referencesIn(reach ?? { kind: 'here', ranges: info.occurrences }, s.path, scripts, lc.luaSymbols);
    return { refs: found.refs.map((r): LuaReference => ({ ...r, go: () => this.goTo(r.path, r.from, r.to) })), skipped: found.skipped };
  }

  private async navCore(text: string, pos: number): Promise<Found | null> {
    const s = this.script();
    if (!s) return null;
    const d = this.spec.draft();
    const ctx = await this.context(s.path);
    const mask = codeMask(text);
    const at = mask[pos] ?? mask[pos - 1];
    const no = (reason: string) => ({ reason });
    // a channel id in quotes
    if (at === 1 || (pos > 0 && mask[pos - 1] === 1 && mask[pos] !== 0)) {
      const w = wordAround(text, pos, /[\w.\-]/);
      if (!w) return null;
      // a module's name: require 'util.stats'
      if (/\brequire\s*\(?\s*$/.test(text.slice(Math.max(0, w.from - 30), w.from - 1))) {
        const mi = (d.lua?.modules ?? []).findIndex((x) => x.name === w.name);
        const re = new RegExp(`\\brequire\\s*\\(?\\s*(['"])${w.name.replace(/\./g, '\\.')}\\1`, 'g');
        const occ = [...text.matchAll(re)].filter((x) => mask[x.index!] === 0).map((x) => ({ from: x.index! + x[0].length - 1 - w.name.length, to: x.index! + x[0].length - 1 }));
        return {
          ...w,
          definition: mi >= 0 ? { go: () => this.open(`lua.modules.${mi}.code`) } : { note: LUA_GLOBALS.has(w.name) ? 'One of Lua\'s own libraries.' : `No module named ${w.name}: add it under Lua modules.` },
          rename: no("A module is renamed in its own head (its name): every require of it follows."),
          occurrences: occ,
        };
      }
      const si = d.sensors.findIndex((c) => c.id === w.name);
      const di = d.derived.findIndex((c) => c.id === w.name);
      if (si < 0 && di < 0) return null;
      const occ = [...text.matchAll(new RegExp(`(['"])${w.name.replace(/[.\-]/g, '\\$&')}\\1`, 'g'))].filter((x) => mask[x.index!] === 1).map((x) => ({ from: x.index! + 1, to: x.index! + 1 + w.name.length }));
      const path = si >= 0 ? `sensors.${si}.id` : `derived.${di}.id`;
      return { ...w, definition: { go: () => this.spec.reveal?.(path) }, rename: no('A channel is renamed on the Channels tab.'), occurrences: occ, reach: { kind: 'channel', id: w.name } };
    }
    if (at === 2) return null;
    const w = wordAround(text, pos, /\w/);
    if (!w || /^\d/.test(w.name)) return null;
    // a table's field: p.rate, fx.throat, cutoff.ago, math.floor
    const obj = /([A-Za-z_]\w*)?\s*[.:]\s*$/.exec(text.slice(Math.max(0, w.from - 60), w.from));
    if (obj) {
      const occ = obj[1] ? [...text.matchAll(new RegExp(`\\b${obj[1]}\\s*[.:]\\s*(${w.name})\\b`, 'g'))].filter((x) => mask[x.index!] === 0).map((x) => ({ from: x.index! + x[0].length - w.name.length, to: x.index! + x[0].length })) : [];
      const mm = /^failures\.modes\.(\d+)\./.exec(s.path);
      const knobs = mm ? (d.failures?.modes[Number(mm[1])]?.symptoms?.params ?? []) : [];
      const kj = obj[1] === 'p' ? knobs.findIndex((q) => q.key === w.name) : -1;
      if (kj >= 0 && mm)
        return {
          ...w,
          definition: { go: () => this.goToField(`mode:${mm[1]}`, `failures.modes.${mm[1]}.symptoms.params.${kj}.key`) },
          rename: no("A knob is renamed in its failure mode's form."),
          occurrences: occ,
          reach: { kind: 'field', obj: 'p', key: w.name, paths: [`failures.modes.${mm[1]}.symptoms.physics`, `failures.modes.${mm[1]}.symptoms.sensors`] },
        };
      const note = (obj[1] && describe(w.name, ctx, obj[1])?.info) || 'A field of a table: it is set wherever the table is filled.';
      const reach: Reach | undefined = obj[1] === 'fx' && !isDetector(ctx.role) ? { kind: 'field', obj: 'fx', key: w.name, paths: 'side' } : undefined;
      return { ...w, definition: { note }, rename: no('Only names are renamed here, not fields.'), occurrences: occ, reach };
    }
    const lc = await import('./luacheck');
    const syms = await lc.luaSymbols(text, ctx.role);
    if (!syms) return { ...w, definition: { note: 'The script does not compile yet.' }, rename: no('The script does not compile yet.'), occurrences: [] };
    const sym = symbolAt(syms, pos);
    if (!sym) return null;
    const occ = occurrencesOf(syms, sym);
    const here = new Set(syms.map((x) => x.name));
    const places = (n: number, where: string) => `${n} place${n === 1 ? '' : 's'} ${where}`;
    const local = (n: string) => {
      this.flashNote = `Renamed ${sym.name} to ${n}: ${places(occ.length, 'in this script')}.`;
      this.editor?.replace(occ, n);
    };
    // a local, an argument or a loop variable
    if (sym.binding) {
      const decl = declarationOf(syms, sym);
      if (!decl || decl.hidden) {
        const info = describe(sym.name, ctx)?.info ?? '';
        return { ...w, definition: { note: `An argument of the function this script is the body of. ${info}` }, rename: no('An argument of the hidden function keeps its name.'), occurrences: occ };
      }
      return { ...w, definition: { go: () => this.editor?.select(decl.from, decl.to) }, rename: { scope: places(occ.length, 'in this script'), problem: (n) => nameProblem(n, sym.name, here, ctx), apply: local }, occurrences: occ };
    }
    // a global
    // a module's globals are its own (it runs in the same state, but nothing else should lean on them)
    const home = ctx.role === 'module' ? s.path : isDetector(ctx.role) ? 'failures.library' : 'simulation.model';
    const homeRole = isDetector(ctx.role) ? 'library' : 'model';
    const setHere = syms.find((x) => x.binding === 0 && x.name === sym.name && x.decl);
    const api = apiOf(ctx.role).find((e) => e.name === sym.name);
    const ci = d.constants.findIndex((c) => c.id === sym.name);
    const reach: Reach = { kind: 'global', name: sym.name, all: ci >= 0 };
    let definition: NavInfo['definition'];
    if (setHere && s.path === home) definition = { go: () => this.editor?.select(setHere.from, setHere.to) };
    else if (ctx.defined.includes(sym.name)) {
      const hs = (await lc.luaSymbols(this.text(home), homeRole)) ?? [];
      const hd = hs.find((x) => x.binding === 0 && x.name === sym.name && x.decl);
      definition = hd ? { go: () => this.goTo(home, hd.from, hd.to) } : { note: `Defined by the ${isDetector(ctx.role) ? 'shared library' : 'model'}.` };
    } else if (api) definition = { note: `Built in: ${api.sig ?? api.name}. ${api.info}` };
    else if (ci >= 0) definition = { go: () => this.spec.reveal?.(`constants.${ci}.id`) };
    else if (LUA_GLOBALS.has(sym.name)) definition = { note: 'Built into Lua.' };
    else if (setHere) definition = { go: () => this.editor?.select(setHere.from, setHere.to) };
    else definition = { note: `Nothing defines ${sym.name}.` };
    if (ci >= 0) return { ...w, definition, rename: no('A constant is renamed on the Channels tab.'), occurrences: occ, reach };
    if (reservedNames(ctx).has(sym.name)) return { ...w, definition, rename: no('Built in: it keeps its name.'), occurrences: occ, reach };
    const shared = ctx.role !== 'module' && (ctx.defined.includes(sym.name) || (s.path === home && !!setHere));
    if (!shared) return { ...w, definition, rename: { scope: places(occ.length, 'in this script'), problem: (n) => nameProblem(n, sym.name, here, ctx), apply: local }, occurrences: occ, reach };
    // defined by the library or the model: renamed in every script on its side that uses it
    const touched: Array<{ path: string; text: string; uses: Array<{ from: number; to: number }> }> = [];
    const used = new Set(here);
    for (const x of this.sideScripts(s.kind)) {
      if (x.path === s.path) continue;
      const xs = await lc.luaSymbols(x.text, roleOf(x.path));
      if (!xs) return { ...w, definition, rename: no(`${x.path} does not compile: fix it first.`), occurrences: occ, reach };
      const uses = globalUses(xs, sym.name);
      if (!uses.length) continue;
      touched.push({ ...x, uses });
      for (const y of xs) used.add(y.name);
    }
    const total = occ.length + touched.reduce((a, x) => a + x.uses.length, 0);
    const n = touched.length + 1;
    return {
      ...w,
      definition,
      rename: {
        scope: places(total, `in ${n} script${n === 1 ? '' : 's'}`),
        problem: (name) => nameProblem(name, sym.name, used, { ...ctx, defined: ctx.defined.filter((x) => x !== sym.name) }),
        apply: (name) => {
          for (const x of touched) setPath(d as unknown as Obj, x.path, replaceRanges(x.text, x.uses, name));
          this.flashNote = `Renamed ${sym.name} to ${name}: ${places(total, `in ${n} script${n === 1 ? '' : 's'}`)}.`;
          this.editor?.replace(occ, name);
        },
      },
      occurrences: occ,
      reach,
    };
  }

  /**
   * Check the script as it stands: compiled by real Lua (an error is marked where Lua says, and
   * named in the note), then, if it compiles, read by luacheck. Only the newest answer is shown.
   */
  private checkSeq = 0;
  private async lint(lua: string, known?: LuaContext, flash = ''): Promise<void> {
    const seq = ++this.checkSeq;
    const s = this.script();
    if (!s) return;
    const ctx = known ?? (await this.context(s.path));
    const err = await luaSyntaxError(lua, isBody(ctx.role)).catch((e: unknown) => String(e));
    let marks = err ? [syntaxDiagnostic(err, lua)] : [];
    let outline: OutlineItem[] | null = null;
    if (!err) {
      const lc = await import('./luacheck');
      const warn = await lc.lintScript(lua, ctx).catch(() => []);
      marks = [...warn, ...unknownChannels(lua, ctx), ...unknownModules(lua, ctx)].sort((a, b) => a.from - b.from);
      outline = await outlineOf(lua);
    }
    if (seq !== this.checkSeq || this.selected !== s.path) return;
    this.drawOutline(outline);
    this.editor?.setContext(ctx);
    this.editor?.setDiagnostics(marks);
    this.note(err ? `Syntax: ${err}` : marks.length ? `${marks.length} warning${marks.length === 1 ? '' : 's'}` : flash, err ? 'bad' : marks.length ? 'warn' : '');
  }
}
