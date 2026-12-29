/**
 * Syntax tree → blocks, in Blockly's JSON save format (no Blockly needed, so it is tested in Node).
 *
 * Every Lua construct has a block, so nothing is lost. A few patterns get friendlier blocks:
 * a dotted name (`math.abs`, `p.channel`) is one name, a call of a dotted name one call block,
 * a chain of `..` one join block, a window statistic (`m('PC')`) and a verdict (`likely(why)`)
 * their own blocks, and a channel id given to a function that takes one a channel picker.
 * Every block type and its fields and inputs are listed in BLOCK_TYPES, which block-defs.ts
 * draws and to-lua.ts writes back.
 */
import type { Expr, Stat, TableItem } from './lua-parse';

export interface BlockJson {
  type: string;
  id?: string;
  x?: number;
  y?: number;
  fields?: Record<string, string | number | boolean>;
  inputs?: Record<string, { block: BlockJson }>;
  next?: { block: BlockJson };
  /** A block comment: a statement's trailing Lua comment */
  icons?: { comment?: { text: string; pinned?: boolean; height?: number; width?: number } };
  extraState?: Record<string, unknown>;
}

export interface WorkspaceJson {
  blocks: { languageVersion: 0; blocks: BlockJson[] };
}

/** Window statistics: one channel in, one number out (FAILURES.md, "The newest 100 ms window"). */
export const STAT_FNS = ['m', 'sd', 'lo', 'hi', 'count', 'over'] as const;
/** Functions whose first argument is a channel id, in the detector's and the simulation's Lua APIs. */
export const CHANNEL_FNS = new Set([
  ...STAT_FNS,
  'slope', 'past', 'recentMax', 'rampSigma', 'tag', 'unit', 'range', 'span', 'redline', 'expected', 'noisy', 'typical',
  'out', 'noise', 'tone', 'band', 'get', 'quiet', 'pin', 'scale',
]);
export const ARITH_OPS = ['+', '-', '*', '/', '//', '%', '^'];
export const COMPARE_OPS = ['==', '~=', '<', '<=', '>', '>='];
export const LOGIC_OPS = ['and', 'or'];
export const BIT_OPS = ['&', '|', '~', '<<', '>>'];
export const UNARY_OPS = ['not', '-', '#', '~'];

const s = (v: unknown) => ({ block: v as BlockJson });

/** `a.b.c` when e is a name followed only by dot indexes; otherwise null. */
export function dottedName(e: Expr): string | null {
  if (e.k === 'name') return e.n;
  if (e.k === 'index' && e.dot && e.key.k === 'str') {
    const base = dottedName(e.o);
    return base === null ? null : `${base}.${e.key.v}`;
  }
  return null;
}

/** The items of a `..` chain, however it was grouped. */
function joinItems(e: Expr, out: Expr[] = []): Expr[] {
  if (e.k === 'bin' && e.op === '..') {
    joinItems(e.a, out);
    joinItems(e.b, out);
  } else out.push(e);
  return out;
}

export class BlockBuilder {
  constructor(private readonly channels: ReadonlySet<string> = new Set()) {}

  workspace(stats: Stat[]): WorkspaceJson {
    const first = this.chain(stats);
    return { blocks: { languageVersion: 0, blocks: first ? [{ ...first, x: 16, y: 16 }] : [] } };
  }

  /** Statements linked by `next`; the first, or undefined for none. */
  chain(stats: Stat[]): BlockJson | undefined {
    let first: BlockJson | undefined;
    let last: BlockJson | undefined;
    for (const st of stats) {
      if (st.k === 'comment' && st.trailing && last) {
        last.icons = { comment: { text: st.text, pinned: false } };
        continue;
      }
      const b = this.stat(st);
      if (last) last.next = s(b);
      else first = b;
      last = b;
    }
    return first;
  }

  private body(inputs: Record<string, { block: BlockJson }>, key: string, stats: Stat[]): void {
    const b = this.chain(stats);
    if (b) inputs[key] = s(b);
  }

  private list(inputs: Record<string, { block: BlockJson }>, prefix: string, exprs: Expr[]): void {
    exprs.forEach((e, i) => (inputs[`${prefix}${i}`] = s(this.expr(e))));
  }

