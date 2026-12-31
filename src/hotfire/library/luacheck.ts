/**
 * luacheck (https://github.com/lunarmodules/luacheck, MIT, vendored in src/vendor/luacheck), run in
 * its own Lua 5.4 state, for the script editor's warnings: a name no script defines (a typo, as
 * often as not), a global set by mistake, a local never used, code that cannot be reached. It only
 * reads the script, never runs it, and it is loaded the first time a script is opened.
 */
import { newLuaEngine } from '../../shared/lua-engine';
import { BODY_ARGS, globalsOf, isBody, placeDiagnostic, type LuaContext, type LuaDiagnostic, type ScriptRole } from './lua-api';

const SOURCES = import.meta.glob('../../vendor/luacheck/luacheck/**/*.lua', { query: '?raw', import: 'default' }) as Record<string, () => Promise<string>>;

/** One warning: 1-based line and columns, luacheck's code ("113") and its words. */
export interface LuacheckWarning {
  line: number;
  col: number;
  endCol: number;
  code: string;
  name: string;
  message: string;
}

type Run = (src: string, read: string, write: string, allowDefined: boolean) => string;
let loading: Promise<Run> | null = null;

const RUN = `
local luacheck = require 'luacheck'
local function names(s) local t = {} for n in s:gmatch('[^,]+') do t[#t + 1] = n end return t end
return function(src, read, write, allowDefined)
  local report = luacheck.check_strings({ src }, {
    std = 'lua54', read_globals = names(read), globals = names(write), allow_defined = allowDefined,
    unused_args = false, max_line_length = false,
    -- whitespace; a library's or a model's globals, which the other scripts read; the hidden arguments of a body, shadowed
    ignore = allowDefined and { '6..', '131', '412', '432' } or { '6..', '412', '432' },
  })
  local out = {}
  for _, w in ipairs(report[1]) do
    if w.code ~= '011' then
      out[#out + 1] = table.concat({ w.line, w.column, w.end_column or w.column, w.code, w.name or '', (luacheck.get_message(w):gsub('[\\30\\31]', ' ')) }, '\\31')
    end
  end
  return table.concat(out, '\\30')
end`;

function load(): Promise<Run> {
  loading ??= (async () => {
    const L = await newLuaEngine();
    const reg = L.doStringSync("return function(name, src) package.preload[name] = function(...) return assert(load(src, '@' .. name, 't'))(...) end end") as (n: string, s: string) => void;
    for (const [file, get] of Object.entries(SOURCES)) {
      const name = file
        .replace(/^.*\/vendor\/luacheck\//, '')
        .replace(/\.lua$/, '')
        .replace(/\//g, '.')
        .replace(/\.init$/, '');
      reg(name, await get());
    }
    return L.doStringSync(RUN) as Run;
  })();
  return loading;
}

/** luacheck's warnings for `src`, a whole chunk, with these globals readable and these settable. */
export async function luacheck(src: string, read: string[], write: string[], allowDefined: boolean): Promise<LuacheckWarning[]> {
  const raw = (await load())(src, read.join(','), write.join(','), allowDefined);
  if (!raw) return [];
  return raw.split('\x1e').map((r) => {
    const [line, col, endCol, code, name, message] = r.split('\x1f');
    return { line: Number(line), col: Number(col), endCol: Number(endCol), code, name, message };
  });
}

/** The globals a library or a model defines (sets), which the other scripts then read. */
export async function definedGlobals(src: string, role: ScriptRole): Promise<string[]> {
  if (!src.trim()) return [];
  const ctx: LuaContext = { role, channels: [], constants: [], knobs: [], phases: [], defined: [], fxKeys: [] };
  const { read, write } = globalsOf(ctx);
  const ws = await luacheck(src, read, write, false);
  return [...new Set(ws.filter((w) => w.code === '111' || w.code === '112').map((w) => w.name))].sort();
}

/**
 * The editor's warnings for a script that compiles. A body (a check, a test, a symptom) is checked
 * as the function it is the inside of, on the same lines, so a place in it is a place in the script.
 */
export async function lintScript(text: string, ctx: LuaContext): Promise<LuaDiagnostic[]> {
  const { read, write } = globalsOf(ctx);
  const head = isBody(ctx.role) ? `return function(${BODY_ARGS[ctx.role].join(', ')}) ` : '';
  const src = head ? `${head}${text}\nend` : text;
  const ws = await luacheck(src, read, write, ctx.role === 'library' || ctx.role === 'model');
  const lines = text.split('\n').length;
  return ws
    .filter((w) => w.line <= lines)
    .map((w) => {
      const shift = w.line === 1 ? head.length : 0;
      return placeDiagnostic(text, w.line, Math.max(1, w.col - shift), Math.max(1, w.endCol - shift), w.message);
    });
}
