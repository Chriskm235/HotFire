/**
 * What the script editor knows about the Lua a spec's scripts are written in: the detector's and the
 * Game Master's APIs, with a line of documentation each, a script's own arguments, and the spec's
 * channels, constants, knobs and phases. It drives the editor's completions and hover notes, and
 * finds channel ids the spec does not have. Plain data and functions: nothing here needs a page.
 */
import type { EngineSpec } from '../../shared/spec/types';

/** What a script is, from where it sits in the spec. A module (lua.modules) is plain Lua, for require. */
export type ScriptRole = 'library' | 'check' | 'test' | 'physics' | 'sensors' | 'model' | 'module';

export function roleOf(path: string): ScriptRole {
  if (path === 'failures.library') return 'library';
  if (path.startsWith('lua.modules.')) return 'module';
  if (path === 'simulation.model') return 'model';
  const leaf = path.slice(path.lastIndexOf('.') + 1);
  return leaf === 'test' ? 'test' : leaf === 'physics' ? 'physics' : leaf === 'sensors' ? 'sensors' : 'check';
}

export const isDetector = (r: ScriptRole) => r === 'library' || r === 'check' || r === 'test';
/** A function body: a check, a test, a symptom. */
export const isBody = (r: ScriptRole) => r !== 'library' && r !== 'model' && r !== 'module';

/** The arguments of the function a body script is the inside of. */
export const BODY_ARGS: Record<ScriptRole, string[]> = {
  library: [],
  model: [],
  module: [],
  check: ['ch', 'now'],
  test: ['ch', 'now'],
  physics: ['level', 'age', 'p', 'mem'],
  sensors: ['level', 'age', 'p', 'mem'],
};

export interface ApiEntry {
  name: string;
  /** How it is called, for a function: "m(id)" */
  sig?: string;
  info: string;
  type: 'function' | 'variable' | 'constant' | 'property' | 'keyword' | 'text';
  /** A table's fields, completed after "name." */
  fields?: ApiEntry[];
  /** Its first argument is a channel id */
  channel?: boolean;
}

const fn = (sig: string, info: string, channel = false): ApiEntry => ({ name: sig.slice(0, sig.indexOf('(')), sig, info, type: 'function', channel });
const v = (name: string, info: string, fields?: ApiEntry[]): ApiEntry => ({ name, info, type: 'variable', fields });
const field = (name: string, info: string, isFn = false): ApiEntry => ({ name: isFn ? name.slice(0, name.indexOf('(')) : name, sig: isFn ? name : undefined, info, type: isFn ? 'function' : 'property' });

export const DETECTOR_API: ApiEntry[] = [
  fn('m(id)', 'Mean of the channel over the newest 100 ms window.', true),
  fn('sd(id)', 'Standard deviation over the newest window.', true),
  fn('lo(id)', 'Minimum over the newest window.', true),
  fn('hi(id)', 'Maximum over the newest window.', true),
  fn('count(id)', 'Samples in the newest window.', true),
  fn('over(id)', "Samples in the newest window outside the channel's redlines.", true),
  fn('slope(id, overS)', 'Change per second of the mean over the last overS seconds (default 0.5), or nil until there is that much history.', true),
  fn('past(id, ago)', 'The mean about ago seconds earlier, or nil.', true),
  fn('recentMax(id, overS)', 'Highest maximum over the last overS seconds.', true),
  fn('rampSigma(id)', 'The σ the channel would show in one window from its own trend alone.', true),
  fn('typical(id)', "Typical σ of a healthy channel in the stand's state now, or nil. The library may define its own.", true),
  fn('noisy(id, k)', 'True when σ is over k × typical(id) (default 4), plus its ramp and a sliver of its span.', true),
  fn('tag(id)', "The channel's chart label.", true),
  fn('unit(id)', "The channel's unit.", true),
  fn('range(id)', "The transducer's full scale: lo, hi (nil for a derived channel).", true),
  fn('span(id)', 'hi − lo of the range.', true),
  fn('redline(id)', 'The redlines: lo, hi (nil where there is none).', true),
  fn('expected(id)', 'The expected reading and tolerance now (firing or off): value, tolerance, or nil.', true),
  fn('isOpen(ruleId)', "Whether that rule's anomaly is open, as of the start of this window."),
  fn('likely(why)', 'A test\'s verdict: this cause is likely, because why.'),
  fn('ruled_out(why)', "A test's verdict: this cause is ruled out, because why."),
  fn('fmt(x, decimals)', 'x with that many decimals (default 1), or — for nil, NaN or ±∞.'),
  fn('f1(x)', 'x with one decimal, or —.'),
  fn('pct(r)', 'A ratio as a whole percentage: pct(0.42) is "42 %".'),
  v('t', 'Data time, seconds.'),
  v('command', "The firing command over the whole window: 'on', 'off', 'mixed' if it changed in it, or nil if the spec has none."),
  v('onFor', 'Seconds the command has been continuously on (0 if not).'),
  v('offFor', 'Seconds the command has been continuously off (0 if not).'),
  v('sinceOn', 'Seconds since the command last turned on.'),
  v('firing', 'On for at least steadyAfter.'),
  v('off', 'Off for at least settledAfter.'),
  v('cutoff', 'While off after a run of at least a whole window: { ago, onFor, before(id) }. Otherwise nil.', [
    field('ago', 'Seconds since the command went off.'),
    field('onFor', 'How long it had been on.'),
    field('before(id)', "The channel's mean in the last window with the command on throughout.", true),
  ]),
  v('pulsing', 'While the command is pulsing: { seconds, perDuty(id) }. Otherwise nil.', [
    field('seconds', 'Seconds into the pulse train.'),
    field('perDuty(id)', "The channel's mean over the last 2 s ÷ the command's: what it would read on throughout.", true),
  ]),
  v('peak', "{ hz, amplitude } of the spectrum channel's FFT peak while the view is live, or nil.", [field('hz', 'Frequency of the peak.'), field('amplitude', 'Its amplitude.')]),
  v('CHANNELS', 'Every channel id, in the spec’s order.'),
  v('SENSORS', 'The measured channel ids, in the spec’s order.'),
];

