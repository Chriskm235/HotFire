/**
 * The failure detector for any engine: its rules and failure modes come from the spec's failure
 * library (EngineSpec.failures), its checks and tests are Lua run by the LuaHost, and this class
 * keeps the bookkeeping: a check must hold
 * `persist` seconds to open an anomaly and be clear `clear` seconds to close it, a candidate's verdict
 * changes once its evidence has held `hold` seconds, a ruled-out cause stays ruled out, and the one
 * cause left standing when every other is ruled out becomes likely. A rule's per-sample trigger
 * (counted on the GPU) times its anomaly: while the trigger is holding, a check that holds opens the
 * anomaly at once (no persist time), starting at the first sample of the trigger's current run.
 * The check still judges: one that returns 0 opens nothing, whatever the trigger says.
 *
 * It reads the active spec's channels in their own order, so no re-indexing is needed.
 */
import type { ChannelSet } from '../../shared/spec/channel-set';
import { episodeWords, type ExpandedRule } from '../../shared/spec/failures';
import { homeOf } from '../../shared/spec/schematic';
import type { FailureModeDef } from '../../shared/spec/types';
import type { Anomaly, DetectorEvent, MonitorInput, Severity } from './detector';
import { LuaHost, type HostState, type RuleResult } from './lua-host';

/** What main.ts needs of a detector. */
export interface Detector {
  readonly anomalies: Anomaly[];
  readonly open: Anomaly[];
  activeAt(s: number): Anomaly[];
  update(input: MonitorInput): DetectorEvent[];
  reset(): void;
}

/** For a spec with no failure library (or one with errors): it never reports anything. */
export const NO_DETECTOR: Detector = { anomalies: [], open: [], activeAt: () => [], update: () => [], reset: () => {} };

interface RuleState {
  rule: ExpandedRule;
  channels: number[];
  /** Every channel it reads: its own and the ones it needs. */
  reads: number[];
  comp: string;
  since: number | null;
  clearSince: number | null;
  /** The first sample of the trigger's current run: readouts in a row that each had a hit (null: not holding) */
  trip: number | null;
  anomaly: Anomaly | null;
  pending: Map<number, { verdict: 'likely' | 'ruled-out'; since: number; why: string }>;
}

/** Seconds the command must stay off to end a firing episode (a pulse train's gaps are shorter). */
const EPISODE_GAP_S = 0.3;
const MAX_ANOMALIES = 2000;
/** Data times are sample counts ÷ rate: 2.3 − 2.1 is 0.19999…, so a 0.2 s hold compares with a little slack. */
const EPS = 1e-6;
/** The same script error is logged once a minute of data at most. */
const ERROR_REPEAT_S = 60;

export class SpecDetector implements Detector {
  readonly anomalies: Anomaly[] = [];
  private states: RuleState[];
  private nextId = 1;
  private lastEnd = -1;
  private rate = 1;
  private cmd: 'off' | 'on' | 'mixed' = 'off';
  private onSince: number | null = null;
  private offSince: number | null = 0;
  private lastOnStart = -Infinity;
  private cutoff: { t: number; onFor: number } | null = null;
  private episode: { start: number; lastOn: number; peak: number; steadyLogged: boolean; pulsingLogged: boolean; duty: number; windows: number } | null = null;
  private errorsSeen = new Map<string, number>();
  private readonly modes: Map<string, FailureModeDef>;
  private readonly steadyAfter: number;
  private readonly settledAfter: number;

  private constructor(private readonly set: ChannelSet, private readonly host: LuaHost) {
    const def = set.spec.failures!;
    this.modes = new Map(def.modes.map((m) => [m.id, m]));
    this.steadyAfter = def.steadyAfter ?? 0.5;
    this.settledAfter = def.settledAfter ?? 1;
    const sch = set.spec.schematic;
    this.states = host.rules.map((rule) => ({
      rule,
      channels: rule.channels.map((id) => set.index(id)),
      reads: [...rule.channels, ...rule.needs].map((id) => set.index(id)),
      comp: rule.part ?? (sch ? (homeOf(sch, rule.channels[0]) ?? '') : ''),
      since: null,
      clearSince: null,
      trip: null,
      anomaly: null,
      pending: new Map(),
    }));
  }

