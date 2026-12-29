/**
 * The failure detector's Lua: one Lua 5.4 state (wasmoon, real Lua compiled to WebAssembly) holding
 * the prelude (prelude.lua), the spec's own library, and every rule's check and tests compiled to
 * functions. Each monitor window is one call into Lua that runs them all and returns flat results,
 * since a call across the JS/Lua boundary costs far more than the Lua it runs.
 */
import { LuaFactory, type LuaEngine } from 'wasmoon';
import type { ChannelSet } from '../../shared/spec/channel-set';
import { expandRules, type ExpandedRule } from '../../shared/spec/failures';
import type { FailuresDef } from '../../shared/spec/types';
import WASM_URL from 'wasmoon/dist/glue.wasm?url';
import PRELUDE from './prelude.lua?raw';

let factory: LuaFactory | null = null;
async function newEngine(): Promise<LuaEngine> {
  // the browser fetches the Lua WebAssembly from where Vite put it; Node (Vitest) reads it from the package
  factory ??= new LuaFactory(typeof document === 'undefined' ? undefined : WASM_URL);
  return factory.createEngine({ openStandardLibs: true, injectObjects: false, enableProxy: true, traceAllocations: false });
}

/** Stand state for one window, as the host tracks it from the firing command. */
export interface HostState {
  t: number;
  /** null without a firing command. */
  command: 'off' | 'on' | 'mixed' | null;
  onFor: number;
  offFor: number;
  sinceOn: number;
  cutoff: { ago: number; onFor: number } | null;
  pulsingSeconds: number | null;
  peak: { hz: number; amplitude: number } | null;
  firing: boolean;
  off: boolean;
}

export interface RuleResult {
  /** null: the check cannot be made now. */
  level: 0 | 1 | 2 | null;
  title: string | null;
  detail: string | null;
  /** Per candidate: 1 likely, −1 ruled out, 0 no verdict (or not run), with the reason. */
  tests: Array<{ verdict: -1 | 0 | 1; why: string }>;
}

export interface HostResult {
  rules: RuleResult[];
  /** Runtime errors in the spec's Lua this window. */
  errors: string[];
}

export class LuaHost {
  private constructor(
    private readonly lua: LuaEngine,
    readonly rules: ExpandedRule[],
    private readonly update: (packed: string) => string,
  ) {}

  /**
   * Load the prelude, the spec's library and its rules. Compile errors come back as messages naming
   * the rule (or "failures.library"), and no host: a detector with half its rules would mislead.
   */
  static async create(set: ChannelSet, def: FailuresDef): Promise<{ host: LuaHost | null; errors: string[] }> {
    const lua = await newEngine();
    const errors: string[] = [];
    try {
      lua.doStringSync(PRELUDE);
      const g = lua.global;
      const addCh = g.get('hf_channel') as (...a: unknown[]) => void;
      for (const c of set.channels) {
        const ef = c.expected.firing;
        const eo = c.expected.off;
        addCh(
          c.id, c.tag, c.unit, c.range?.lo ?? false, c.range?.hi ?? false,
          Number.isFinite(c.limits.lo) ? c.limits.lo : false, Number.isFinite(c.limits.hi) ? c.limits.hi : false,
          ef?.value ?? false, ef?.tolerance ?? false, eo?.value ?? false, eo?.tolerance ?? false, c.kind === 'sensor',
        );
      }
      if (set.firingCommand >= 0) (g.get('hf_command') as (id: string) => void)(set.channels[set.firingCommand].id);
      for (const [id, v] of set.constants) g.set(id, v);
      if (def.library?.trim()) {
        const load = lua.doStringSync(`return function(src) local f, e = load(src, '=failures.library', 't'); if not f then return e end; local ok, err = pcall(f); return ok and '' or tostring(err) end`) as (src: string) => string;
        const e = load(def.library);
        if (e) errors.push(e);
      }
      const info = (id: string) => {
        const k = set.index(id);
        return k < 0 ? undefined : { tag: set.channels[k].tag, unit: set.channels[k].unit };
      };
      const rules = expandRules(def, info);
      if (!errors.length) {
        const add = g.get('hf_rule') as (...a: unknown[]) => string;
        for (const r of rules) {
          const e = add(r.id, r.ch ?? false, r.check, r.where, r.candidates.map((c) => c.test ?? false), r.candidates.map((_, k) => `${r.where} candidates[${k}] test`), r.persist);
          if (e) errors.push(e);
        }
      }
      if (errors.length) {
        lua.global.close();
        return { host: null, errors };
      }
      return { host: new LuaHost(lua, rules, g.get('hf_update_packed') as LuaHost['update']), errors };
    } catch (e) {
      lua.global.close();
      return { host: null, errors: [...errors, e instanceof Error ? e.message : String(e)] };
    }
  }

  reset(): void {
    (this.lua.global.get('hf_reset') as () => void)();
  }

  /** Run every rule on one window. `stats`: mean, σ, min, max, n, exceedances per channel, flattened. */
  /** `since`: per rule, the data time its check started holding, or null. */
  run(st: HostState, stats: number[], open: Array<'open' | 'shut' | 'skip'>, since: Array<number | null>): HostResult {
    const cmd = st.command === null ? 0 : st.command === 'off' ? 1 : st.command === 'on' ? 2 : 3;
    const head = [st.t, cmd, st.onFor, st.offFor, st.sinceOn, st.cutoff?.ago ?? -1, st.cutoff?.onFor ?? 0, st.pulsingSeconds ?? -1, st.peak?.hz ?? -1, st.peak?.amplitude ?? 0, st.firing ? 1 : 0, st.off ? 1 : 0];
    // one string each way: see hf_update_packed in prelude.lua (String(x) gives back exactly the same double in Lua)
    const raw = this.update(`${head.join(',')}|${stats.join(',')}|${open.map((o) => (o === 'open' ? 1 : o === 'skip' ? 2 : 0)).join(',')}|${since.map((x) => x ?? -1).join(',')}`).split('\x1f');
    const text = (x: string) => (x === '' ? null : x);
    let i = 0;
    const nErr = Number(raw[i++]);
    const errors = raw.slice(1, 1 + nErr);
    i = 1 + nErr;
    const rules: RuleResult[] = [];
    for (let r = 0; r < this.rules.length; r++) {
      const lv = Number(raw[i++]);
      const title = text(raw[i++]);
      const detail = text(raw[i++]);
      const n = Number(raw[i++]);
      const tests: RuleResult['tests'] = [];
      for (let k = 0; k < n; k++) {
        const v = Number(raw[i++]) as -1 | 0 | 1;
        tests.push({ verdict: v, why: raw[i++] });
      }
      rules.push({ level: lv < 0 ? null : (lv as 0 | 1 | 2), title, detail, tests });
    }
    return { rules, errors };
  }

  close(): void {
    this.lua.global.close();
  }
}

/** Compile a failure library against a spec without running it: the compile errors, or none. */
export async function checkFailures(set: ChannelSet, def: FailuresDef): Promise<string[]> {
  const { host, errors } = await LuaHost.create(set, def);
  host?.close();
  return errors;
}
