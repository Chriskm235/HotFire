/**
 * The failure library of an engine spec: structural checks, and the expansion of per-channel rules.
 *
 * The Lua in checks and tests is compiled by the detector's Lua host (src/hotfire/detect/lua-host.ts),
 * which reports syntax errors with the same rule names as these checks.
 */
import { FAILURE_CATEGORIES, type CandidateDef, type FailuresDef, type RuleDef } from './types';

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** A rule as the detector runs it: one per channel of an `each` rule, placeholders filled in. */
export interface ExpandedRule {
  id: string;
  title: string;
  part?: string;
  channels: string[];
  /** The channel of an `each` rule (the Lua global `ch` while it runs). */
  ch?: string;
  sensor: boolean;
  persist: number;
  clear: number;
  hold: number;
  check: string;
  candidates: CandidateDef[];
  /** Where it came from, for messages: "failures.rules[3] (pinned:{ch}) for PC". */
  where: string;
}

export interface ChannelInfo {
  tag: string;
  unit: string;
}

/** Fill "{ch}", "{tag}" and "{unit}" in. */
export function fillIn(text: string, ch: string | undefined, info: (id: string) => ChannelInfo | undefined): string {
  if (ch === undefined) return text;
  const c = info(ch);
  return text.replace(/\{ch\}/g, ch).replace(/\{tag\}/g, c?.tag ?? ch).replace(/\{unit\}/g, c?.unit ?? '');
}

/** Every rule the detector runs, in order. `each` rules become one rule per channel. */
export function expandRules(def: FailuresDef, info: (id: string) => ChannelInfo | undefined): ExpandedRule[] {
  const out: ExpandedRule[] = [];
  def.rules.forEach((r: RuleDef, i) => {
    for (const ch of r.each ?? [undefined]) {
      const f = (t: string) => fillIn(t, ch, info);
      out.push({
        id: f(r.id),
        title: f(r.title),
        ...(r.part ? { part: r.part } : {}),
        channels: r.channels.map(f),
        ...(ch !== undefined ? { ch } : {}),
        sensor: !!r.sensor,
        persist: r.persist ?? 0.2,
        clear: r.clear ?? 1,
        hold: r.hold ?? 0.5,
        check: r.check,
        candidates: r.candidates.map((c) => ({ ...c, ...(c.on ? { on: f(c.on) } : {}), because: f(c.because) })),
        where: `failures.rules[${i}] (${r.id})${ch !== undefined ? ` for ${ch}` : ''}`,
      });
    }
  });
  return out;
}

/** Structural checks of the failure library (the Lua itself is compiled by the detector's host). */
export function validateFailures(input: unknown, channels: ReadonlySet<string>, parts: ReadonlySet<string> | null, err: (where: string, msg: string) => void): void {
  if (!isObj(input)) return err('failures', 'must be an object with modes and rules');
  const f = input;
  if (f.library !== undefined && !isStr(f.library)) err('failures.library', 'must be Lua source text');
  for (const k of ['steadyAfter', 'settledAfter'] as const) if (f[k] !== undefined && !(isNum(f[k]) && f[k] >= 0)) err(`failures.${k}`, 'must be a number of seconds ≥ 0');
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
  const rawRules = Array.isArray(f.rules) ? f.rules : (err('failures.rules', 'must be a list'), []);
  rawRules.forEach((r: unknown, i) => {
    const at = `failures.rules[${i}]${isObj(r) && isStr(r.id) ? ` (${r.id})` : ''}`;
    if (!isObj(r)) return err(at, 'must be an object');
    const each = r.each;
    if (each !== undefined && !(Array.isArray(each) && each.length && each.every(isStr))) err(at, 'each must be a list of channel ids');
    const list: Array<string | undefined> = Array.isArray(each) ? (each as string[]) : [undefined];
    for (const c of list) if (c !== undefined && !channels.has(c)) err(at, `each: "${c}" is not a channel id`);
    const usesCh = (s: unknown) => isStr(s) && /\{(ch|tag|unit)\}/.test(s);
    if (!isStr(r.id) || !r.id) err(at, 'needs an id');
    else {
      if (each === undefined && usesCh(r.id)) err(at, 'the id uses {ch} but the rule has no each list');
      for (const c of list) {
        const id = c === undefined ? r.id : r.id.replace(/\{ch\}/g, c);
        if (ids.has(id)) err(at, `duplicate rule id "${id}"${each !== undefined && !r.id.includes('{ch}') ? ' (an each rule needs {ch} in its id)' : ''}`);
        ids.add(id);
      }
    }
    if (!isStr(r.title) || !r.title) err(at, 'needs a title');
    if (r.part !== undefined && !(isStr(r.part) && (parts === null || parts.has(r.part)))) err(at, `part ${JSON.stringify(r.part)} is not a part of the schematic`);
    if (!Array.isArray(r.channels) || !r.channels.length || !r.channels.every(isStr)) err(at, 'channels must list at least one channel id');
    else
      for (const c of r.channels as string[]) {
        if (c.includes('{ch}') && each === undefined) err(at, `channels: "${c}" uses {ch} but the rule has no each list`);
        else if (!c.includes('{ch}') && !channels.has(c)) err(at, `channels: "${c}" is not a channel id`);
      }
    for (const k of ['persist', 'clear', 'hold'] as const) if (r[k] !== undefined && !(isNum(r[k]) && r[k] >= 0)) err(at, `${k} must be a number of seconds ≥ 0`);
    if (r.sensor !== undefined && typeof r.sensor !== 'boolean') err(at, 'sensor must be true or false');
    if (!isStr(r.check) || !r.check.trim()) err(at, 'needs a check (a Lua function body that returns a level)');
    if (!Array.isArray(r.candidates)) return err(at, 'candidates must be a list (it may be empty)');
    r.candidates.forEach((c: unknown, k) => {
      const cat = `${at}.candidates[${k}]`;
      if (!isObj(c)) return err(cat, 'must be an object');
      if (!isStr(c.mode) || !modes.has(c.mode)) err(cat, `mode ${JSON.stringify(c.mode)} is not a failure mode id`);
      if (!isStr(c.because) || !c.because) err(cat, 'needs a because: how this failure would cause the anomaly');
      if (c.on !== undefined) {
        if (!isStr(c.on)) err(cat, 'on must be a channel id');
        else if (c.on.includes('{ch}') ? each === undefined : !channels.has(c.on)) err(cat, `on: "${c.on}" is not a channel id`);
      }
      if (c.test !== undefined && !isStr(c.test)) err(cat, 'test must be a Lua function body');
    });
  });
}
