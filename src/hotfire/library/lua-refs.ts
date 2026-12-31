/**
 * Going to a definition and renaming, over the names luaSymbols finds in a script: which name is
 * under the cursor, every place that refers to the same thing, where it is declared, and whether
 * a new name is safe. Plain functions: the scripts panel puts them together across scripts.
 */
import type { LuaSymbol } from './luacheck';
import { apiOf, codeMask, DETECTOR_HOOKS, isDetector, MODEL_HOOKS, roleOf, type LuaContext, type ScriptRole } from './lua-api';

/** The name at `pos` (the cursor just after a name counts as on it), or null. */
export function symbolAt(syms: LuaSymbol[], pos: number): LuaSymbol | null {
  return syms.find((s) => !s.hidden && s.from <= pos && pos <= s.to) ?? null;
}

/** Every place in the script that refers to what `sym` does: the same local, or the same global. */
export function occurrencesOf(syms: LuaSymbol[], sym: LuaSymbol): LuaSymbol[] {
  return syms.filter((s) => (sym.binding ? s.binding === sym.binding : s.binding === 0 && s.name === sym.name));
}

/** Where `sym` is declared: a local's declaration (perhaps a hidden argument), or a global's first assignment here. */
export function declarationOf(syms: LuaSymbol[], sym: LuaSymbol): LuaSymbol | null {
  return occurrencesOf(syms, sym).find((s) => s.decl) ?? null;
}

/** The places a global `name` is used in a script. */
export const globalUses = (syms: LuaSymbol[], name: string): LuaSymbol[] => syms.filter((s) => s.binding === 0 && s.name === name);

const KEYWORDS = new Set('and break do else elseif end false for function goto if in local nil not or repeat return then true until while'.split(' '));
/** Lua's own globals and libraries */
export const LUA_GLOBALS = new Set(
  '_G _VERSION assert collectgarbage dofile error getmetatable ipairs load loadfile next pairs pcall print rawequal rawget rawlen rawset require select setmetatable tonumber tostring type xpcall math string table utf8 coroutine os io debug package'.split(' '),
);

/** Names a script may not take or give up: the API of its side, the hooks, the spec's constants, Lua's own. */
export function reservedNames(ctx: LuaContext): Set<string> {
  return new Set([...apiOf(ctx.role).map((e) => e.name), ...(ctx.role === 'module' ? [] : isDetector(ctx.role) ? DETECTOR_HOOKS : MODEL_HOOKS.map((h) => h.name)), ...ctx.constants.map((c) => c.id), ...LUA_GLOBALS]);
}

/**
 * Why `name` cannot be the new name, or null. `used`: every name in the scripts the rename
 * touches; a name already among them could be captured by, or capture, the renamed one.
 */
export function nameProblem(name: string, old: string, used: Set<string>, ctx: LuaContext): string | null {
  if (name === old) return 'That is its name already.';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return 'A Lua name is letters, digits and _, not starting with a digit.';
  if (KEYWORDS.has(name)) return `${name} is a Lua keyword.`;
  if (reservedNames(ctx).has(name)) return `${name} is already a name every script sees.`;
  if (ctx.defined.includes(name)) return `${name} is already defined by the ${isDetector(ctx.role) ? 'shared library' : 'model'}.`;
  if (used.has(name)) return `${name} is already used where this is.`;
  return null;
}

/** `text` with each range replaced by `name`. */
export function replaceRanges(text: string, ranges: Array<{ from: number; to: number }>, name: string): string {
  let out = text;
  for (const r of [...ranges].sort((a, b) => b.from - a.from)) out = out.slice(0, r.from) + name + out.slice(r.to);
  return out;
}

/**
 * Where "find all references" looks: the given places in the open script only; a global in every
 * script on the open one's side (`all`: in every script, as a constant is); a channel id in quotes
 * in every script; a field (`fx.throat`, `p.rate`) in the given scripts or the side's.
 */
export type Reach =
  | { kind: 'here'; ranges: Array<{ from: number; to: number }> }
  | { kind: 'global'; name: string; all: boolean }
  | { kind: 'channel'; id: string }
  | { kind: 'field'; obj: string; key: string; paths: string[] | 'side' };

