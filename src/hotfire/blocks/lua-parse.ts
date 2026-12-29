/**
 * A Lua 5.4 parser for the block editor: script text → syntax tree.
 *
 * The spec stores Lua, and the block editor is a view of it: a script is parsed into this tree,
 * shown as blocks, and written back as Lua (to-lua.ts). The parser takes the whole Lua 5.4
 * grammar, so any script that compiles can be shown as blocks. Comments between statements are
 * kept as statements of their own; one inside an expression moves to before the next statement.
 * A string with a byte escape above 127 (`\200`, `\xff`) is refused, because a JS string cannot
 * hold the lone byte: the editor then offers only the Lua view.
 */

export type Expr =
  | { k: 'nil' | 'true' | 'false' | 'vararg' }
  | { k: 'num'; raw: string }
  | { k: 'str'; v: string }
  | { k: 'name'; n: string }
  /** `o.key` (dot) or `o[key]` */
  | { k: 'index'; o: Expr; key: Expr; dot: boolean }
  | { k: 'call'; f: Expr; args: Expr[] }
  | { k: 'method'; o: Expr; name: string; args: Expr[] }
  | { k: 'func'; params: string[]; vararg: boolean; body: Stat[] }
  | { k: 'table'; items: TableItem[] }
  | { k: 'bin'; op: string; a: Expr; b: Expr }
  | { k: 'un'; op: string; a: Expr }
  /** Parentheses that matter: around a call or `...`, they keep only the first value. */
  | { k: 'paren'; e: Expr };

export type TableItem = { kind: 'pos'; v: Expr } | { kind: 'named'; name: string; v: Expr } | { kind: 'expr'; key: Expr; v: Expr };

export type Stat =
  | { k: 'local'; names: string[]; attribs: string[]; exprs: Expr[] }
  | { k: 'assign'; targets: Expr[]; exprs: Expr[] }
  | { k: 'callstat'; call: Expr }
  | { k: 'if'; clauses: Array<{ cond: Expr; body: Stat[] }>; else?: Stat[] }
  | { k: 'while'; cond: Expr; body: Stat[] }
  | { k: 'repeat'; body: Stat[]; cond: Expr }
  | { k: 'fornum'; v: string; from: Expr; to: Expr; by?: Expr; body: Stat[] }
  | { k: 'forin'; names: string[]; exprs: Expr[]; body: Stat[] }
  /** `function a.b:c(...) end`; `name` is the whole function name as written */
  | { k: 'function'; name: string; local: boolean; func: Extract<Expr, { k: 'func' }> }
  | { k: 'return'; exprs: Expr[] }
  | { k: 'break' }
  | { k: 'goto'; label: string }
  | { k: 'label'; label: string }
  | { k: 'do'; body: Stat[] }
  /** `trailing`: written at the end of the line of the statement before it */
  | { k: 'comment'; text: string; trailing?: boolean };

export class LuaSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`${line}: ${message}`);
  }
}

// ── lexer ─────────────────────────────────────────────────────────────────
type Tok = { t: 'name' | 'kw' | 'num' | 'str' | 'op' | 'eof'; v: string; line: number; pos: number };

export const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);
const OPS = ['...', '..', '==', '~=', '<=', '>=', '<<', '>>', '//', '::', '+', '-', '*', '/', '%', '^', '#', '&', '~', '|', '<', '>', '=', '(', ')', '{', '}', '[', ']', ';', ':', ',', '.'];

interface Comment {
  text: string;
  pos: number;
  trailing: boolean;
}

