/**
 * The script editor: CodeMirror 6 (MIT) with Lua highlighting, line numbers, bracket matching,
 * auto-indent, folding, search (Ctrl-F), undo, completions of the API, the spec's channels,
 * constants and knobs (Ctrl-Space, or as you type), a note on any API name under the pointer,
 * errors and warnings marked where they are, and a menu on right-click: go to a name's definition
 * (F12), list every reference to it across the scripts (Shift-F12), rename it everywhere it means
 * the same thing (F2), select its occurrences, cut, copy and paste; and a picker that goes to any
 * function, table or variable of this script or of every script (Ctrl+Shift+O). The scripts panel loads it the first time a script is opened, so the rest of the page
 * does not wait for it, and answers what a name is and where it is defined.
 */
import { EditorSelection, EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
  closeHoverTooltips,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  hoverTooltip,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, StreamLanguage, bracketMatching, foldGutter, foldKeymap, foldService, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionContext } from '@codemirror/autocomplete';
import { lintGutter, lintKeymap, setDiagnostics } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';
import { SYMBOL_MARK, codeMask, complete, describe, describeChannel, type LuaContext, type LuaDiagnostic } from './lua-api';
import { fuzzyMatch } from './lua-refs';

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: '#c792ea' },
  { tag: [t.string, t.special(t.string)], color: '#9ccc65' },
  { tag: t.number, color: '#f78c6c' },
  { tag: [t.bool, t.null, t.atom], color: '#f78c6c' },
  { tag: t.comment, color: '#6f6f6f', fontStyle: 'italic' },
  { tag: [t.variableName, t.name], color: '#efefef' },
  { tag: t.standard(t.variableName), color: '#82aaff' },
  { tag: t.operator, color: '#89ddff' },
  { tag: t.bracket, color: '#9c9c9c' },
]);

const theme = EditorView.theme(
  {
    '&': { height: '560px', background: '#161718', color: 'var(--text-primary)', fontSize: '12px', border: '1px solid var(--border)', borderRadius: '6px' },
    '&.cm-focused': { outline: '2px solid var(--accent)', outlineOffset: '1px' },
    '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.5' },
    '.cm-content': { caretColor: 'var(--text-primary)' },
    '.cm-cursor': { borderLeftColor: 'var(--text-primary)' },
    '.cm-gutters': { background: '#161718', color: 'var(--text-tertiary)', border: 'none' },
    '.cm-activeLine': { background: 'rgba(255,255,255,0.03)' },
    '.cm-activeLineGutter': { background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { background: '#1d3550 !important' },
    '.cm-selectionMatch': { background: 'rgba(51,140,237,0.18)' },
    '&.cm-focused .cm-matchingBracket': { background: 'rgba(51,140,237,0.3)', outline: 'none' },
    '.cm-tooltip': { background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: '6px', color: 'var(--text-primary)' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: '#1d3550', color: 'var(--text-primary)' },
    '.cm-completionDetail': { color: 'var(--text-tertiary)', fontStyle: 'normal', marginLeft: '8px' },
    '.cm-completionInfo': { maxWidth: '320px', padding: '6px 9px', fontFamily: 'var(--font)', fontSize: '12px' },
    '.cm-hover': { maxWidth: '360px', padding: '6px 9px', fontSize: '12px' },
    '.cm-hover b': { fontFamily: 'var(--mono)', fontWeight: '600' },
    '.cm-panels': { background: 'var(--surface-1)', color: 'var(--text-primary)', borderColor: 'var(--border)' },
    '.cm-panel input, .cm-panel button': { font: 'inherit', fontSize: '12px' },
    '.cm-searchMatch': { background: 'rgba(251,179,21,0.25)' },
    '.cm-foldPlaceholder': { background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--text-secondary)' },
    '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--critical)', textUnderlineOffset: '3px' },
    '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy var(--warning)', textUnderlineOffset: '3px' },
    '.cm-diagnostic': { fontFamily: 'var(--font)', fontSize: '12px' },
  },
  { dark: true },
);

