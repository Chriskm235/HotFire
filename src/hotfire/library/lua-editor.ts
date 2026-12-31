/**
 * The script editor: CodeMirror 6 (MIT) with Lua highlighting, line numbers, bracket matching,
 * auto-indent, folding, search (Ctrl-F), undo, completions of the API, the spec's channels,
 * constants and knobs (Ctrl-Space, or as you type), a note on any API name under the pointer,
 * and errors and warnings marked where they are. The scripts panel loads it the first time a
 * script is opened, so the rest of the page does not wait for it.
 */
import { EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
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
import { codeMask, complete, describe, describeChannel, type LuaContext, type LuaDiagnostic } from './lua-api';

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

export class LuaEditor {
  private readonly view: EditorView;
  private ctx: LuaContext | null = null;
  private readonly extensions: Extension[];

  constructor(parent: HTMLElement, onChange: (text: string) => void) {
    const source = (c: CompletionContext) => {
      if (!this.ctx) return null;
      const line = c.state.doc.lineAt(c.pos);
      const words = [...new Set(c.state.doc.toString().match(/\b[A-Za-z_]\w*\b/g) ?? [])];
      const r = complete(line.text.slice(0, c.pos - line.from), line.from, this.ctx, words, c.explicit);
      if (!r) return null;
      return { from: r.from, options: r.options, validFor: /^[\w.\-]*$/ };
    };
    const hover = hoverTooltip((view, pos) => {
      if (!this.ctx) return null;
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
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap, indentWithTab]),
      theme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': 'Lua', spellcheck: 'false' }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) onChange(u.state.doc.toString());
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

  destroy(): void {
    this.view.destroy();
  }
}
