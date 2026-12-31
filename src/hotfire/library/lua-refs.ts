/**
 * Going to a definition and renaming, over the names luaSymbols finds in a script: which name is
 * under the cursor, every place that refers to the same thing, where it is declared, and whether
 * a new name is safe. Plain functions: the scripts panel puts them together across scripts.
 */
import type { LuaSymbol } from './luacheck';
import { apiOf, DETECTOR_HOOKS, isDetector, MODEL_HOOKS, type LuaContext } from './lua-api';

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
  return new Set([...apiOf(ctx.role).map((e) => e.name), ...(isDetector(ctx.role) ? DETECTOR_HOOKS : MODEL_HOOKS.map((h) => h.name)), ...ctx.constants.map((c) => c.id), ...LUA_GLOBALS]);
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