/** Globals the shared library may define itself, besides its own helpers. */
export const DETECTOR_HOOKS = ['typical', 'on_reset'];

export const SIM_API: ApiEntry[] = [
  fn('out(id, value, noise)', "Set the sensor's true reading this step, and optionally its noise (σ, in its unit). It carries over until set again.", true),
  fn('noise(id, sigma)', 'Set only the noise.', true),
  fn('tone(id, hz, amplitude)', 'Add a sine tone this step.', true),
  fn('band(id, hz, q, rms)', 'Add a resonance this step: noise through a band-pass filter, with that RMS.', true),
  fn('bandnoise(hz, q)', 'A function giving band-pass noise with unit σ, one value per call. Make it once (top level or init), call it once per step.'),
  fn('scale(id, k)', 'Multiply everything the sensor reports this step by k: a gain error.', true),
  fn('get(id)', 'The value and noise set this step.', true),
  fn('quiet(id)', 'No noise, tones or resonances this step: the sensor reads exactly its value.', true),
  fn("pin(id, 'high')", "The sensor reads the top ('high') or bottom ('low') of its range, with no noise.", true),
  fn('range(id)', "The sensor's range: lo, hi.", true),
  fn('lag(x, target, tau)', 'x moved one step toward target with time constant tau seconds.'),
  fn('rand()', 'A seeded random number in [0, 1).'),
  fn('uniform(a, b)', 'A seeded random number between a and b.'),
  fn('gauss()', 'Seeded standard normal noise.'),
  fn('clamp(x, a, b)', 'x kept between a and b.'),
  v('t', 'Simulated time, seconds.'),
  v('dt', 'The model step, seconds.'),
  v('command', "The firing command's value this step."),
  v('phase', 'The test-sequence phase id.'),
  v('tPhase', 'Seconds into the phase.'),
  v('onFor', 'Seconds the command has been on (0 on the step it turns on).'),
  v('offFor', 'Seconds the command has been off.'),
  v('fx', "A fresh table each step, filled by active failures' physics scripts; the model reads it."),
  v('SENSORS', 'Every sensor id, in the spec’s order.'),
  v('firingCommand', "The firing command's sensor id."),
  v('sampleRate', 'Samples per second the Game Master makes from each step.'),
  v('stand', "With the operator console in control, the stand's valves by tag (1 open, 0 shut) and regulator setpoints; nil otherwise.", [
    field('setOx', 'Oxidiser regulator setpoint, psia.'),
    field('setFu', 'Fuel regulator setpoint, psia.'),
  ]),
];

/** What the model may define. */
export const MODEL_HOOKS: ApiEntry[] = [
  { name: 'step', sig: 'step()', info: 'Called every model step: set every sensor.', type: 'function' },
  { name: 'init', sig: 'init()', info: 'Optional: called once, at the start.', type: 'function' },
  { name: 'restart', sig: 'restart()', info: 'Optional: called each time the test sequence starts again.', type: 'function' },
];