/** Fold a line whose following lines are indented deeper, up to the last of them. */
const indentFold = foldService.of((state, from, to) => {
  const line = state.doc.lineAt(from);
  const ind = (s: string) => /^\s*/.exec(s)![0].length;
  if (!line.text.trim()) return null;
  const base = ind(line.text);
  let end = line.number;
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    const l = state.doc.line(n);
    if (!l.text.trim()) continue;
    if (ind(l.text) <= base) break;
    end = n;
  }
  return end > line.number ? { from: to, to: state.doc.line(end).to } : null;
});

/** What the name at a place in the script is, and what can be done with it (the scripts panel works it out). */
export interface NavInfo {
  from: number;
  to: number;
  name: string;
  /** Go to where it is defined, or why there is nowhere to go */
  definition: { go: () => void } | { note: string };
  /** Rename it: where the rename reaches, why a name will not do, and doing it; or why it cannot be renamed here */
  rename: { scope: string; problem: (name: string) => string | null; apply: (name: string) => void | Promise<void> } | { reason: string };
  /** Every place in this script that means the same thing */
  occurrences: Array<{ from: number; to: number }>;
  /** Every place in every script it reaches; `skipped`: scripts that do not compile, so were not read */
  references?: () => Promise<{ refs: LuaReference[]; skipped: string[] }>;
}

/** One place a name is used: its script, line (1-based) and that line's text, with the name at col…col+len. */
export interface LuaReference {
  path: string;
  label: string;
  line: number;
  text: string;
  col: number;
  len: number;
  go: () => void;
}
export type LuaNav = (text: string, pos: number) => Promise<NavInfo | null>;

/** A symbol the picker offers: a function, table, variable or field, or a whole script. */
export interface PickItem {
  /** function, local function, method, global, local, field, or script */
  kind: string;
  name: string;
  /** A function's arguments */
  detail: string;
  /** Where it is: "line 12", "Shared library · line 12" */
  where: string;
  go: () => void;
}

export interface LuaEditorOptions {
  /** The text changed by the person (or a rename) */
  onChange: (text: string) => void;
  /** What the name at a place is (the right-click menu, F12, F2, Shift+F12) */
  nav?: LuaNav;
  /** The symbols to pick from: this script's, or (all) every script's */
  symbols?: (all: boolean) => Promise<PickItem[]>;
  /** The cursor moved */
  onCursor?: (pos: number) => void;
}


const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = (k: string) => (isMac ? `⌘${k}` : `Ctrl+${k}`);

export class LuaEditor {
  private readonly view: EditorView;
  private ctx: LuaContext | null = null;
  private readonly extensions: Extension[];
  /** The open menu or rename box, and how to close it */
  private popup: { el: HTMLElement; close: () => void } | null = null;

  private readonly nav?: LuaNav;