  stat(st: Stat): BlockJson {
    const inputs: Record<string, { block: BlockJson }> = {};
    switch (st.k) {
      case 'local':
        this.list(inputs, 'V', st.exprs);
        return { type: 'lua_local', fields: { NAMES: st.names.map((n, i) => (st.attribs[i] ? `${n} <${st.attribs[i]}>` : n)).join(', ') }, extraState: { n: st.exprs.length }, inputs };
      case 'assign':
        this.list(inputs, 'T', st.targets);
        this.list(inputs, 'V', st.exprs);
        return { type: 'lua_assign', extraState: { t: st.targets.length, n: st.exprs.length }, inputs };
      case 'callstat': {
        const b = this.expr(st.call, true);
        return { ...b, type: `${b.type}_s` };
      }
      case 'if':
        st.clauses.forEach((c, i) => {
          inputs[`IF${i}`] = s(this.expr(c.cond));
          this.body(inputs, `DO${i}`, c.body);
        });
        if (st.else) this.body(inputs, 'ELSE', st.else);
        return { type: 'lua_if', extraState: { elseifs: st.clauses.length - 1, else: !!st.else }, inputs };
      case 'while':
        inputs.COND = s(this.expr(st.cond));
        this.body(inputs, 'DO', st.body);
        return { type: 'lua_while', inputs };
      case 'repeat':
        this.body(inputs, 'DO', st.body);
        inputs.COND = s(this.expr(st.cond));
        return { type: 'lua_repeat', inputs };
      case 'fornum':
        inputs.FROM = s(this.expr(st.from));
        inputs.TO = s(this.expr(st.to));
        if (st.by) inputs.BY = s(this.expr(st.by));
        this.body(inputs, 'DO', st.body);
        return { type: 'lua_fornum', fields: { VAR: st.v }, inputs };
      case 'forin':
        this.list(inputs, 'E', st.exprs);
        this.body(inputs, 'DO', st.body);
        return { type: 'lua_forin', fields: { NAMES: st.names.join(', ') }, extraState: { n: st.exprs.length }, inputs };
      case 'function':
        this.body(inputs, 'DO', st.func.body);
        return { type: 'lua_function', fields: { LOCAL: st.local, NAME: st.name, PARAMS: params(st.func) }, inputs };
      case 'return':
        this.list(inputs, 'V', st.exprs);
        return { type: 'lua_return', extraState: { n: st.exprs.length }, inputs };
      case 'break':
        return { type: 'lua_break' };
      case 'goto':
        return { type: 'lua_goto', fields: { LABEL: st.label } };
      case 'label':
        return { type: 'lua_label', fields: { LABEL: st.label } };
      case 'do':
        this.body(inputs, 'DO', st.body);
        return { type: 'lua_do', inputs };
      case 'comment':
        return { type: 'lua_comment', fields: { TEXT: st.text } };
    }
  }

  /** `stmt`: a call made as a statement, which always gets a plain call block. */
  expr(e: Expr, stmt = false): BlockJson {
    const inputs: Record<string, { block: BlockJson }> = {};
    switch (e.k) {
      case 'nil':
      case 'true':
      case 'false':
      case 'vararg':
        return { type: 'lua_const', fields: { V: e.k === 'vararg' ? '...' : e.k } };
      case 'num':
        return { type: 'lua_num', fields: { NUM: e.raw } };
      case 'str':
        return { type: 'lua_str', fields: { TEXT: e.v } };
      case 'name':
        return { type: 'lua_name', fields: { NAME: e.n } };
      case 'index': {
        const dn = dottedName(e);
        if (dn !== null) return { type: 'lua_name', fields: { NAME: dn } };
        inputs.OBJ = s(this.expr(e.o));
        if (e.dot && e.key.k === 'str') return { type: 'lua_field', fields: { NAME: e.key.v }, inputs };
        inputs.KEY = s(this.expr(e.key));
        return { type: 'lua_index', inputs };
      }
      case 'call': {
        const fn = dottedName(e.f);
        if (!stmt && fn !== null && e.args.length === 1 && (STAT_FNS as readonly string[]).includes(fn)) return { type: 'hf_stat', fields: { FN: fn }, inputs: { CH: s(this.channelArg(e.args[0])) } };
        if (!stmt && fn !== null && e.args.length === 1 && (fn === 'likely' || fn === 'ruled_out')) return { type: 'hf_verdict', fields: { V: fn }, inputs: { WHY: s(this.expr(e.args[0])) } };
        e.args.forEach((a, i) => (inputs[`A${i}`] = s(i === 0 && fn !== null && CHANNEL_FNS.has(fn) ? this.channelArg(a) : this.expr(a))));
        if (fn !== null) return { type: 'lua_call', fields: { NAME: fn }, extraState: { n: e.args.length }, inputs };
        inputs.FN = s(this.expr(e.f));
        return { type: 'lua_callx', extraState: { n: e.args.length }, inputs };
      }
      case 'method':
        inputs.OBJ = s(this.expr(e.o));
        this.list(inputs, 'A', e.args);
        return { type: 'lua_method', fields: { NAME: e.name }, extraState: { n: e.args.length }, inputs };
      case 'func':
        this.body(inputs, 'DO', e.body);
        return { type: 'lua_func', fields: { PARAMS: params(e) }, inputs };
      case 'table': {
        const items = e.items.map((it: TableItem, i) => {
          inputs[`V${i}`] = s(this.expr(it.v));
          if (it.kind === 'expr') inputs[`K${i}`] = s(this.expr(it.key));
          return it.kind === 'named' ? it.name : it.kind === 'expr' ? '[]' : '';
        });
        return { type: 'lua_table', extraState: { items }, inputs };
      }
      case 'bin': {
        if (e.op === '..') {
          const items = joinItems(e);
          this.list(inputs, 'A', items);
          return { type: 'lua_join', extraState: { n: items.length }, inputs };
        }
        inputs.A = s(this.expr(e.a));
        inputs.B = s(this.expr(e.b));
        const type = ARITH_OPS.includes(e.op) ? 'lua_arith' : COMPARE_OPS.includes(e.op) ? 'lua_compare' : LOGIC_OPS.includes(e.op) ? 'lua_logic' : 'lua_bitop';
        return { type, fields: { OP: e.op }, inputs };
      }
      case 'un':
        inputs.A = s(this.expr(e.a));
        return { type: 'lua_unop', fields: { OP: e.op }, inputs };
      case 'paren':
        inputs.E = s(this.expr(e.e));
        return { type: 'lua_paren', inputs };
    }
  }

  /** A string naming one of the spec's channels becomes a channel picker. */
  private channelArg(e: Expr): BlockJson {
    return e.k === 'str' && this.channels.has(e.v) ? { type: 'hf_channel', fields: { CH: e.v } } : this.expr(e);
  }
}

function params(f: { params: string[]; vararg: boolean }): string {
  return [...f.params, ...(f.vararg ? ['...'] : [])].join(', ');
}