const ARG_INFO: Record<string, string> = {
  ch: "The channel id in an `each` rule (nil otherwise).",
  now: 'In a check: always nil. In a test: true while the check returns 1 or 2, nil once the stand has settled.',
  level: 'Strength, 0–1: it rises over the ramp time.',
  age: 'Seconds since the failure started.',
  p: 'The knobs: p.<key>.',
  mem: 'A table of its own that persists while the failure is active.',
};

const KEYWORDS = 'and break do else elseif end false for function goto if in local nil not or repeat return then true until while'.split(' ');

const STD: Record<string, string> = {
  math: 'abs ceil exp floor fmod huge log max maxinteger min mininteger modf pi random randomseed sin cos tan asin acos atan sqrt tointeger type ult',
  string: 'byte char find format gmatch gsub len lower match rep reverse sub upper',
  table: 'concat insert move pack remove sort unpack',
  utf8: 'char charpattern codepoint codes len offset',
};
const STD_GLOBALS = 'assert error getmetatable ipairs next pairs pcall print rawequal rawget rawlen rawset select setmetatable tonumber tostring type xpcall'.split(' ');

/** What the editor knows about the script open in it. */
export interface LuaContext {
  role: ScriptRole;
  /** Channels a script may name: every channel for the detector, the sensors for the Game Master */
  channels: Array<{ id: string; tag?: string; unit?: string; name?: string }>;
  constants: Array<{ id: string; value: number; unit?: string; description?: string }>;
  /** A symptom's knobs */
  knobs: Array<{ key: string; label: string; unit?: string }>;
  phases: string[];
  /** Globals the shared library (detector) or the model (Game Master) defines, which other scripts read */
  defined: string[];
  /** fx.<key> names the spec's scripts use */
  fxKeys: string[];
  /** The spec's Lua modules this script's side loads (require), and those only the other side loads */
  modules?: string[];
  otherModules?: string[];
}

/** The context for the script at `path` in `spec`. `defined` is filled in later, from luacheck. */
export function contextOf(spec: EngineSpec, path: string, defined: string[] = []): LuaContext {
  const role = roleOf(path);
  const det = isDetector(role);
  const side = det ? 'detector' : 'simulation';
  const mods = spec.lua?.modules ?? [];
  const here = (m: { side?: string }) => role === 'module' || (m.side ?? 'both') === 'both' || m.side === side;
  const modules = mods.filter(here).map((m) => m.name);
  const otherModules = mods.filter((m) => !here(m)).map((m) => m.name);
  // a module is plain Lua: it knows nothing of the spec
  if (role === 'module') return { role, channels: [], constants: [], knobs: [], phases: [], defined, fxKeys: [], modules, otherModules };
  const chans = det ? [...spec.sensors, ...spec.derived] : spec.sensors;
  const mm = /^failures\.modes\.(\d+)\./.exec(path);
  const knobs = mm ? (spec.failures?.modes[Number(mm[1])]?.symptoms?.params ?? []).map((q) => ({ key: q.key, label: q.label, unit: 'unit' in q ? q.unit : undefined })) : [];
  const fxKeys = new Set<string>();
  if (!det) {
    const texts = [spec.simulation?.model ?? '', ...(spec.failures?.modes ?? []).flatMap((m) => [m.symptoms?.physics ?? '', m.symptoms?.sensors ?? ''])];
    for (const s of texts) for (const x of s.matchAll(/\bfx\.([A-Za-z_]\w*)/g)) fxKeys.add(x[1]);
  }
  return {
    role,
    channels: chans.map((c) => ({ id: c.id, tag: c.tag, unit: c.unit, name: c.name })),
    constants: spec.constants.map((c) => ({ id: c.id, value: c.value, unit: c.unit, description: c.description })),
    knobs,
    phases: det ? [] : (spec.simulation?.phases ?? []).map((p) => p.id),
    defined,
    fxKeys: [...fxKeys].sort(),
    modules,
    otherModules,
  };
}

export const apiOf = (role: ScriptRole): ApiEntry[] => (role === 'module' ? [] : isDetector(role) ? DETECTOR_API : SIM_API);