export interface FoundReference {
  path: string;
  label: string;
  /** 1-based line, that line's text, and where the name is in it */
  line: number;
  text: string;
  col: number;
  len: number;
  from: number;
  to: number;
}

/**
 * Every reference `reach` describes, the open script's (`open`) first, then in the spec's order.
 * `skipped`: the labels of scripts that do not compile, so could not be read for a global.
 */
export async function referencesIn(
  reach: Reach,
  open: string,
  scripts: Array<{ path: string; label: string; kind: string; text: string }>,
  symbols: (text: string, role: ScriptRole) => Promise<LuaSymbol[] | null>,
): Promise<{ refs: FoundReference[]; skipped: string[] }> {
  const me = scripts.find((x) => x.path === open);
  const refs: FoundReference[] = [];
  const skipped: string[] = [];
  const add = (sc: { path: string; label: string; text: string }, ranges: Array<{ from: number; to: number }>) => {
    const t = sc.text;
    for (const r of [...ranges].sort((x, y) => x.from - y.from)) {
      const ls = t.lastIndexOf('\n', r.from - 1) + 1;
      const le = t.indexOf('\n', r.from);
      refs.push({ path: sc.path, label: sc.label, line: t.slice(0, r.from).split('\n').length, text: t.slice(ls, le < 0 ? t.length : le), col: r.from - ls, len: r.to - r.from, from: r.from, to: r.to });
    }
  };
  if (reach.kind === 'here') {
    if (me) add(me, reach.ranges);
    return { refs, skipped };
  }
  const list = (
    reach.kind === 'channel' || (reach.kind === 'global' && reach.all)
      ? scripts
      : reach.kind === 'field' && reach.paths !== 'side'
        ? scripts.filter((x) => (reach.paths as string[]).includes(x.path))
        : scripts.filter((x) => x.kind === me?.kind)
  ).sort((x, y) => Number(y.path === open) - Number(x.path === open));
  const q = (x: string) => x.replace(/[.\-]/g, '\\$&');
  for (const sc of list) {
    if (!sc.text.trim()) continue;
    const ranges: Array<{ from: number; to: number }> = [];
    if (reach.kind === 'global') {
      const xs = await symbols(sc.text, roleOf(sc.path));
      if (!xs) {
        skipped.push(sc.label);
        continue;
      }
      ranges.push(...globalUses(xs, reach.name));
    } else {
      const mask = codeMask(sc.text);
      const re = reach.kind === 'channel' ? new RegExp(`(['"])${q(reach.id)}\\1`, 'g') : new RegExp(`\\b${reach.obj}\\s*[.:]\\s*(${q(reach.key)})\\b`, 'g');
      for (const x of sc.text.matchAll(re)) {
        if (mask[x.index!] !== (reach.kind === 'channel' ? 1 : 0)) continue;
        const end = x.index! + x[0].length;
        ranges.push(reach.kind === 'channel' ? { from: x.index! + 1, to: end - 1 } : { from: end - reach.key.length, to: end });
      }
    }
    add(sc, ranges);
  }
  return { refs, skipped };
}

/**
 * How well `query` matches `label` for the symbol picker, or -1 if it does not: its characters must
 * appear in order (case ignored). Matches at the start, after a . : _ or a lower-to-upper step, and
 * runs of consecutive characters score higher; `hits` are the matched positions, for bolding.
 */
export function fuzzyMatch(query: string, label: string): { score: number; hits: number[] } {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, hits: [] };
  const l = label.toLowerCase();
  const hits: number[] = [];
  let score = 0;
  let j = 0;
  let run = 0;
  for (let i = 0; i < l.length && j < q.length; i++) {
    if (l[i] !== q[j]) {
      run = 0;
      continue;
    }
    const start = i === 0 || /[.:_\s\-·]/.test(label[i - 1]) || (/[a-z]/.test(label[i - 1]) && /[A-Z]/.test(label[i]));
    run++;
    score += 1 + (start ? 6 : 0) + (run > 1 ? 3 * run : 0);
    hits.push(i);
    j++;
  }
  if (j < q.length) return { score: -1, hits: [] };
  // a shorter label, and one that starts with the query, ranks first
  return { score: score - label.length * 0.05 + (l.startsWith(q) ? 10 : 0), hits };
}
