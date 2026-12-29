/**
 * Formulas in an engine spec: a small, strict subset of Lua expressions.
 *
 *   numbers           125   0.001   2.8e-4
 *   names             sensor, derived and constant ids (PC, FM_OX, g0)
 *   arithmetic        + - * /  ^ (power)  % (floored modulo, as Lua)  unary -
 *   comparisons       < <= > >= == ~=
 *   logic             and  or  not          (on comparisons only)
 *   functions         math.sqrt math.abs math.exp math.log math.floor math.ceil math.min math.max, and math.pi
 *
 * Every formula is valid Lua, so the same text can later run in the spec's Lua scripts.
 * A formula compiles to WGSL for the GPU (one expression per sample) and evaluates in
 * float64 on the CPU for the tests' reference values. Types are checked: a channel's
 * expression must give a number, its `when` condition must give true or false.
 */

export type Node =
  | { k: 'num'; v: number }
  | { k: 'bool'; v: boolean }
  | { k: 'ref'; id: string }
  | { k: 'call'; fn: MathFn; args: Node[] }
  | { k: 'un'; op: '-' | 'not'; a: Node }
  | { k: 'bin'; op: BinOp; a: Node; b: Node };

type BinOp = '+' | '-' | '*' | '/' | '%' | '^' | '<' | '<=' | '>' | '>=' | '==' | '~=' | 'and' | 'or';
type MathFn = 'sqrt' | 'abs' | 'exp' | 'log' | 'floor' | 'ceil' | 'min' | 'max';

const FN_ARITY: Record<MathFn, [number, number]> = {
  sqrt: [1, 1],
  abs: [1, 1],
  exp: [1, 1],
  log: [1, 1],
  floor: [1, 1],
  ceil: [1, 1],
  min: [2, 8],
  max: [2, 8],
};

export class ExprError extends Error {
  constructor(message: string, readonly at: number) {
    super(message);
  }
}

// ── tokenizer ────────────────────────────────────────────────────────────────

type Tok = { t: 'num'; v: number; at: number } | { t: 'name'; v: string; at: number } | { t: 'op'; v: string; at: number } | { t: 'end'; at: number };

const KEYWORDS = new Set(['and', 'or', 'not', 'true', 'false']);
/** Lua keywords and words that are not part of the subset: refused with a clear message rather than misread. */
const RESERVED = new Set(['nil', 'function', 'local', 'if', 'then', 'else', 'elseif', 'end', 'for', 'while', 'do', 'repeat', 'until', 'return', 'break', 'in', 'goto']);

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (src.startsWith('--', i)) throw new ExprError('comments are not allowed in a formula', i);
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: 'num', v: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?/.exec(src.slice(i));
    if (name) {
      out.push({ t: 'name', v: name[0], at: i });
      i += name[0].length;
      continue;
    }
    const op = ['<=', '>=', '==', '~=', '+', '-', '*', '/', '%', '^', '<', '>', '(', ')', ','].find((o) => src.startsWith(o, i));
    if (op) {
      out.push({ t: 'op', v: op, at: i });
      i += op.length;
      continue;
    }
    throw new ExprError(c === '!' || c === '&' || c === '|' ? `"${c}" is not Lua: use not, and, or` : `unexpected "${c}"`, i);
  }
  out.push({ t: 'end', at: src.length });
  return out;
}

// ── parser (Lua precedence: or < and < comparison < + - < * / % < unary < ^) ──

