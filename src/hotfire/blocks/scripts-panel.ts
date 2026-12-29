/**
 * The Engine spec tab's script editor: every Lua script in the draft spec (the failure library's
 * shared code, each rule's check, each candidate's test, each failure's symptoms and the
 * simulation's model), edited as blocks or as Lua. Both views edit the same Lua in the draft;
 * the blocks are made from it each time a script is opened.
 *
 * Blockly is loaded the first time the block view is shown.
 */
import type { EngineSpec } from '../../shared/spec/types';
import { LuaSyntaxError, parseLua } from './lua-parse';
import type { BlockEditor, ScriptKind } from './block-editor';

export interface ScriptsHost {
  draft(): EngineSpec;
  /** A script or one of its texts changed in the draft. */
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
function setPath(root: Obj, path: string, value: unknown): void {
  const keys = path.split('.');
  let o = root;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== 'object' || o[k] === null) o[k] = {};
    o = o[k] as Obj;
  }
  if (value === undefined) delete o[keys[keys.length - 1]];
  else o[keys[keys.length - 1]] = value;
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
      const texts: Array<[string, string, boolean]> = [
        [`${at}.name`, 'Name', false],
        [`${at}.summary`, 'Summary', true],
        [`${at}.symptoms.clues`, 'Clues', true],
      ];
      out.push({ path: `${at}.symptoms.physics`, label: `${m.id} · physics`, kind: 'simulation', texts, group: 'Failure symptoms (Game Master)', optional: true });
      out.push({ path: `${at}.symptoms.sensors`, label: `${m.id} · sensors`, kind: 'simulation', texts, group: 'Failure symptoms (Game Master)', optional: true });
    });
  }
  if (spec.simulation) out.push({ path: 'simulation.model', label: 'Model', kind: 'simulation', texts: [], group: 'Simulation (Game Master)', optional: false });
  return out;
}

export class ScriptsPanel {
  private host: HTMLElement | null = null;
  private selected = '';
  private view: 'blocks' | 'lua' = 'blocks';
  private editor: BlockEditor | null = null;
  private loading: Promise<typeof import('./block-editor')> | null = null;
  private filter = '';

  constructor(private readonly spec: ScriptsHost) {}