/** Every global a script of this role may read, the hooks it may define, and each read-only. */
export function globalsOf(ctx: LuaContext): { read: string[]; write: string[] } {
  const api = apiOf(ctx.role).map((e) => e.name);
  if (ctx.role === 'module') return { read: [], write: [] };
  const write = isDetector(ctx.role) ? (ctx.role === 'library' ? DETECTOR_HOOKS : []) : ['fx', ...(ctx.role === 'model' ? MODEL_HOOKS.map((h) => h.name) : [])];
  const read = [...new Set([...api, ...ctx.constants.map((c) => c.id), ...ctx.defined, ...(isDetector(ctx.role) ? DETECTOR_HOOKS : [])])].filter((n) => !write.includes(n));
  return { read, write };
}

export interface Completion {
  label: string;
  type: ApiEntry['type'];
  detail?: string;
  info?: string;
  /** Sorts it up */
  boost?: number;
}

export interface CompletionResult {
  /** Offset in the text where the completed word starts */
  from: number;
  options: Completion[];
}

const entryCompletion = (e: ApiEntry, boost = 0): Completion => ({ label: e.name, type: e.type, detail: e.sig ? e.sig.slice(e.name.length) : undefined, info: e.info, boost });

/** Is the end of `line` inside a string? Then the quote character and where the string's text starts. */
function openString(line: string): { quote: string; start: number } | null {
  let q = '';
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\') i++;
      else if (c === q) q = '';
    } else if (c === '-' && line[i + 1] === '-') return null;
    else if (c === '"' || c === "'") {
      q = c;
      start = i + 1;
    }
  }
  return q ? { quote: q, start } : null;
}

/** The members a `name.` offers. */
function membersOf(obj: string, ctx: LuaContext): Completion[] | null {
  if (STD[obj]) return STD[obj].split(' ').map((n) => ({ label: n, type: n === 'pi' || n === 'huge' || n.endsWith('integer') ? 'constant' : 'function', detail: `${obj}.${n}` }));
  if (obj === 'p' && (ctx.role === 'physics' || ctx.role === 'sensors')) return ctx.knobs.map((k) => ({ label: k.key, type: 'property', detail: k.unit ?? '', info: k.label }));
  if (obj === 'fx' && !isDetector(ctx.role)) return ctx.fxKeys.map((k) => ({ label: k, type: 'property', detail: 'fx' }));
  const e = apiOf(ctx.role).find((x) => x.name === obj);
  return e?.fields ? e.fields.map((f) => entryCompletion(f)) : null;
}

/**
 * Completions at the end of `before` (the text from the start of the line to the cursor), for a
 * script in `ctx`; `lineStart` is that line's offset in the whole text. `words`: other names in
 * the script. null when nothing fits. `explicit`: asked for (Ctrl-Space), so offer even with no word typed.
 */