  constructor(
    parent: HTMLElement,
    private readonly opts: LuaEditorOptions,
  ) {
    this.nav = opts.nav;
    const source = (c: CompletionContext) => {
      if (!this.ctx) return null;
      const line = c.state.doc.lineAt(c.pos);
      const words = [...new Set(c.state.doc.toString().match(/\b[A-Za-z_]\w*\b/g) ?? [])];
      const r = complete(line.text.slice(0, c.pos - line.from), line.from, this.ctx, words, c.explicit);
      if (!r) return null;
      return { from: r.from, options: r.options, validFor: /^[\w.\-]*$/ };
    };
    const hover = hoverTooltip((view, pos) => {
      if (!this.ctx || this.popup) return null;
      const text = view.state.doc.toString();
      const wordAt = view.state.wordAt(pos);
      if (!wordAt) return null;
      const word = text.slice(wordAt.from, wordAt.to);
      const mask = codeMask(text);
      let d = null;
      if (mask[wordAt.from] === 1) d = describeChannel(word, this.ctx);
      else if (mask[wordAt.from] === 0) {
        const m = /([A-Za-z_]\w*)\s*\.\s*$/.exec(text.slice(Math.max(0, wordAt.from - 40), wordAt.from));
        d = describe(word, this.ctx, m?.[1]);
      }
      if (!d) return null;
      const { title, info } = d;
      return {
        pos: wordAt.from,
        end: wordAt.to,
        above: true,
        create: () => {
          const dom = document.createElement('div');
          dom.className = 'cm-hover';
          const b = document.createElement('b');
          b.textContent = title;
          dom.append(b);
          if (info) dom.append(document.createElement('br'), info);
          return { dom };
        },
      };
    });
    const extensions: Extension[] = (this.extensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      indentFold,
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentUnit.of('  '),
      EditorState.tabSize.of(2),
      StreamLanguage.define(lua),
      indentOnInput(),
      syntaxHighlighting(highlight),
      bracketMatching(),
      closeBrackets(),
      autocompletion({ override: [source], icons: false }),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      lintGutter(),
      hover,
      keymap.of([
        { key: 'F12', run: () => (void this.goToDefinition(), true) },
        { key: 'F2', run: () => (void this.startRename(), true) },
        { key: 'Mod-Shift-o', run: () => (void this.picker(false), true), preventDefault: true },
        {
          key: 'Shift-F12',
          run: () => {
            const at = this.view.coordsAtPos(this.view.state.selection.main.head);
            void this.infoAt(this.view.state.selection.main.head).then((info) => info && at && this.referenceList(info, at.left, at.bottom + 2));
            return true;
          },
        },
      ]),
      EditorView.domEventHandlers({
        contextmenu: (e, view) => {
          e.preventDefault();
          view.dispatch({ effects: closeHoverTooltips });
          const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
          // a click outside the selection moves the cursor there, as in other editors
          if (pos != null && !view.state.selection.ranges.some((r) => r.from <= pos && pos <= r.to)) view.dispatch({ selection: { anchor: pos } });
          void this.menu(e.clientX, e.clientY, pos ?? view.state.selection.main.head);
          return true;
        },
      }),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap, indentWithTab]),
      theme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': 'Lua', spellcheck: 'false' }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) opts.onChange(u.state.doc.toString());
        if (u.selectionSet || u.docChanged) opts.onCursor?.(u.state.selection.main.head);
      }),
    ]);
    this.view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions }) });
  }

  /** Show a script: its text, and what completions and notes should know of it. Undo starts afresh. */
  open(text: string, ctx: LuaContext): void {
    this.ctx = ctx;
    // a new state, so undo does not reach back into another script
    this.view.setState(EditorState.create({ doc: text, extensions: this.extensions }));
  }

  /** What the completions know, without touching the text (the library's or the model's globals arrive later). */
  setContext(ctx: LuaContext): void {
    this.ctx = ctx;
  }

  text(): string {
    return this.view.state.doc.toString();
  }

  setDiagnostics(list: LuaDiagnostic[]): void {
    const len = this.view.state.doc.length;
    const ds = list.map((d) => ({ from: Math.min(d.from, len), to: Math.min(d.to, len), severity: d.severity, message: d.message, source: d.severity === 'error' ? 'Lua' : 'luacheck' }));
    this.view.dispatch(setDiagnostics(this.view.state, ds));
  }

  focus(): void {
    this.view.focus();
  }

  /** Select a range and bring it into view (going to a definition). */
  select(from: number, to: number): void {
    const len = this.view.state.doc.length;
    this.view.dispatch({ selection: { anchor: Math.min(from, len), head: Math.min(to, len) }, scrollIntoView: true });
    this.view.focus();
  }

  /** Replace these ranges with `text`, as one edit that undo reverts (renaming). */
  replace(ranges: Array<{ from: number; to: number }>, text: string): void {
    this.view.dispatch({ changes: ranges.map((r) => ({ from: r.from, to: r.to, insert: text })), userEvent: 'input.rename' });
    this.view.focus();
  }

  destroy(): void {
    this.closePopup();
    this.view.destroy();
  }

  // ── navigation ────────────────────────────────────────────────────────────
  private async infoAt(pos: number): Promise<NavInfo | null> {
    return this.nav ? this.nav(this.view.state.doc.toString(), pos).catch(() => null) : null;
  }

  private async goToDefinition(): Promise<void> {
    const info = await this.infoAt(this.view.state.selection.main.head);
    if (info && 'go' in info.definition) info.definition.go();
  }

  private async startRename(): Promise<void> {
    const info = await this.infoAt(this.view.state.selection.main.head);
    if (info && 'apply' in info.rename) this.renameBox(info);
  }

  private closePopup(): void {
    this.popup?.close();
  }

  /** Show `el` at a point of the page until a click elsewhere, Escape, a scroll or the window losing focus closes it. */
  private float(el: HTMLElement, x: number, y: number, onClose?: () => void): void {
    this.closePopup();
    document.body.append(el);
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    el.style.top = `${Math.max(4, y + r.height > innerHeight - 4 ? y - r.height : y)}px`;
    const away = (e: Event) => {
      if (!el.contains(e.target as Node)) close();
    };
    // the page scrolling closes it; its own list scrolling does not
    const scrolled = (e: Event) => {
      if (!el.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        this.view.focus();
      }
    };
    const close = () => {
      if (this.popup?.el !== el) return;
      this.popup = null;
      el.remove();
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('blur', close);
      onClose?.();
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', scrolled, true);
    window.addEventListener('blur', close);
    this.popup = { el, close };
  }

  private async menu(x: number, y: number, pos: number): Promise<void> {
    const info = await this.infoAt(pos);
    const sel = this.view.state.selection;
    const selected = sel.ranges.map((r) => this.view.state.sliceDoc(r.from, r.to)).join('\n');
    const el = document.createElement('div');
    el.className = 'lua-menu';
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', info ? info.name : 'Edit');
    const items: HTMLButtonElement[] = [];
    const item = (label: string, keys: string, act: (() => void) | null, note = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.innerHTML = `<span class="lua-menu-label"></span><span class="lua-menu-keys"></span>`;
      b.querySelector('.lua-menu-label')!.textContent = label;
      b.querySelector('.lua-menu-keys')!.textContent = keys;
      if (note) {
        const n = document.createElement('span');
        n.className = 'lua-menu-note';
        n.textContent = note;
        b.append(n);
      }
      if (!act) b.disabled = true;
      else
        b.addEventListener('click', () => {
          this.closePopup();
          this.view.focus();
          act();
        });
      el.append(b);
      items.push(b);
    };
    const sep = () => el.append(Object.assign(document.createElement('div'), { className: 'lua-menu-sep' }));
    if (info) {
      const d = info.definition;
      item('Go to definition', 'F12', 'go' in d ? d.go : null, 'note' in d ? d.note : '');
      item('Find all references', 'Shift+F12', info.references ? () => void this.referenceList(info, x, y) : null);
      const r = info.rename;
      item('Rename…', 'F2', 'apply' in r ? () => this.renameBox(info) : null, 'reason' in r ? r.reason : '');
      const occ = info.occurrences;
      item(occ.length > 1 ? `Select all ${occ.length} occurrences` : 'Select it', '', occ.length ? () => this.view.dispatch({ selection: EditorSelection.create(occ.map((o) => EditorSelection.range(o.from, o.to))), scrollIntoView: true }) : null);
      sep();
    }
    if (this.opts.symbols) {
      item('Go to symbol…', mod('Shift+O'), () => void this.picker(false));
      item('Go to symbol in all scripts…', '', () => void this.picker(true));
      sep();
    }
    const clip = navigator.clipboard;
    item('Cut', mod('X'), selected && clip ? () => void clip.writeText(selected).then(() => this.view.dispatch(this.view.state.replaceSelection(''), { userEvent: 'delete.cut' })) : null);
    item('Copy', mod('C'), selected && clip ? () => void clip.writeText(selected) : null);
    item('Paste', mod('V'), clip?.readText ? () => void clip.readText().then((t) => this.view.dispatch(this.view.state.replaceSelection(t), { userEvent: 'input.paste' }), () => undefined) : null);
    el.addEventListener('keydown', (e) => {
      const live = items.filter((b) => !b.disabled);
      const i = live.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        live[(i + (e.key === 'ArrowDown' ? 1 : live.length - 1)) % live.length]?.focus();
      }
    });
    this.float(el, x, y);
    items.find((b) => !b.disabled)?.focus();
  }

  /** The symbol picker: type to narrow, ↑ ↓ to choose, Enter to go; Ctrl+Shift+O again, or the box, switches to every script. */
  private async picker(all: boolean): Promise<void> {
    const get = this.opts.symbols;
    if (!get) return;
    const el = document.createElement('div');
    el.className = 'lua-pick';
    el.setAttribute('role', 'dialog');
    el.innerHTML = `<div class="lua-pick-row"><input class="field" spellcheck="false" role="combobox" aria-expanded="true" aria-autocomplete="list" /><label class="lua-pick-all"><input type="checkbox" /> all scripts</label></div><div class="lua-pick-list" role="listbox"></div>`;
    const input = el.querySelector<HTMLInputElement>('.lua-pick-row .field')!;
    const box = el.querySelector<HTMLInputElement>('.lua-pick-all input')!;
    const list = el.querySelector<HTMLElement>('.lua-pick-list')!;
    let items: PickItem[] = [];
    let shown: PickItem[] = [];
    let at = 0;
    const draw = () => {
      const q = input.value;
      const scored = items
        .map((it, i) => ({ it, i, m: fuzzyMatch(q, it.name) }))
        .filter((x) => x.m.score >= 0)
        .sort((a, b) => (q.trim() ? b.m.score - a.m.score : 0) || a.i - b.i)
        .slice(0, 200);
      shown = scored.map((x) => x.it);
      at = Math.min(at, Math.max(0, shown.length - 1));
      list.replaceChildren(
        ...scored.map(({ it, m }, k) => {
          const b = document.createElement('div');
          b.className = 'lua-pick-item' + (k === at ? ' on' : '');
          b.setAttribute('role', 'option');
          b.setAttribute('aria-selected', String(k === at));
          const [glyph, kindName] = SYMBOL_MARK[it.kind] ?? ['·', it.kind];
          const g = Object.assign(document.createElement('span'), { className: `lua-pick-kind k-${it.kind.replace(' ', '-')}`, textContent: glyph, title: kindName });
          const name = document.createElement('span');
          name.className = 'lua-pick-name';
          let last = 0;
          for (const h of m.hits) {
            name.append(it.name.slice(last, h), Object.assign(document.createElement('b'), { textContent: it.name[h] }));
            last = h + 1;
          }
          name.append(it.name.slice(last));
          const det = Object.assign(document.createElement('span'), { className: 'lua-pick-detail', textContent: it.detail });
          const where = Object.assign(document.createElement('span'), { className: 'lua-pick-where', textContent: it.where });
          b.append(g, name, det, where);
          b.addEventListener('mousedown', (e) => e.preventDefault());
          b.addEventListener('click', () => pick(k));
          return b;
        }),
      );
      if (!shown.length) list.append(Object.assign(document.createElement('div'), { className: 'lua-pick-none', textContent: items.length ? 'Nothing matches.' : 'No symbols.' }));
      list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
    };
    const load = async (every: boolean) => {
      all = every;
      box.checked = every;
      input.placeholder = every ? 'Go to a symbol in any script' : 'Go to a symbol in this script';
      input.setAttribute('aria-label', input.placeholder);
      items = await get(every).catch(() => []);
      at = 0;
      draw();
    };
    const pick = (k: number) => {
      const it = shown[k];
      if (!it) return;
      this.closePopup();
      it.go();
    };
    input.addEventListener('input', () => {
      at = 0;
      draw();
    });
    box.addEventListener('change', () => {
      void load(box.checked);
      input.focus();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (shown.length) at = (at + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length;
        draw();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        pick(at);
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void load(!all);
      }
    });
    const r = this.view.dom.getBoundingClientRect();
    this.float(el, r.left + Math.max(8, (r.width - 520) / 2), r.top + 8);
    input.focus();
    await load(all);
  }

  /** Every reference to the name, by script, line and text; a click goes there. */
  private async referenceList(info: NavInfo, x: number, y: number): Promise<void> {
    if (!info.references) return;
    const { refs, skipped } = await info.references().catch(() => ({ refs: [] as LuaReference[], skipped: [] as string[] }));
    const el = document.createElement('div');
    el.className = 'lua-refs';
    el.setAttribute('role', 'dialog');
    const scripts = new Set(refs.map((r) => r.path)).size;
    const head = document.createElement('div');
    head.className = 'lua-refs-head';
    head.textContent = `${refs.length} reference${refs.length === 1 ? '' : 's'} to ${info.name}${scripts > 1 ? ` in ${scripts} scripts` : ''}`;
    el.setAttribute('aria-label', head.textContent);
    el.append(head);
    const list = document.createElement('div');
    list.className = 'lua-refs-list';
    const buttons: HTMLButtonElement[] = [];
    let group = '';
    for (const r of refs) {
      if (r.path !== group) {
        group = r.path;
        const h = document.createElement('div');
        h.className = 'lua-refs-script';
        h.textContent = r.label;
        h.title = r.path;
        list.append(h);
      }
      const b = document.createElement('button');
      b.type = 'button';
      const n = document.createElement('span');
      n.className = 'lua-refs-line';
      n.textContent = String(r.line);
      // the line around the name, at most 90 characters
      const lead = r.text.slice(0, r.col).trimStart();
      const before = lead.length > 40 ? '…' + lead.slice(-40) : lead;
      const after = r.text.slice(r.col + r.len);
      const code = document.createElement('span');
      code.className = 'lua-refs-code';
      const mark = document.createElement('mark');
      mark.textContent = r.text.slice(r.col, r.col + r.len);
      code.append(before, mark, after.length > 50 ? after.slice(0, 50) + '…' : after);
      b.append(n, code);
      b.addEventListener('click', () => {
        this.closePopup();
        r.go();
      });
      list.append(b);
      buttons.push(b);
    }
    el.append(list);
    if (skipped.length) {
      const p = document.createElement('div');
      p.className = 'lua-refs-skipped';
      p.textContent = `Not read, as they do not compile: ${skipped.join(', ')}.`;
      el.append(p);
    }
    el.addEventListener('keydown', (e) => {
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        buttons[(i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    });
    this.float(el, x, y);
    buttons[0]?.focus();
  }

  /** A box over the name for its new name: Enter renames, Escape leaves it. */
  private renameBox(info: NavInfo): void {
    const r = info.rename;
    if (!('apply' in r)) return;
    const at = this.view.coordsAtPos(info.from);
    if (!at) return;
    const el = document.createElement('div');
    el.className = 'lua-rename';
    el.innerHTML = `<input class="field" spellcheck="false" aria-label="New name" /><div class="lua-rename-hint" role="status"></div>`;
    const input = el.querySelector('input')!;
    const hint = el.querySelector<HTMLElement>('.lua-rename-hint')!;
    input.value = info.name;
    const show = () => {
      const p = input.value === info.name ? null : r.problem(input.value.trim());
      hint.textContent = p ?? r.scope;
      hint.classList.toggle('bad', !!p);
      return p;
    };
    show();
    input.addEventListener('input', show);
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const name = input.value.trim();
      if (name === info.name) return this.closePopup();
      if (show()) return;
      this.closePopup();
      void r.apply(name);
    });
    this.float(el, at.left - 4, at.bottom + 2);
    input.focus();
    input.select();
  }
}
