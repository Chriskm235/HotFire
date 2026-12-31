/**
 * The failure library of an engine spec: structural checks, and the expansion of per-channel rules.
 *
 * The Lua in checks and tests is compiled by the detector's Lua host (src/hotfire/detect/lua-host.ts),
 * which reports syntax errors with the same rule names as these checks.
 */
import { ExprError, parse, references, typeOf } from './expr';
import { FAILURE_CATEGORIES, type CandidateDef, type EngineSpec, type FailuresDef, type RuleDef } from './types';

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * How the run log words a firing, the spec's own wording filled in with the defaults: the firing
 * command's tag with "on", "off" and "pulsing", and the first three headline channels quoted once it is steady.
 */
export function episodeWords(spec: EngineSpec): { on: string; off: string; pulsing: string; steady: string[] } {
  const id = spec.roles.firingCommand;
  const tag = [...spec.sensors, ...spec.derived].find((c) => c.id === id)?.tag ?? id;
  const ep = spec.failures?.episodes;
  return { on: ep?.on ?? `${tag} on`, off: ep?.off ?? `${tag} off`, pulsing: ep?.pulsing ?? `${tag} pulsing`, steady: ep?.steady ?? spec.headline.slice(0, 3) };
}

/** A rule as the detector runs it: one per channel of an `each` rule, placeholders filled in. */
export interface ExpandedRule {
  id: string;
  title: string;
  part?: string;
  channels: string[];
  /** Other channels its Lua reads. */
  needs: string[];
  /** The channel of an `each` rule (the Lua global `ch` while it runs). */
  ch?: string;
  sensor: boolean;
  persist: number;
  clear: number;
  hold: number;
  check: string;
  /** The per-sample trigger formula, placeholders filled in. */
  trigger?: string;
  candidates: CandidateDef[];
  /** Where it came from, for messages: "failures.rules[3] (pinned:{ch}) for PC". */
  where: string;
}

export interface ChannelInfo {
  tag: string;
  unit: string;
}

/** Fill "{ch}", "{tag}", "{unit}" and an each rule's own vars in. */
export function fillIn(text: string, ch: string | undefined, info: (id: string) => ChannelInfo | undefined, vars?: Record<string, string>): string {
  if (ch === undefined) return text;
  const c = info(ch);
  const all: Record<string, string> = { ...vars, ch, tag: c?.tag ?? ch, unit: c?.unit ?? '' };
  return text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k: string) => all[k] ?? m);
}

/** Every rule the detector runs, in order. `each` rules become one rule per channel. */
export function expandRules(def: FailuresDef, info: (id: string) => ChannelInfo | undefined): ExpandedRule[] {
  const out: ExpandedRule[] = [];
  def.rules.forEach((r: RuleDef, i) => {
    for (const ch of r.each ?? [undefined]) {
      const f = (t: string) => fillIn(t, ch, info, ch === undefined ? undefined : r.vars?.[ch]);
      out.push({
        id: f(r.id),
        title: f(r.title),
        ...(r.part ? { part: f(r.part) } : {}),
        channels: r.channels.map(f),
        needs: (r.needs ?? []).map(f),
        ...(ch !== undefined ? { ch } : {}),
        sensor: !!r.sensor,
        persist: r.persist ?? 0.2,
        clear: r.clear ?? 1,
        hold: r.hold ?? 0.5,
        check: r.check,
        ...(r.trigger !== undefined ? { trigger: f(r.trigger) } : {}),
        candidates: r.candidates.map((c) => ({ ...c, ...(c.on ? { on: f(c.on) } : {}), because: f(c.because) })),
        where: `failures.rules[${i}] (${r.id})${ch !== undefined ? ` for ${ch}` : ''}`,
      });
    }
  });
  return out;
}