export function complete(before: string, lineStart: number, ctx: LuaContext, words: string[] = [], explicit = false): CompletionResult | null {
  const s = openString(before);
  if (s) {
    // inside a string: a module's name after require, else a channel id (or a phase)
    const typed = before.slice(s.start);
    if (/[^\w.\-]/.test(typed)) return null;
    if (/\brequire\s*\(?\s*$/.test(before.slice(0, s.start - 1))) {
      const ms = (ctx.modules ?? []).map((m): Completion => ({ label: m, type: 'variable', detail: 'module', boost: 1 }));
      return ms.length ? { from: lineStart + s.start, options: ms } : null;
    }
    const opts: Completion[] = ctx.channels.map((c) => ({ label: c.id, type: 'constant', detail: [c.tag && c.tag !== c.id ? c.tag : '', c.unit].filter(Boolean).join(' · '), info: c.name, boost: 1 }));
    for (const ph of ctx.phases) opts.push({ label: ph, type: 'text', detail: 'phase' });
    return opts.length ? { from: lineStart + s.start, options: opts } : null;
  }
  if (/--/.test(before.replace(/(["'])(?:\\.|(?!\1).)*\1/g, ''))) return null; // in a comment
  const mem = /([A-Za-z_]\w*)\s*\.\s*(\w*)$/.exec(before);
  if (mem) {
    const opts = membersOf(mem[1], ctx);
    return opts ? { from: lineStart + before.length - mem[2].length, options: opts } : null;
  }
  const w = /[A-Za-z_]\w*$/.exec(before);
  if (!w && !explicit) return null;
  if (/[\w.:]$/.test(before.slice(0, w ? w.index : before.length)) && w) return null;
  const opts: Completion[] = [];
  const seen = new Set<string>();
  const add = (c: Completion) => {
    if (!seen.has(c.label)) {
      seen.add(c.label);
      opts.push(c);
    }
  };
  for (const a of BODY_ARGS[ctx.role]) add({ label: a, type: 'variable', detail: 'argument', info: ARG_INFO[a], boost: 3 });
  for (const e of apiOf(ctx.role)) add(entryCompletion(e, 2));
  if (ctx.role === 'model') for (const e of MODEL_HOOKS) add(entryCompletion(e, 1));
  for (const c of ctx.constants) add({ label: c.id, type: 'constant', detail: `${c.value}${c.unit ? ' ' + c.unit : ''}`, info: c.description, boost: 1 });
  for (const d of ctx.defined) add({ label: d, type: 'variable', detail: isDetector(ctx.role) ? 'shared library' : 'model' });
  for (const k of KEYWORDS) add({ label: k, type: 'keyword', boost: -1 });
  for (const g of STD_GLOBALS) add({ label: g, type: 'function', detail: 'Lua', boost: -1 });
  for (const lib of Object.keys(STD)) add({ label: lib, type: 'variable', detail: 'Lua', boost: -1 });
  for (const x of words) if (x !== w?.[0]) add({ label: x, type: 'text', boost: -2 });
  return { from: lineStart + (w ? w.index : before.length), options: opts };
}

/** A note on `word` for hovering over it; `member`: the table it was read from (`cutoff` for cutoff.before). */
export function describe(word: string, ctx: LuaContext, member?: string): { title: string; info: string } | null {
  if (member) {
    const ms = membersOf(member, ctx);
    const m = ms?.find((x) => x.label === word);
    return m && (m.info || m.detail) ? { title: `${member}.${word}${m.type === 'function' && m.detail?.startsWith('(') ? m.detail : ''}`, info: m.info ?? m.detail ?? '' } : null;
  }
  if (BODY_ARGS[ctx.role].includes(word)) return { title: word, info: ARG_INFO[word] };
  const e = [...apiOf(ctx.role), ...(ctx.role === 'model' ? MODEL_HOOKS : [])].find((x) => x.name === word);
  if (e) return { title: e.sig ?? e.name, info: e.info };
  const c = ctx.constants.find((x) => x.id === word);
  if (c) return { title: `${c.id} = ${c.value}${c.unit ? ' ' + c.unit : ''}`, info: c.description ?? 'A spec constant.' };
  if (ctx.defined.includes(word)) return { title: word, info: isDetector(ctx.role) ? 'Defined by the shared library.' : 'Defined by the model.' };
  return null;
}

/** A note on a channel id, for hovering over it in a string. */
export function describeChannel(id: string, ctx: LuaContext): { title: string; info: string } | null {
  const c = ctx.channels.find((x) => x.id === id);
  return c ? { title: `${c.id}${c.tag && c.tag !== c.id ? ` (${c.tag})` : ''}${c.unit ? ' · ' + c.unit : ''}`, info: c.name ?? '' } : null;
}

/** A problem to mark in the script: offsets into its text. */
export interface LuaDiagnostic {
  from: number;
  to: number;
  severity: 'error' | 'warning';
  message: string;
}

/** Offset of the start of 1-based line `n`, and its end. */
function lineSpan(text: string, n: number): [number, number] {
  let start = 0;
  for (let i = 1; i < n; i++) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) return [text.length, text.length];
    start = nl + 1;
  }
  const end = text.indexOf('\n', start);
  return [start, end < 0 ? text.length : end];
}

/**
 * Where to mark a syntax error as luaSyntaxError words it ("line 3: unexpected symbol near 'end'"):
 * the token it names, where that line has it just once (Lua gives no column), else the whole line.
 */
export function syntaxDiagnostic(err: string, text: string): LuaDiagnostic {
  const m = /^line (\d+): (.*)$/s.exec(err);
  if (!m) return { from: 0, to: Math.min(text.length, 1), severity: 'error', message: err };
  const [a, b] = lineSpan(text, Number(m[1]));
  const near = /near '(.*)'$/.exec(m[2]) ?? /near (<eof>)$/.exec(m[2]);
  let from = a;
  let to = b;
  if (near?.[1] === '<eof>') {
    // the end of the script: its last character
    const last = text.trimEnd().length;
    from = Math.max(0, last - 1);
    to = last;
  } else if (near) {
    // Lua gives no column: the token is marked only where the line has it once
    const ln = text.slice(a, b);
    const k = ln.indexOf(near[1]);
    if (k >= 0 && ln.indexOf(near[1], k + 1) < 0) {
      from = a + k;
      to = from + near[1].length;
    }
  }
  if (to <= from) to = Math.min(text.length, from + 1);
  return { from, to, severity: 'error', message: m[2] };
}

/** A warning at a luacheck place (1-based line, 1-based first and last column). */
export function placeDiagnostic(text: string, line: number, col: number, endCol: number, message: string): LuaDiagnostic {
  const [a, b] = lineSpan(text, line);
  const from = Math.min(b, a + col - 1);
  const to = Math.max(from + 1, Math.min(b, a + endCol));
  return { from, to: Math.min(to, text.length), severity: 'warning', message };
}

/**
 * Where a script's code is: per character, 0 in code, 1 in a string, 2 in a comment (long brackets
 * included). What is in a string or a comment is not a call.
 */
export function codeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let i = 0;
  const long = (at: number): number => {
    const m = /^\[(=*)\[/.exec(text.slice(at, at + 64));
    return m ? m[1].length : -1;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '-' && text[i + 1] === '-') {
      const lv = long(i + 2);
      const end = lv >= 0 ? text.indexOf(`]${'='.repeat(lv)}]`, i + 4 + lv) : text.indexOf('\n', i);
      const stop = end < 0 ? text.length : lv >= 0 ? end + lv + 2 : end;
      mask.fill(2, i, stop);
      i = stop;
    } else if (c === '[' && long(i) >= 0) {
      const lv = long(i);
      const end = text.indexOf(`]${'='.repeat(lv)}]`, i + 2 + lv);
      const stop = end < 0 ? text.length : end + lv + 2;
      mask.fill(1, i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      mask.fill(1, i, Math.min(text.length, j + 1));
      i = j + 1;
    } else i++;
  }
  return mask;
}

/** Lua's own libraries, which require also finds */
const LUA_REQUIRE = new Set(['string', 'table', 'math', 'utf8', 'coroutine', 'os', 'io', 'debug', 'package']);

/** `require 'x'` of a module the spec does not have, or that only the other side loads. */
export function unknownModules(text: string, ctx: LuaContext): LuaDiagnostic[] {
  const mask = codeMask(text);
  const out: LuaDiagnostic[] = [];
  for (const x of text.matchAll(/\brequire\s*\(?\s*(['"])([^'"\n]*)\1/g)) {
    if (mask[x.index!] !== 0) continue;
    const name = x[2];
    const at = x.index! + x[0].length - name.length - 1;
    if (LUA_REQUIRE.has(name) || ctx.modules?.includes(name)) continue;
    const message = ctx.otherModules?.includes(name)
      ? `the module "${name}" is loaded only for the ${isDetector(ctx.role) ? 'Game Master' : 'detector'}: set it to both`
      : `no module "${name}" in this spec`;
    out.push({ from: at, to: at + name.length, severity: 'warning', message });
  }
  return out;
}

/** Channel ids in quotes, passed to a function that takes one, that the spec does not have. */
export function unknownChannels(text: string, ctx: LuaContext): LuaDiagnostic[] {
  const takes = apiOf(ctx.role)
    .filter((e) => e.channel)
    .map((e) => e.name);
  if (!takes.length) return [];
  const members = isDetector(ctx.role) ? ['before', 'perDuty'] : [];
  const known = new Set(ctx.channels.map((c) => c.id));
  const re = new RegExp(`(?:\\b(${takes.join('|')})|[.:](${members.join('|') || '$^'}))\\s*\\(\\s*(['"])([^'"\\n]*)\\3`, 'g');
  const out: LuaDiagnostic[] = [];
  const mask = codeMask(text);
  for (const x of text.matchAll(re)) {
    const id = x[4];
    const at = x.index! + x[0].length - id.length - 1;
    if (mask[x.index!] !== 0 || mask[at - 2] !== 0) continue; // the name or the "(" is in a string or a comment
    if (!known.has(id)) out.push({ from: at, to: at + id.length, severity: 'warning', message: `no ${isDetector(ctx.role) ? 'channel' : 'sensor'} "${id}" in this spec` });
  }
  return out;
}

/** A one-character mark for each kind of symbol (the outline, the picker), and the kind's name. */
export const SYMBOL_MARK: Record<string, [string, string]> = {
  function: ['ƒ', 'function'],
  'local function': ['ƒ', 'local function'],
  method: ['ƒ', 'function in a table'],
  global: ['◆', 'global'],
  local: ['◇', 'local'],
  field: ['·', 'field'],
  script: ['▤', 'script'],
};