  /** Build the detector for a spec with a failure library: the detector, or the Lua's compile errors. */
  static async create(set: ChannelSet): Promise<{ detector: SpecDetector | null; errors: string[] }> {
    if (!set.spec.failures) return { detector: null, errors: ['the spec has no failure library'] };
    const { host, errors } = await LuaHost.create(set, set.spec.failures);
    return { detector: host ? new SpecDetector(set, host) : null, errors };
  }

  get open(): Anomaly[] {
    return this.anomalies.filter((a) => a.end === null);
  }

  activeAt(s: number): Anomaly[] {
    return this.anomalies.filter((a) => a.start <= s && (a.end === null || s < a.end));
  }

  /** Every rule, for documentation and tests. */
  get rules(): ExpandedRule[] {
    return this.host.rules;
  }

  reset(): void {
    for (const st of this.states) Object.assign(st, { since: null, clearSince: null, trip: null, anomaly: null, pending: new Map() });
    this.anomalies.length = 0;
    this.lastEnd = -1;
    this.cmd = 'off';
    this.onSince = null;
    this.offSince = 0;
    this.lastOnStart = -Infinity;
    this.cutoff = null;
    this.episode = null;
    this.errorsSeen.clear();
    this.host.reset();
  }

  update(input: MonitorInput): DetectorEvent[] {
    if (input.end <= this.lastEnd) return [];
    this.lastEnd = input.end;
    const events: DetectorEvent[] = [];
    const rate = (this.rate = input.sampleRate);
    const at = input.end;
    const t = at / rate;
    const s = input.stats;
    const ci = this.set.firingCommand;
    const v: 'off' | 'on' | 'mixed' | null = ci < 0 ? null : s[ci].min > 0.5 ? 'on' : s[ci].max < 0.5 ? 'off' : 'mixed';
    if (v) this.track(v, input, t, at, events);
    const onFor = this.onSince !== null ? t - this.onSince : 0;
    const offFor = this.offSince !== null ? t - this.offSince : 0;
    const firing = v === 'on' && onFor >= this.steadyAfter;
    const off = v === 'off' && offFor >= this.settledAfter;
    const st: HostState = {
      t,
      command: v,
      onFor,
      offFor,
      sinceOn: t - this.lastOnStart,
      cutoff: this.cutoff && v === 'off' ? { ago: t - this.cutoff.t, onFor: this.cutoff.onFor } : null,
      pulsingSeconds: this.episode?.pulsingLogged ? t - this.episode.start / rate : null,
      peak: input.peak,
      firing,
      off,
    };
    const flat: number[] = new Array(s.length * 6);
    s.forEach((w, k) => {
      flat[k * 6] = w.mean;
      flat[k * 6 + 1] = w.std;
      flat[k * 6 + 2] = w.min;
      flat[k * 6 + 3] = w.max;
      flat[k * 6 + 4] = w.n;
      flat[k * 6 + 5] = w.exceedances;
    });
    const gone = input.absent;
    const flags = this.states.map((x, i) => (gone && x.reads.some((ch) => gone.has(ch)) ? 'skip' : x.anomaly ? 'open' : input.triggers?.has(i) ? 'trip' : 'shut') as 'open' | 'shut' | 'skip' | 'trip');
    const res = this.host.run(st, flat, flags, this.states.map((x) => x.since));
    for (const e of res.errors) {
      const last = this.errorsSeen.get(e);
      if (last !== undefined && t - last < ERROR_REPEAT_S) continue;
      this.errorsSeen.set(e, t);
      events.push({ type: 'script-error', at, text: e });
    }
    const settled = firing || off || v === null;
    this.states.forEach((x, i) => {
      if (flags[i] !== 'skip') this.step(x, res.rules[i], t, at, settled, events, input.triggers?.get(i));
    });
    return events;
  }

