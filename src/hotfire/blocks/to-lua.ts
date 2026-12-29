/**
 * Blocks → Lua: writes the script a workspace's blocks stand for (Blockly's JSON save format, no
 * Blockly needed). Parentheses are added only where Lua's precedence needs them, so a script
 * parsed into blocks and written back means exactly what it did (suite 19 checks every script of
 * both examples). An empty socket is written as `nil`; a `return` with blocks after it is written
 * as `do return … end`, the one place Lua allows it.
 */
import { BINARY, KEYWORDS, UNARY_PRIORITY } from './lua-parse';
import type { BlockJson, WorkspaceJson } from './to-blocks';

const ATOM = 100;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A Lua string literal for any JS string. */
export function quote(v: string): string {
  const q = v.includes("'") && !v.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of v) {
    const c = ch.codePointAt(0)!;
    if (ch === q || ch === '\\') out += '\\' + ch;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 32 || c === 127) out += `\\${String(c).padStart(3, '0')}`;
    else out += ch;
  }
  return out + q;
}

function comment(text: string): string {
  const longOpener = /^\[=*\[/.test(text);
  if (!text.includes('\n') && !longOpener) return `--${text}`;
  let eq = '';
  while (text.includes(`]${eq}]`)) eq += '=';
  return `--[${eq}[\n${text}]${eq}]`;
}

type Code = [string, number, boolean]; // code, binding priority, usable as a prefix (call, index)

export class LuaWriter {
  constructor(private readonly tab = '  ') {}

  workspace(ws: WorkspaceJson): string {
    return ws.blocks.blocks
      .filter((b) => !isExpr(b.type))
      .map((b) => this.chain(b, ''))
      .filter(Boolean)
      .join('\n');
  }

  /** Statements from `b` along its `next` links. */
  chain(b: BlockJson | undefined, ind: string): string {
    const lines: string[] = [];
    for (let x = b; x; x = x.next?.block) lines.push(this.stat(x, ind, !!x.next));
    return lines.join('\n');
  }

  private body(b: BlockJson, key: string, ind: string): string {
    const c = this.chain(b.inputs?.[key]?.block, ind + this.tab);
    return c ? `${c}\n` : '';
  }

  private f(b: BlockJson, key: string): string {
    return String(b.fields?.[key] ?? '');
  }

  private n(b: BlockJson, key = 'n'): number {
    return Number(b.extraState?.[key] ?? 0);
  }

  /** Inputs `${prefix}0`, `${prefix}1`, … as a comma list. */
  private list(b: BlockJson, prefix: string, n: number, ind: string): string {
    return Array.from({ length: n }, (_, i) => this.e(b, `${prefix}${i}`, ind)).join(', ');
  }

  private stat(b: BlockJson, ind: string, more: boolean): string {
    const t = b.type;
    let line: string;
    switch (t) {
      case 'lua_local': {
        const v = this.n(b);
        line = `local ${this.f(b, 'NAMES')}${v ? ` = ${this.list(b, 'V', v, ind)}` : ''}`;
        break;
      }
      case 'lua_assign':
        line = `${this.list(b, 'T', Math.max(1, this.n(b, 't')), ind)} = ${this.list(b, 'V', Math.max(1, this.n(b)), ind)}`;
        break;
      case 'lua_if': {
        const k = this.n(b, 'elseifs');
        line = '';
        for (let i = 0; i <= k; i++) line += `${i ? `${ind}elseif` : 'if'} ${this.e(b, `IF${i}`, ind)} then\n${this.body(b, `DO${i}`, ind)}`;
        if (b.extraState?.else) line += `${ind}else\n${this.body(b, 'ELSE', ind)}`;
        line += `${ind}end`;
        break;
      }
      case 'lua_while':
        line = `while ${this.e(b, 'COND', ind)} do\n${this.body(b, 'DO', ind)}${ind}end`;
        break;
      case 'lua_repeat':
        line = `repeat\n${this.body(b, 'DO', ind)}${ind}until ${this.e(b, 'COND', ind)}`;
        break;
      case 'lua_fornum':
        line = `for ${this.f(b, 'VAR')} = ${this.e(b, 'FROM', ind)}, ${this.e(b, 'TO', ind)}${b.inputs?.BY ? `, ${this.e(b, 'BY', ind)}` : ''} do\n${this.body(b, 'DO', ind)}${ind}end`;
        break;
      case 'lua_forin':
        line = `for ${this.f(b, 'NAMES')} in ${this.list(b, 'E', Math.max(1, this.n(b)), ind)} do\n${this.body(b, 'DO', ind)}${ind}end`;
        break;
      case 'lua_function':
        line = `${b.fields?.LOCAL === true || b.fields?.LOCAL === 'TRUE' ? 'local ' : ''}function ${this.f(b, 'NAME')}(${this.f(b, 'PARAMS')})\n${this.body(b, 'DO', ind)}${ind}end`;
        break;
      case 'lua_return': {
        const v = this.n(b);
        line = `return${v ? ` ${this.list(b, 'V', v, ind)}` : ''}`;
        if (more) line = `do ${line} end`;
        break;
      }
      case 'lua_break':
        line = 'break';
        break;
      case 'lua_goto':
        line = `goto ${this.f(b, 'LABEL')}`;
        break;
      case 'lua_label':
        line = `::${this.f(b, 'LABEL')}::`;
        break;
      case 'lua_do':
        line = `do\n${this.body(b, 'DO', ind)}${ind}end`;
        break;
      case 'lua_comment':
        line = comment(this.f(b, 'TEXT'));
        break;
      case 'lua_raw':
        line = this.f(b, 'CODE');
        break;
      default:
        if (t.endsWith('_s')) {
          line = this.expr({ ...b, type: t.slice(0, -2) }, ind)[0];
          if (line.startsWith('(')) line = `;${line}`; // or Lua would read it as a call of the line before
        } else line = `-- (an unknown block: ${t})`;
    }
    // a block comment: one line goes at the end of the statement's last line, more go before it
    const note = b.icons?.comment?.text;
    if (note !== undefined && note !== '') {
      if (note.includes('\n')) return note.split('\n').map((x) => `${ind}--${x}`).join('\n') + '\n' + ind + line;
      return `${ind}${line} --${note}`;
    }
    return ind + line;
  }

  /** The expression in input `key`, or nil for an empty socket. */
  private e(b: BlockJson, key: string, ind: string): string {
    const x = b.inputs?.[key]?.block;
    return x ? this.expr(x, ind)[0] : 'nil';
  }

  private sub(b: BlockJson, key: string, ind: string): Code {
    const x = b.inputs?.[key]?.block;
    return x ? this.expr(x, ind) : ['nil', ATOM, false];
  }

  /** As the object of a call or an index. */
  private prefix(b: BlockJson, key: string, ind: string): string {
    const [c, , ok] = this.sub(b, key, ind);
    return ok ? c : `(${c})`;
  }

  private args(b: BlockJson, ind: string): string {
    return `(${this.list(b, 'A', this.n(b), ind)})`;
  }

  expr(b: BlockJson, ind: string): Code {
    switch (b.type) {
      case 'lua_const':
        return [this.f(b, 'V') || 'nil', ATOM, false];
      case 'lua_num':
        return [this.f(b, 'NUM') || '0', ATOM, false];
      case 'lua_str':
        return [quote(this.f(b, 'TEXT')), ATOM, false];
      case 'hf_channel':
        return [quote(this.f(b, 'CH')), ATOM, false];
      case 'lua_name':
        return [this.f(b, 'NAME') || 'nil', ATOM, true];
      case 'lua_field':
        return [`${this.prefix(b, 'OBJ', ind)}.${this.f(b, 'NAME')}`, ATOM, true];
      case 'lua_index':
        return [`${this.prefix(b, 'OBJ', ind)}[${this.e(b, 'KEY', ind)}]`, ATOM, true];
      case 'lua_call':
        return [`${this.f(b, 'NAME')}${this.args(b, ind)}`, ATOM, true];
      case 'lua_callx':
        return [`${this.prefix(b, 'FN', ind)}${this.args(b, ind)}`, ATOM, true];
      case 'lua_method':
        return [`${this.prefix(b, 'OBJ', ind)}:${this.f(b, 'NAME')}${this.args(b, ind)}`, ATOM, true];
      case 'hf_stat':
        return [`${this.f(b, 'FN')}(${this.e(b, 'CH', ind)})`, ATOM, true];
      case 'hf_verdict':
        return [`${this.f(b, 'V')}(${this.e(b, 'WHY', ind)})`, ATOM, true];
      case 'lua_paren':
        return [`(${this.e(b, 'E', ind)})`, ATOM, true];
      case 'lua_func':
        return [`function(${this.f(b, 'PARAMS')})\n${this.body(b, 'DO', ind)}${ind}end`, ATOM, false];
      case 'lua_table':
        return [this.table(b, ind), ATOM, false];
      case 'lua_join': {
        const items = Array.from({ length: this.n(b) }, (_, i) => {
          const [c, p] = this.sub(b, `A${i}`, ind);
          return p <= BINARY['..'][0] ? `(${c})` : c;
        });
        return [items.join(' .. ') || "''", items.length > 1 ? BINARY['..'][0] : ATOM, false];
      }
      case 'lua_arith':
      case 'lua_compare':
      case 'lua_logic':
      case 'lua_bitop': {
        const op = this.f(b, 'OP');
        const [l, r] = BINARY[op] ?? [0, 0];
        const right = l > r; // `..` and `^`
        let [a, pa] = this.sub(b, 'A', ind);
        let [c, pc] = this.sub(b, 'B', ind);
        if (pa < l || (pa === l && right)) a = `(${a})`;
        if (pc < l || (pc === l && !right)) c = `(${c})`;
        return [`${a} ${op} ${c}`, l, false];
      }
      case 'lua_unop': {
        const op = this.f(b, 'OP');
        let [a, pa] = this.sub(b, 'A', ind);
        if (pa < UNARY_PRIORITY) a = `(${a})`;
        const sep = op === 'not' || (op === '-' && a.startsWith('-')) || (op === '~' && a.startsWith('=')) ? ' ' : '';
        return [`${op}${sep}${a}`, UNARY_PRIORITY, false];
      }
      case 'lua_rawexpr':
        return [this.f(b, 'CODE') || 'nil', 0, false];
      default:
        return ['nil', ATOM, false];
    }
  }

  private table(b: BlockJson, ind: string): string {
    const keys = (b.extraState?.items as string[] | undefined) ?? [];
    const inner = ind + this.tab;
    const items = keys.map((k, i) => {
      const v = this.e(b, `V${i}`, inner);
      if (k === '') return v;
      if (k === '[]') return `[${this.e(b, `K${i}`, inner)}] = ${v}`;
      return IDENT.test(k) && !KEYWORDS.has(k) ? `${k} = ${v}` : `[${quote(k)}] = ${v}`;
    });
    if (!items.length) return '{}';
    const flat = `{ ${items.join(', ')} }`;
    if (flat.length + ind.length <= 100 && !flat.includes('\n')) return flat;
    return `{\n${items.map((x) => `${inner}${x},`).join('\n')}\n${ind}}`;
  }
}

const EXPR_TYPES = new Set([
  'lua_const', 'lua_num', 'lua_str', 'lua_name', 'lua_field', 'lua_index', 'lua_call', 'lua_callx', 'lua_method', 'lua_paren',
  'lua_func', 'lua_table', 'lua_join', 'lua_arith', 'lua_compare', 'lua_logic', 'lua_bitop', 'lua_unop', 'lua_rawexpr',
  'hf_stat', 'hf_verdict', 'hf_channel',
]);

export function isExpr(type: string): boolean {
  return EXPR_TYPES.has(type);
}

/** The Lua a workspace stands for. */
export function workspaceToLua(ws: WorkspaceJson): string {
  return new LuaWriter().workspace(ws);
}