/** Structural checks of the failure library (the Lua itself is compiled by the detector's host). */
export function validateFailures(input: unknown, channels: ReadonlySet<string>, parts: ReadonlySet<string> | null, err: (where: string, msg: string) => void, constants: ReadonlySet<string> = new Set()): void {
  if (!isObj(input)) return err('failures', 'must be an object with modes and rules');
  const f = input;
  if (f.library !== undefined && !isStr(f.library)) err('failures.library', 'must be Lua source text');
  for (const k of ['steadyAfter', 'settledAfter'] as const) if (f[k] !== undefined && !(isNum(f[k]) && f[k] >= 0)) err(`failures.${k}`, 'must be a number of seconds ≥ 0');
  if (f.episodes !== undefined) {
    const e = f.episodes;
    if (!isObj(e)) err('failures.episodes', 'must be an object');
    else {
      for (const k of ['on', 'off', 'pulsing'] as const) if (e[k] !== undefined && !isStr(e[k])) err(`failures.episodes.${k}`, 'must be text');
      if (e.steady !== undefined) {
        if (!(Array.isArray(e.steady) && e.steady.every(isStr))) err('failures.episodes.steady', 'must list channel ids');
        else for (const c of e.steady) if (!channels.has(c)) err('failures.episodes.steady', `no channel "${c}"`);
      }
    }
  }
  const modes = new Set<string>();
  const rawModes = Array.isArray(f.modes) ? f.modes : (err('failures.modes', 'must be a list'), []);
  rawModes.forEach((m: unknown, i) => {
    const at = `failures.modes[${i}]${isObj(m) && isStr(m.id) ? ` (${m.id})` : ''}`;
    if (!isObj(m)) return err(at, 'must be an object');
    if (!isStr(m.id) || !m.id) err(at, 'needs an id');
    else if (modes.has(m.id)) err(at, `duplicate failure mode id "${m.id}"`);
    else modes.add(m.id);
    if (!isStr(m.name) || !m.name) err(at, 'needs a name');
    if (!isStr(m.summary) || !m.summary) err(at, 'needs a summary: what it is and how it shows');
    if (m.category !== undefined && !(FAILURE_CATEGORIES as readonly string[]).includes(m.category as string)) err(at, `category must be one of ${FAILURE_CATEGORIES.join(', ')}`);
  });
  const ids = new Set<string>();
  let triggers = 0;
  const rawRules = Array.isArray(f.rules) ? f.rules : (err('failures.rules', 'must be a list'), []);
  rawRules.forEach((r: unknown, i) => {
    const at = `failures.rules[${i}]${isObj(r) && isStr(r.id) ? ` (${r.id})` : ''}`;
    if (!isObj(r)) return err(at, 'must be an object');
    const each = r.each;
    if (each !== undefined && !(Array.isArray(each) && each.length && each.every(isStr))) err(at, 'each must be a list of channel ids');
    const list: Array<string | undefined> = Array.isArray(each) ? (each as string[]) : [undefined];
    for (const c of list) if (c !== undefined && !channels.has(c)) err(at, `each: "${c}" is not a channel id`);
    const usesCh = (s: unknown) => isStr(s) && /\{(ch|tag|unit)\}/.test(s);
    const vars = r.vars;
    if (vars !== undefined) {
      if (each === undefined) err(at, 'vars needs an each list');
      if (!isObj(vars) || !Object.values(vars).every((v) => isObj(v) && Object.values(v).every(isStr))) err(at, 'vars must map each channel to an object of text values');
      else for (const c of list) if (c !== undefined && !isObj(vars[c])) err(at, `vars has nothing for "${c}"`);
    }
    /** A text with every placeholder filled, for each copy of the rule. */
    const filled = (s: string): string[] =>
      list.map((c) => (c === undefined ? s : s.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k: string) => (k === 'ch' ? c : k === 'tag' || k === 'unit' ? 'x' : ((isObj(vars) && isObj(vars[c]) ? (vars[c] as Record<string, string>)[k] : undefined) ?? m)))));
    if (!isStr(r.id) || !r.id) err(at, 'needs an id');
    else {
      if (each === undefined && usesCh(r.id)) err(at, 'the id uses {ch} but the rule has no each list');
      for (const c of list) {
        const id = c === undefined ? r.id : filled(r.id)[list.indexOf(c)];
        if (ids.has(id)) err(at, `duplicate rule id "${id}"${each !== undefined && !r.id.includes('{ch}') ? ' (an each rule needs {ch} in its id)' : ''}`);
        ids.add(id);
      }
    }
    if (!isStr(r.title) || !r.title) err(at, 'needs a title');
    if (r.part !== undefined) {
      if (!isStr(r.part)) err(at, 'part must be a part id');
      else if (parts !== null) for (const p of new Set(filled(r.part))) if (!parts.has(p)) err(at, `part ${JSON.stringify(p)} is not a part of the schematic`);
    }
    if (r.needs !== undefined) {
      if (!Array.isArray(r.needs) || !r.needs.every(isStr)) err(at, 'needs must list channel ids');
      else for (const c of r.needs as string[]) for (const x of new Set(filled(c))) if (!channels.has(x)) err(at, `needs: "${x}" is not a channel id`);
    }
    if (!Array.isArray(r.channels) || !r.channels.length || !r.channels.every(isStr)) err(at, 'channels must list at least one channel id');
    else
      for (const c of r.channels as string[]) {
        if (c.includes('{') && each === undefined) err(at, `channels: "${c}" uses {ch} but the rule has no each list`);
        else for (const x of new Set(filled(c))) if (!channels.has(x)) err(at, `channels: "${x}" is not a channel id`);
      }
    for (const k of ['persist', 'clear', 'hold'] as const) if (r[k] !== undefined && !(isNum(r[k]) && r[k] >= 0)) err(at, `${k} must be a number of seconds ≥ 0`);
    if (r.sensor !== undefined && typeof r.sensor !== 'boolean') err(at, 'sensor must be true or false');
    if (r.trigger !== undefined) {
      if (!isStr(r.trigger) || !r.trigger.trim()) err(at, 'trigger must be a formula that gives true or false');
      else if (each === undefined && usesCh(r.trigger)) err(at, 'the trigger uses {ch} but the rule has no each list');
      else
        for (const src of new Set(filled(r.trigger))) {
          try {
            const ast = parse(src);
            if (typeOf(ast) !== 'boolean') err(at, `trigger "${src}" must give true or false (a comparison)`);
            for (const x of references(ast)) if (!channels.has(x) && !constants.has(x)) err(at, `trigger "${src}" uses "${x}", which is not a channel or a constant`);
          } catch (e) {
            if (e instanceof ExprError) err(at, `trigger "${src}": ${e.message}${e.at ? ` (at character ${e.at + 1})` : ''}`);
            else throw e;
          }
        }
      triggers += list.length;
    }
    if (!isStr(r.check) || !r.check.trim()) err(at, 'needs a check (a Lua function body that returns a level)');
    if (!Array.isArray(r.candidates)) return err(at, 'candidates must be a list (it may be empty)');
    r.candidates.forEach((c: unknown, k) => {
      const cat = `${at}.candidates[${k}]`;
      if (!isObj(c)) return err(cat, 'must be an object');
      if (!isStr(c.mode) || !modes.has(c.mode)) err(cat, `mode ${JSON.stringify(c.mode)} is not a failure mode id`);
      if (!isStr(c.because) || !c.because) err(cat, 'needs a because: how this failure would cause the anomaly');
      if (c.on !== undefined) {
        if (!isStr(c.on)) err(cat, 'on must be a channel id');
        else if (c.on.includes('{') && each === undefined) err(cat, `on: "${c.on}" is not a channel id`);
        else for (const x of new Set(filled(c.on))) if (!channels.has(x)) err(cat, `on: "${x}" is not a channel id`);
      }
      if (c.test !== undefined && !isStr(c.test)) err(cat, 'test must be a Lua function body');
    });
  });
  if (triggers > MAX_TRIGGERS) err('failures.rules', `${triggers} triggers once each rule is expanded; at most ${MAX_TRIGGERS} are supported`);
}

/** The most per-sample triggers a library may have (each rule's copies counted): the GPU keeps a tally of each per workgroup. */
export const MAX_TRIGGERS = 1024;