  private track(v: 'off' | 'on' | 'mixed', input: MonitorInput, t: number, at: number, events: DetectorEvent[]): void {
    const s = input.stats;
    const ci = this.set.firingCommand;
    const was = this.cmd;
    if (was === 'on' && v !== 'on' && this.onSince !== null) {
      // the window holds the last of the run then the command off: the on share of it says when it dropped
      const w = s[ci].n / this.rate;
      const cut = v === 'mixed' ? t - w + s[ci].mean * w : t - w;
      this.cutoff = { t: cut, onFor: cut - (this.onSince - w) };
    } else if (v !== 'off' && was === 'off') this.cutoff = null;
    if (v !== was) {
      if (v !== 'off' && was === 'off') this.lastOnStart = t - 0.05;
      this.onSince = v === 'on' ? (was === 'mixed' ? t - 0.05 : t) : null;
      this.offSince = v === 'off' ? (was === 'mixed' ? t - 0.05 : t) : null;
      this.cmd = v;
    }
    const head = this.set.headline.length ? this.set.headline : [];
    const hp = head[0] ?? -1;
    if (v !== 'off') {
      this.episode ??= { start: Math.max(0, at - Math.round(0.1 * this.rate)), lastOn: at, peak: -Infinity, steadyLogged: false, pulsingLogged: false, duty: 0, windows: 0 };
      this.episode.lastOn = at;
    }
    const f = this.episode;
    if (!f) return;
    const words = episodeWords(this.set.spec);
    const onText = words.on;
    const offText = words.off;
    if (hp >= 0) f.peak = Math.max(f.peak, s[hp].max);
    if (v !== 'off') {
      f.duty += s[ci].mean;
      f.windows++;
    }
    const onFor = this.onSince !== null ? t - this.onSince : 0;
    if (!f.steadyLogged && v === 'on' && onFor >= this.steadyAfter) {
      f.steadyLogged = true;
      events.push({ type: 'milestone', at: f.start, text: `${onText}: firing` });
      const quote = words.steady.map((id) => this.set.index(id)).filter((k) => k >= 0);
      const read = quote.map((k) => {
        const c = this.set.channels[k];
        return `${c.tag} ${s[k].mean.toFixed(c.decimals)}${c.unit ? ' ' + c.unit : ''}`;
      });
      events.push({ type: 'milestone', at, text: `Steady firing${read.length ? ': ' + read.join(', ') : ''}` });
    }
    if (!f.steadyLogged && !f.pulsingLogged && v !== 'on' && (at - f.start) / this.rate >= 2 * this.steadyAfter) {
      f.pulsingLogged = true;
      events.push({ type: 'milestone', at: f.start, text: words.pulsing });
    }
    if (v === 'off' && this.offSince !== null && t - this.offSince >= EPISODE_GAP_S) {
      const dur = (f.lastOn - f.start) / this.rate;
      const pc = hp >= 0 ? this.set.channels[hp] : null;
      const peak = pc && Number.isFinite(f.peak) ? `, peak ${pc.tag} ${f.peak.toFixed(pc.decimals)}${pc.unit ? ' ' + pc.unit : ''}` : '';
      const text = f.steadyLogged
        ? `${offText}: firing lasted ${dur.toFixed(2)} s${peak}`
        : dur < this.steadyAfter + 0.1
          ? `Short firing: ${dur.toFixed(2)} s${peak}`
          : `Pulsed firing: ${dur.toFixed(2)} s at about ${Math.round((100 * f.duty) / Math.max(1, f.windows))} % duty${peak}`;
      events.push({ type: 'milestone', at: f.steadyLogged ? f.lastOn : f.start, text });
      this.episode = null;
    }
  }