export function parse(src: string): Node {
  if (!src.trim()) throw new ExprError('empty formula', 0);
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek().t === 'op' && (peek() as { v: string }).v === v;
  const isKw = (v: string) => peek().t === 'name' && (peek() as { v: string }).v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new ExprError(`expected "${v}"`, peek().at);
    p++;
  };

  const binary = (next: () => Node, ops: string[], kw = false): (() => Node) => () => {
    let a = next();
    for (;;) {
      const tk = peek();
      const op = tk.t === 'op' && !kw ? tk.v : tk.t === 'name' && kw ? tk.v : null;
      if (!op || !ops.includes(op)) return a;
      p++;
      a = { k: 'bin', op: op as BinOp, a, b: next() };
    }
  };

  const primary = (): Node => {
    const tk = peek();
    if (tk.t === 'num') {
      p++;
      return { k: 'num', v: tk.v };
    }
    if (tk.t === 'op' && tk.v === '(') {
      p++;
      const e = orExpr();
      expect(')');
      return e;
    }
    if (tk.t === 'name') {
      p++;
      if (tk.v === 'true' || tk.v === 'false') return { k: 'bool', v: tk.v === 'true' };
      if (RESERVED.has(tk.v)) throw new ExprError(`"${tk.v}" is not allowed in a formula: it must be a single expression`, tk.at);
      if (KEYWORDS.has(tk.v)) throw new ExprError(`unexpected "${tk.v}"`, tk.at);
      if (tk.v === 'math.pi') return { k: 'num', v: Math.PI };
      if (tk.v.startsWith('math.')) {
        const fn = tk.v.slice(5) as MathFn;
        if (!(fn in FN_ARITY)) throw new ExprError(`math.${fn} is not available (use ${Object.keys(FN_ARITY).map((f) => 'math.' + f).join(', ')})`, tk.at);
        expect('(');
        const args: Node[] = [];
        if (!isOp(')')) {
          args.push(orExpr());
          while (isOp(',')) {
            p++;
            args.push(orExpr());
          }
        }
        expect(')');
        const [lo, hi] = FN_ARITY[fn];
        if (args.length < lo || args.length > hi) throw new ExprError(`math.${fn} takes ${lo === hi ? lo : `${lo} or more`} argument${hi === 1 ? '' : 's'}`, tk.at);
        return { k: 'call', fn, args };
      }
      if (tk.v.includes('.')) throw new ExprError(`"${tk.v}": only math.* functions may use a dot`, tk.at);
      if (isOp('(')) throw new ExprError(`"${tk.v}" is not a function (use math.${tk.v} if you meant that)`, tk.at);
      return { k: 'ref', id: tk.v };
    }
    throw new ExprError(tk.t === 'end' ? 'the formula ends too soon' : `unexpected "${(tk as { v: string }).v}"`, tk.at);
  };
  // ^ is right-associative and binds tighter than a unary minus on its left: -x^2 = -(x^2)
  const power = (): Node => {
    const a = primary();
    if (isOp('^')) {
      p++;
      return { k: 'bin', op: '^', a, b: unary() };
    }
    return a;
  };
  const unary = (): Node => {
    if (isOp('-')) {
      p++;
      return { k: 'un', op: '-', a: unary() };
    }
    if (isKw('not')) {
      p++;
      return { k: 'un', op: 'not', a: unary() };
    }
    return power();
  };
  const mul = binary(unary, ['*', '/', '%']);
  const add = binary(mul, ['+', '-']);
  const cmp = binary(add, ['<', '<=', '>', '>=', '==', '~=']);
  const andExpr = binary(cmp, ['and'], true);
  const orExpr: () => Node = binary(andExpr, ['or'], true);

  const e = orExpr();
  if (peek().t !== 'end') {
    const tk = peek() as { v: string; at: number };
    throw new ExprError(`unexpected "${tk.v}" after the end of the expression`, tk.at);
  }
  return e;
}

// ── checks ───────────────────────────────────────────────────────────────────

/** Every name a formula reads. */
export function references(n: Node, out = new Set<string>()): Set<string> {
  if (n.k === 'ref') out.add(n.id);
  else if (n.k === 'call') n.args.forEach((a) => references(a, out));
  else if (n.k === 'un') references(n.a, out);
  else if (n.k === 'bin') {
    references(n.a, out);
    references(n.b, out);
  }
  return out;
}

type Ty = 'number' | 'boolean';

