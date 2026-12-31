/**
 * The spec's Lua modules (`lua.modules`) in a Lua state: each is put in package.preload, so a script's
 * `require 'json'` runs it once and gets what it returns. The detector and the Game Master each
 * preload the modules for their side; the Edit tab compiles every module, to report a broken one
 * by its place before the spec can be applied.
 */
import type { LuaEngine } from 'wasmoon';
import { newLuaEngine } from '../lua-engine';
import type { EngineSpec, LuaModuleDef } from './types';

/** Where a module's errors are reported from: "lua.modules[2] (json)". */
export const moduleWhere = (m: LuaModuleDef, i: number) => `lua.modules[${i}] (${m.name})`;

/** The modules a side loads. */
export function modulesFor(spec: EngineSpec, side: 'detector' | 'simulation'): Array<{ m: LuaModuleDef; i: number }> {
  return (spec.lua?.modules ?? []).map((m, i) => ({ m, i })).filter(({ m }) => (m.side ?? 'both') === 'both' || m.side === side);
}

/**
 * Put each module in the state's package.preload; the compile errors, by place. require finds
 * nothing else: no file is searched (the engine's virtual disk has none a spec could mean).
 */
export function preloadModules(lua: LuaEngine, mods: Array<{ m: LuaModuleDef; i: number }>): string[] {
  lua.doStringSync("package.path = '' package.cpath = '' package.searchers = { package.searchers[1] }");
  if (!mods.length) return [];
  const reg = lua.doStringSync(
    "return function(name, src, where) local f, e = load(src, '=' .. where, 't'); if not f then return tostring(e) end; package.preload[name] = f; return '' end",
  ) as (name: string, src: string, where: string) => string;
  const errors: string[] = [];
  for (const { m, i } of mods) {
    const e = reg(m.name, m.code, moduleWhere(m, i));
    if (e) errors.push(e);
  }
  return errors;
}

/** Compile every module of the spec (each side's), without running any; the errors, by place. */
export async function checkModules(spec: EngineSpec): Promise<string[]> {
  if (!spec.lua?.modules.length) return [];
  const lua = await newLuaEngine();
  try {
    return preloadModules(lua, (spec.lua.modules ?? []).map((m, i) => ({ m, i })));
  } finally {
    lua.global.close();
  }
}