function lex(src: string): { toks: Tok[]; comments: Comment[] } {
  const toks: Tok[] = [];
  const comments: Comment[] = [];
  let i = 0;
  let line = 1;
  const err = (m: string): never => {
    throw new LuaSyntaxError(m, line);
  };
  /** `[[`, `[==[` … at i: the level, or -1 */
  const longOpen = (at: number): number => {
    if (src[at] !== '[') return -1;
    let j = at + 1;
    while (src[j] === '=') j++;
    return src[j] === '[' ? j - at - 1 : -1;
  };
  const longBody = (level: number): string => {
    i += level + 2;
    if (src[i] === '\r') i += src[i + 1] === '\n' ? 2 : 1;
    else if (src[i] === '\n') i += src[i + 1] === '\r' ? 2 : 1;
    const close = `]${'='.repeat(level)}]`;
    const end = src.indexOf(close, i);
    if (end < 0) err('unfinished long string or comment');
    const body = src.slice(i, end);
    for (const c of body) if (c === '\n') line++;
    i = end + close.length;
    return body.replace(/\r\n?/g, '\n');
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      i++;
      continue;
    }
    const start = i;
    if (c === '-' && src[i + 1] === '-') {
      i += 2;
      const trailing = toks.length > 0 && toks[toks.length - 1].line === line;
      const lv = longOpen(i);
      if (lv >= 0) comments.push({ text: longBody(lv), pos: start, trailing });
      else {
        let e = src.indexOf('\n', i);
        if (e < 0) e = src.length;
        comments.push({ text: src.slice(i, e).replace(/\r$/, ''), pos: start, trailing });
        i = e;
      }
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      const w = src.slice(i, j);
      toks.push({ t: KEYWORDS.has(w) ? 'kw' : 'name', v: w, line, pos: start });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^0[xX](?:[0-9a-fA-F]*\.?[0-9a-fA-F]*)(?:[pP][+-]?[0-9]+)?|^(?:[0-9]*\.?[0-9]*)(?:[eE][+-]?[0-9]+)?/.exec(src.slice(i))!;
      if (/[A-Za-z0-9_.]/.test(src[i + m[0].length] ?? '')) err(`malformed number near '${src.slice(i, i + m[0].length + 1)}'`);
      toks.push({ t: 'num', v: m[0], line, pos: start });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      let v = '';
      for (;;) {
        if (i >= src.length || src[i] === '\n') err('unfinished string');
        const d = src[i];
        if (d === c) {
          i++;
          break;
        }
        if (d !== '\\') {
          v += d;
          i++;
          continue;
        }
        const e = src[i + 1];
        i += 2;
        const simple: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"', "'": "'" };
        if (e in simple) v += simple[e];
        else if (e === '\n' || e === '\r') {
          v += '\n';
          line++;
          if ((src[i] === '\n' || src[i] === '\r') && src[i] !== e) i++;
        } else if (e === 'z') {
          while (/\s/.test(src[i] ?? '')) {
            if (src[i] === '\n') line++;
            i++;
          }
        } else if (e === 'x') {
          const h = /^[0-9a-fA-F]{2}/.exec(src.slice(i));
          if (!h) err('hexadecimal digit expected');
          const b = parseInt(h![0], 16);
          if (b > 127) err('a byte escape above 127 cannot be shown as blocks');
          v += String.fromCharCode(b);
          i += 2;
        } else if (e === 'u') {
          const h = /^\{([0-9a-fA-F]+)\}/.exec(src.slice(i));
          if (!h) err('missing { in \\u{xxxx}');
          v += String.fromCodePoint(parseInt(h![1], 16));
          i += h![0].length;
        } else if (/[0-9]/.test(e ?? '')) {
          const dd = /^[0-9]{1,3}/.exec(src.slice(i - 1))![0];
          const b = Number(dd);
          if (b > 255) err('decimal escape too large');
          if (b > 127) err('a byte escape above 127 cannot be shown as blocks');
          v += String.fromCharCode(b);
          i += dd.length - 1;
        } else err('invalid escape sequence');
      }
      toks.push({ t: 'str', v, line, pos: start });
      continue;
    }
    const lv = longOpen(i);
    if (lv >= 0) {
      const l0 = line;
      toks.push({ t: 'str', v: longBody(lv), line: l0, pos: start });
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) err(`unexpected symbol near '${c}'`);
    toks.push({ t: 'op', v: op!, line, pos: start });
    i += op!.length;
  }
  toks.push({ t: 'eof', v: '<eof>', line, pos: src.length });
  return { toks, comments };
}

// ── parser ────────────────────────────────────────────────────────────────
/** Binary operator precedence, as [left, right] binding power (Lua 5.4 manual §3.4.8). */
export const BINARY: Record<string, [number, number]> = {
  or: [1, 1],
  and: [2, 2],
  '<': [3, 3], '>': [3, 3], '<=': [3, 3], '>=': [3, 3], '~=': [3, 3], '==': [3, 3],
  '|': [4, 4],
  '~': [5, 5],
  '&': [6, 6],
  '<<': [7, 7], '>>': [7, 7],
  '..': [9, 8], // right associative
  '+': [10, 10], '-': [10, 10],
  '*': [11, 11], '/': [11, 11], '//': [11, 11], '%': [11, 11],
  '^': [14, 13], // right associative
};
export const UNARY_PRIORITY = 12;