/** The formula's type, or an error naming the first mismatch. */
export function typeOf(n: Node): Ty {
  switch (n.k) {
    case 'num':
    case 'ref':
      return 'number';
    case 'bool':
      return 'boolean';
    case 'call':
      n.args.forEach((a) => need(a, 'number', `math.${n.fn}`));
      return 'number';
    case 'un':
      need(n.a, n.op === '-' ? 'number' : 'boolean', n.op === '-' ? 'unary -' : 'not');
      return n.op === '-' ? 'number' : 'boolean';
    case 'bin':
      if (n.op === 'and' || n.op === 'or') {
        need(n.a, 'boolean', n.op);
        need(n.b, 'boolean', n.op);
        return 'boolean';
      }
      need(n.a, 'number', n.op);
      need(n.b, 'number', n.op);
      return ['<', '<=', '>', '>=', '==', '~='].includes(n.op) ? 'boolean' : 'number';
  }
}
function need(n: Node, ty: Ty, where: string) {
  const got = typeOf(n);
  if (got !== ty) throw new ExprError(`${where} needs ${ty === 'number' ? 'a number' : 'a comparison (true or false)'} here`, 0);
}

// ── evaluation (float64, Lua semantics) ──────────────────────────────────────

export function evaluate(n: Node, env: (id: string) => number): number | boolean {
  const num = (x: Node) => evaluate(x, env) as number;
  const bool = (x: Node) => evaluate(x, env) as boolean;
  switch (n.k) {
    case 'num':
    case 'bool':
      return n.v;
    case 'ref':
      return env(n.id);
    case 'call': {
      const a = n.args.map(num);
      switch (n.fn) {
        case 'min':
          return Math.min(...a);
        case 'max':
          return Math.max(...a);
        default:
          return Math[n.fn](a[0]);
      }
    }
    case 'un':
      return n.op === '-' ? -num(n.a) : !bool(n.a);
    case 'bin': {
      if (n.op === 'and') return bool(n.a) && bool(n.b);
      if (n.op === 'or') return bool(n.a) || bool(n.b);
      const a = num(n.a);
      const b = num(n.b);
      switch (n.op) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        // division by zero is 0 (WGSL leaves it to the GPU, so both sides define it the same way)
        case '/': return b === 0 ? 0 : a / b;
        case '%': return b === 0 ? 0 : a - Math.floor(a / b) * b;
        case '^': return a ** b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '>': return a > b;
        case '>=': return a >= b;
        case '==': return a === b;
        case '~=': return a !== b;
      }
    }
  }
}

// ── WGSL ─────────────────────────────────────────────────────────────────────

/** A number as a WGSL float literal (an abstract float, exact until it meets an f32). */
export function wgslFloat(v: number): string {
  if (!Number.isFinite(v)) throw new ExprError(`${v} cannot be used on the GPU`, 0);
  const s = String(Math.abs(v));
  const lit = /[.eE]/.test(s) ? s : `${s}.0`;
  return v < 0 || Object.is(v, -0) ? `(-${lit})` : lit;
}

/**
 * WGSL for a formula. `name` gives the WGSL expression for each id (a sensor's sample, a derived
 * channel computed earlier in the same thread, or a constant's literal).
 */
export function toWgsl(n: Node, name: (id: string) => string): string {
  const w = (x: Node) => toWgsl(x, name);
  switch (n.k) {
    case 'num':
      return wgslFloat(n.v);
    case 'bool':
      return n.v ? 'true' : 'false';
    case 'ref':
      return name(n.id);
    case 'call':
      if (n.fn === 'min' || n.fn === 'max') return n.args.map(w).reduce((a, b) => `${n.fn}(${a}, ${b})`);
      return `${n.fn}(${w(n.args[0])})`;
    case 'un':
      return n.op === '-' ? `(-${w(n.a)})` : `(!${w(n.a)})`;
    case 'bin': {
      const a = w(n.a);
      const b = w(n.b);
      switch (n.op) {
        case 'and': return `(${a} && ${b})`;
        case 'or': return `(${a} || ${b})`;
        case '~=': return `(${a} != ${b})`;
        case '/': return `hf_div(${a}, ${b})`;
        case '%': return `hf_mod(${a}, ${b})`;
        case '^':
          // small whole powers multiply out (WGSL's pow is undefined for a negative base)
          if (n.b.k === 'num' && Number.isInteger(n.b.v) && n.b.v >= 1 && n.b.v <= 4) return `(${Array(n.b.v).fill(a).join(' * ')})`;
          return `pow(${a}, ${b})`;
        default:
          return `(${a} ${n.op} ${b})`;
      }
    }
  }
}