  private step(st: RuleState, r: RuleResult, t: number, at: number, settled: boolean, events: DetectorEvent[], hit?: { first: number; last: number; count: number }): void {
    const rule = st.rule;
    // the trigger's run of hits goes on while each readout has one
    if (rule.trigger !== undefined) st.trip = hit ? (st.trip ?? hit.first) : null;
    const level = r.level;
    if (level === null) {
      // the check cannot be made in this state: the anomaly stays as it is, but its causes are still weighed once settled
      if (st.anomaly && settled) this.judge(st, r, t, at, events, null);
      return;
    }
    if (level > 0) {
      st.clearSince = null;
      st.since ??= t;
      const sev: Severity = level === 2 ? 'error' : 'warning';
      // a check that holds while its trigger does opens at once, timed to the trigger's first sample
      const trip = st.trip;
      if (!st.anomaly && (trip !== null || t - st.since >= rule.persist - EPS)) {
        const a: Anomaly = {
          id: this.nextId++,
          rule: rule.id,
          title: r.title ?? rule.title,
          detail: r.detail ?? '',
          severity: sev,
          worst: sev,
          comp: st.comp,
          channels: st.channels,
          channelIds: rule.channels,
          tags: st.channels.map((k) => this.set.channels[k].tag),
          start: trip !== null ? Math.min(trip, Math.round(st.since * this.rate)) : Math.max(0, Math.round(st.since * this.rate)),
          lastSeen: at,
          end: null,
          candidates: rule.candidates.map((d) => {
            const m = this.modes.get(d.mode);
            const on = d.on !== undefined ? this.set.index(d.on) : -1;
            return {
              mode: d.mode, name: m?.name ?? d.mode, summary: m?.summary ?? '',
              ...(on >= 0 ? { on, onTag: this.set.channels[on].tag } : {}),
              because: d.because, verdict: 'possible' as const, why: '', at,
            };
          }),
        };
        st.anomaly = a;
        st.pending.clear();
        this.anomalies.push(a);
        if (this.anomalies.length > MAX_ANOMALIES) {
          const i = this.anomalies.findIndex((x) => x.end !== null);
          if (i >= 0) this.anomalies.splice(i, 1);
        }
        events.push({ type: 'opened', at: a.start, anomaly: a });
      }
      const a = st.anomaly;
      if (a) {
        a.lastSeen = at;
        if (r.title) a.title = r.title;
        if (r.detail) a.detail = r.detail;
        if (sev === 'error' && a.worst === 'warning') {
          a.worst = 'error';
          events.push({ type: 'escalated', at, anomaly: a });
        }
        a.severity = sev;
      }
    } else {
      st.since = null;
      if (st.anomaly) {
        st.clearSince ??= t;
        if (t - st.clearSince >= rule.clear - EPS) {
          const a = st.anomaly;
          a.end = at;
          st.anomaly = null;
          events.push({ type: 'cleared', at, anomaly: a });
        }
      }
    }
    if (st.anomaly) this.judge(st, r, t, at, events, level > 0);
  }

  private judge(st: RuleState, r: RuleResult, t: number, at: number, events: DetectorEvent[], now: boolean | null): void {
    const a = st.anomaly!;
    if (now !== false)
      st.rule.candidates.forEach((def, i) => {
        const cand = a.candidates[i];
        if (cand.verdict === 'ruled-out' || !def.test) return;
        const got = r.tests[i];
        const res = got && got.verdict !== 0 ? { verdict: got.verdict === 1 ? ('likely' as const) : ('ruled-out' as const), why: got.why } : null;
        if (!res || res.verdict === cand.verdict) {
          st.pending.delete(i);
          if (res) cand.why = res.why;
          return;
        }
        const hold = st.rule.hold;
        const p = st.pending.get(i);
        if (hold > 0 && (!p || p.verdict !== res.verdict)) {
          st.pending.set(i, { verdict: res.verdict, since: t, why: res.why });
          return;
        }
        if (p && t - p.since < hold - EPS) {
          p.why = res.why;
          return;
        }
        st.pending.delete(i);
        cand.verdict = res.verdict;
        cand.why = res.why;
        cand.at = at;
        events.push({ type: res.verdict, at, anomaly: a, candidate: cand });
      });
    const left = a.candidates.filter((x) => x.verdict !== 'ruled-out');
    if (a.candidates.length > 1 && left.length === 1 && left[0].verdict === 'possible') {
      Object.assign(left[0], { verdict: 'likely', why: 'every other cause has been ruled out', at });
      events.push({ type: 'likely', at, anomaly: a, candidate: left[0] });
    }
  }
}