export function parseLua(src: string): Stat[] {
  const { toks, comments } = lex(src);
  let p = 0;
  let nextComment = 0;
  const peek = (o = 0) => toks[p + o];
  const err = (m: string, t = peek()): never => {
    throw new LuaSyntaxError(`${m} near '${t.v}'`, t.line);
  };
  const isOp = (v: string, t = peek()) => (t.t === 'op' || t.t === 'kw') && t.v === v;
  const accept = (v: string) => (isOp(v) ? (p++, true) : false);
  const expect = (v: string, what = `'${v}' expected`) => {
    if (!accept(v)) err(what);
  };
  const name = (): string => {
    const t = peek();
    if (t.t !== 'name') err('<name> expected');
    p++;
    return t.v;
  };
  /** Comments that come before the next token, as statements. */
  const takeComments = (out: Stat[]) => {
    const at = peek().pos;
    while (nextComment < comments.length && comments[nextComment].pos < at) {
      const c = comments[nextComment++];
      // a comment at the end of a statement's line stays with it
      const last = out[out.length - 1];
      out.push(c.trailing && last && last.k !== 'comment' && !c.text.includes('\n') ? { k: 'comment', text: c.text, trailing: true } : { k: 'comment', text: c.text });
    }
  };
  const blockEnds = () => {
    const t = peek();
    return t.t === 'eof' || (t.t === 'kw' && (t.v === 'end' || t.v === 'else' || t.v === 'elseif' || t.v === 'until'));
  };

  function block(): Stat[] {
    const out: Stat[] = [];
    for (;;) {
      takeComments(out);
      if (blockEnds()) break;
      if (isOp('return')) {
        p++;
        const exprs = blockEnds() || isOp(';') ? [] : exprList();
        accept(';');
        out.push({ k: 'return', exprs });
        takeComments(out);
        if (!blockEnds()) err("'end' expected");
        break;
      }
      const s = statement();
      if (s) out.push(s);
    }
    return out;
  }

  function funcBody(): Extract<Expr, { k: 'func' }> {
    expect('(');
    const params: string[] = [];
    let vararg = false;
    if (!isOp(')')) {
      do {
        if (accept('...')) {
          vararg = true;
          break;
        }
        params.push(name());
      } while (accept(','));
    }
    expect(')');
    const body = block();
    expect('end', "'end' expected");
    return { k: 'func', params, vararg, body };
  }

  function statement(): Stat | null {
    const t = peek();
    if (accept(';')) return null;
    if (t.t === 'kw') {
      switch (t.v) {
        case 'if': {
          p++;
          const clauses: Array<{ cond: Expr; body: Stat[] }> = [];
          const cond = expr();
          expect('then');
          clauses.push({ cond, body: block() });
          let els: Stat[] | undefined;
          for (;;) {
            if (accept('elseif')) {
              const c = expr();
              expect('then');
              clauses.push({ cond: c, body: block() });
            } else if (accept('else')) {
              els = block();
              expect('end', "'end' expected");
              break;
            } else {
              expect('end', "'end' expected");
              break;
            }
          }
          return els ? { k: 'if', clauses, else: els } : { k: 'if', clauses };
        }
        case 'while': {
          p++;
          const cond = expr();
          expect('do');
          const body = block();
          expect('end', "'end' expected");
          return { k: 'while', cond, body };
        }
        case 'do': {
          p++;
          const body = block();
          expect('end', "'end' expected");
          return { k: 'do', body };
        }
        case 'repeat': {
          p++;
          const body = block();
          expect('until', "'until' expected");
          return { k: 'repeat', body, cond: expr() };
        }
        case 'for': {
          p++;
          const n1 = name();
          if (accept('=')) {
            const from = expr();
            expect(',');
            const to = expr();
            const by = accept(',') ? expr() : undefined;
            expect('do');
            const body = block();
            expect('end', "'end' expected");
            return by ? { k: 'fornum', v: n1, from, to, by, body } : { k: 'fornum', v: n1, from, to, body };
          }
          const names = [n1];
          while (accept(',')) names.push(name());
          expect('in', "'=' or 'in' expected");
          const exprs = exprList();
          expect('do');
          const body = block();
          expect('end', "'end' expected");
          return { k: 'forin', names, exprs, body };
        }
        case 'function': {
          p++;
          let fname = name();
          while (isOp('.')) {
            p++;
            fname += '.' + name();
          }
          if (accept(':')) fname += ':' + name();
          return { k: 'function', name: fname, local: false, func: funcBody() };
        }
        case 'local': {
          p++;
          if (accept('function')) return { k: 'function', name: name(), local: true, func: funcBody() };
          const names: string[] = [];
          const attribs: string[] = [];
          do {
            names.push(name());
            if (accept('<')) {
              attribs.push(name());
              expect('>');
            } else attribs.push('');
          } while (accept(','));
          const exprs = accept('=') ? exprList() : [];
          return { k: 'local', names, attribs, exprs };
        }
        case 'break':
          p++;
          return { k: 'break' };
        case 'goto':
          p++;
          return { k: 'goto', label: name() };
      }
    }
    if (accept('::')) {
      const label = name();
      expect('::');
      return { k: 'label', label };
    }
    // an expression statement: a call, or the start of an assignment
    const first = suffixed();
    if (isOp('=') || isOp(',')) {
      const targets = [first];
      while (accept(',')) targets.push(suffixed());
      for (const x of targets) if (x.k !== 'name' && x.k !== 'index') err('syntax error');
      expect('=');
      return { k: 'assign', targets, exprs: exprList() };
    }
    if (first.k !== 'call' && first.k !== 'method') err('syntax error');
    return { k: 'callstat', call: first };
  }

  function exprList(): Expr[] {
    const out = [expr()];
    while (accept(',')) out.push(expr());
    return out;
  }

  function primary(): Expr {
    const t = peek();
    if (t.t === 'name') {
      p++;
      return { k: 'name', n: t.v };
    }
    if (accept('(')) {
      const e = expr();
      expect(')');
      // only parentheses that change the meaning are kept
      return e.k === 'call' || e.k === 'method' || e.k === 'vararg' ? { k: 'paren', e } : e;
    }
    return err('unexpected symbol');
  }

  function args(): Expr[] {
    const t = peek();
    if (t.t === 'str') {
      p++;
      return [{ k: 'str', v: t.v }];
    }
    if (isOp('{')) return [table()];
    expect('(', 'function arguments expected');
    if (accept(')')) return [];
    const a = exprList();
    expect(')');
    return a;
  }

  function suffixed(): Expr {
    let e = primary();
    for (;;) {
      const t = peek();
      if (isOp('.')) {
        p++;
        e = { k: 'index', o: e, key: { k: 'str', v: name() }, dot: true };
      } else if (isOp('[')) {
        p++;
        const key = expr();
        expect(']');
        e = { k: 'index', o: e, key, dot: false };
      } else if (isOp(':')) {
        p++;
        const n = name();
        e = { k: 'method', o: e, name: n, args: args() };
      } else if (isOp('(') || t.t === 'str' || isOp('{')) {
        // a call's '(' on the line after its function still calls it in Lua 5.4
        e = { k: 'call', f: e, args: args() };
      } else return e;
    }
  }

  function table(): Expr {
    expect('{');
    const items: TableItem[] = [];
    while (!isOp('}')) {
      if (isOp('[')) {
        p++;
        const key = expr();
        expect(']');
        expect('=');
        items.push({ kind: 'expr', key, v: expr() });
      } else if (peek().t === 'name' && isOp('=', peek(1))) {
        const n = name();
        p++;
        items.push({ kind: 'named', name: n, v: expr() });
      } else items.push({ kind: 'pos', v: expr() });
      if (!accept(',') && !accept(';')) break;
    }
    expect('}', "'}' expected");
    return { k: 'table', items };
  }

  function simple(): Expr {
    const t = peek();
    if (t.t === 'num') {
      p++;
      return { k: 'num', raw: t.v };
    }
    if (t.t === 'str') {
      p++;
      return { k: 'str', v: t.v };
    }
    if (t.t === 'kw' || t.t === 'op') {
      switch (t.v) {
        case 'nil':
        case 'true':
        case 'false':
          p++;
          return { k: t.v };
        case '...':
          p++;
          return { k: 'vararg' };
        case '{':
          return table();
        case 'function':
          p++;
          return funcBody();
      }
    }
    return suffixed();
  }

  function expr(limit = 0): Expr {
    let e: Expr;
    const t = peek();
    if ((t.t === 'kw' && t.v === 'not') || (t.t === 'op' && (t.v === '-' || t.v === '#' || t.v === '~'))) {
      p++;
      e = { k: 'un', op: t.v, a: expr(UNARY_PRIORITY) };
    } else e = simple();
    for (;;) {
      const o = peek();
      const pr = (o.t === 'op' || o.t === 'kw') && Object.hasOwn(BINARY, o.v) ? BINARY[o.v] : undefined;
      if (!pr || pr[0] <= limit) return e;
      p++;
      e = { k: 'bin', op: o.v, a: e, b: expr(pr[1]) };
    }
  }

  const out = block();
  if (peek().t !== 'eof') err("'<eof>' expected");
  takeComments(out);
  return out;
}