  /** Draw into `host` (the tab re-renders: the old block workspace goes with its element). */
  mount(host: HTMLElement): void {
    this.editor?.dispose();
    this.editor = null;
    this.host = host;
    const scripts = scriptsOf(this.spec.draft());
    if (!scripts.some((s) => s.path === this.selected)) this.selected = scripts[0]?.path ?? '';
    host.innerHTML = `
      <h2>Scripts <span class="muted">· the failure library and the Game Master's simulation, as blocks or as Lua</span></h2>
      <p class="muted">Every check, test, symptom and model in the spec is Lua (<a href="https://github.com/Chriskm235/HotFire/blob/main/docs/FAILURES.md" target="_blank" rel="noopener">failure library</a>, <a href="https://github.com/Chriskm235/HotFire/blob/main/docs/SIMULATION.md" target="_blank" rel="noopener">simulation</a>). The block view is made from that Lua each time a script is opened and writes Lua back as you edit, so both views edit the same script and the bundle file stays plain Lua. Moving blocks around or only looking changes nothing.</p>
      ${
        scripts.length
          ? `<div class="scripts">
        <nav class="scripts-list" aria-label="Scripts">
          <input class="field scripts-filter" type="search" placeholder="Filter scripts" aria-label="Filter scripts" value="${esc(this.filter)}" />
          <div class="scripts-items"></div>
        </nav>
        <div class="scripts-main">
          <div class="scripts-head"></div>
          <div class="scripts-tabs" role="tablist">
            <button type="button" role="tab" data-view="blocks">Blocks</button>
            <button type="button" role="tab" data-view="lua">Lua</button>
            <span class="scripts-note" role="status" aria-live="polite"></span>
          </div>
          <div class="scripts-blocks"></div>
          <textarea class="scripts-lua" spellcheck="false" aria-label="Lua"></textarea>
        </div>
      </div>`
          : `<p class="muted">This spec has no failure library and no simulation yet.</p>`
      }`;
    if (!scripts.length) return;
    host.querySelector('.scripts-filter')!.addEventListener('input', (e) => {
      this.filter = (e.target as HTMLInputElement).value;
      this.drawList();
    });
    host.querySelector('.scripts-items')!.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-path]');
      if (b) this.open(b.dataset.path!);
    });
    host.querySelector('.scripts-tabs')!.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-view]');
      if (b) this.setView(b.dataset.view as 'blocks' | 'lua');
    });
    host.querySelector('.scripts-lua')!.addEventListener('input', (e) => {
      const text = (e.target as HTMLTextAreaElement).value;
      this.write(text);
      this.syntaxNote(text);
    });
    this.drawList();
    this.open(this.selected);
  }

  private current(): Script | undefined {
    return scriptsOf(this.spec.draft()).find((s) => s.path === this.selected);
  }

  private text(path: string): string {
    return String(getPath(this.spec.draft(), path) ?? '');
  }

  private drawList(): void {
    const list = this.host?.querySelector('.scripts-items');
    if (!list) return;
    const q = this.filter.trim().toLowerCase();
    let group = '';
    let html = '';
    for (const s of scriptsOf(this.spec.draft())) {
      if (q && !s.label.toLowerCase().includes(q)) continue;
      if (s.group !== group) {
        group = s.group;
        html += `<h4>${esc(group)}</h4>`;
      }
      const empty = !this.text(s.path).trim();
      html += `<button type="button" class="${s.path === this.selected ? 'on' : ''}${empty ? ' empty' : ''}" data-path="${esc(s.path)}" title="${esc(s.label)}${empty ? ' (none yet)' : ''}">${esc(s.label)}</button>`;
    }
    list.innerHTML = html || '<p class="muted">No script matches.</p>';
  }

  private open(path: string): void {
    this.selected = path;
    this.drawList();
    const s = this.current();
    const head = this.host?.querySelector<HTMLElement>('.scripts-head');
    if (!s || !head) return;
    head.innerHTML = `<div class="scripts-title"><b>${esc(s.label)}</b> <code>${esc(s.path)}</code>${s.optional ? ' <span class="muted">· optional: leave it empty for none</span>' : ''}</div>${s.texts
      .map(([p, label, long]) => `<label class="scripts-text${long ? ' long' : ''}">${esc(label)} <input class="field" data-k="${esc(p)}" data-kind="str" value="${esc(this.text(p))}" aria-label="${esc(label)}" /></label>`)
      .join('')}`;
    const ta = this.host!.querySelector<HTMLTextAreaElement>('.scripts-lua')!;
    ta.value = this.text(path);
    this.setView(this.view);
  }

  private setView(view: 'blocks' | 'lua'): void {
    const h = this.host;
    if (!h) return;
    const s = this.current();
    if (!s) return;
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
      this.editor = new BlockEditor(blocks, (out) => this.write(out));
    }
    const d = this.spec.draft();
    const channels = [...d.sensors, ...d.derived].map((c) => c.id);
    const err = this.editor.load(lua, s.kind, channels, d.constants.map((c) => c.id));
    this.editor.resize();
    this.note(err ? `Fix this Lua to see it as blocks: ${err}` : `${s.kind === 'detector' ? "The detector's" : "The Game Master's"} Lua API is in the toolbox's first categories. Right-click a block for help, to duplicate it or to add a comment.`, !!err);
  }

  /** Write a script's new Lua into the draft. */
  private write(lua: string): void {
    const s = this.current();
    if (!s) return;
    const d = this.spec.draft() as unknown as Obj;
    setPath(d, s.path, s.optional && !lua.trim() ? undefined : lua);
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
