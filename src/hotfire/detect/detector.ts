/**
 * Failure detection: anomalies in the live data, and the failures that could explain them.
 *
 * Input: the GPU's statistics of the newest 100 ms of every channel (the engine's monitor
 * window, taken at the live end whatever the timeline shows), about once a frame. The
 * detector compares those numbers with what a healthy stand does (expectations.ts) and
 * with each other: a sensor reading something it should not (pinned to a rail, frozen,
 * glitching, noisy), or the physics disagreeing (chamber pressure too low for the metered
 * flow, flow with the valve shut, thrust that does not match Pc, ...).
 *
 * Each anomaly lists the failures from HotFire's own catalogue (failure-modes.ts) that
 * could cause it, with a test for each that can rule it out, or mark it likely, from
 * evidence in the other channels. The tests keep running while the anomaly is open,
 * so as the stand changes state (a firing starts, the valve shuts) causes get
 * eliminated. HotFire never learns which fault a source is simulating.
 *
 * No signal processing happens here: every number comes from the GPU. The detector
 * only compares them (and takes the difference of two GPU means to get a slope).
 */
import { BIPROP, CH, CHANNELS, NUM_RAW } from '../../shared/channels';
import { NOMINAL } from '../../shared/operating-point';
import { FAILURE_MODES, type FailureModeId } from '../failure-modes';
import type { WindowStats } from '../gpu/kernels/finalize';
import {
  BANDS, COUPLED, KNOWN_RESONANCES_HZ, MAINS_HZ, NOMINAL_FLOW, NOMINAL_OF, RAILS, SETTLED_AFTER_S, STEADY_AFTER_S,
  TANK, THRUST_PER_PSIA, TYPICAL_SIGMA,
} from './expectations';

/** A part of the example biprop's schematic (the detector is written for that engine). */
export type ComponentId = string;

export type Severity = 'warning' | 'error';
export type Verdict = 'likely' | 'possible' | 'ruled-out';

export interface Candidate {
  /** Failure mode id (the spec's, or HotFire's built-in catalogue's). */
  mode: string;
  /** Its name and summary, for display. */
  name: string;
  summary: string;
  /** For a sensor fault: the channel it would be on (index, and its tag). */
  on?: number;
  onTag?: string;
  /** How this failure would cause the anomaly. */
  because: string;
  verdict: Verdict;
  /** The evidence behind the verdict ('' while merely possible). */
  why: string;
  /** Stream sample at which the verdict was reached. */
  at: number;
}

export interface Anomaly {
  id: number;
  rule: string;
  title: string;
  /** Live numbers behind it, e.g. "Pc 98.1 psia; 151 g/s metered → 125 psia expected". */
  detail: string;
  severity: Severity;
  /** Worst severity reached. */
  worst: Severity;
  /** Part of the stand it shows on, and the channels involved (the first is the main one). */
  comp: ComponentId;
  channels: number[];
  /** The same channels by id and by tag, for display and for finding them in the active spec. */
  channelIds: string[];
  tags: string[];
  /** Stream samples: first seen, last seen anomalous, and cleared (null while open). */
  start: number;
  lastSeen: number;
  end: number | null;
  candidates: Candidate[];
}

export type DetectorEvent =
  | { type: 'opened' | 'escalated' | 'cleared'; at: number; anomaly: Anomaly }
  | { type: 'ruled-out' | 'likely'; at: number; anomaly: Anomaly; candidate: Candidate }
  | { type: 'milestone'; at: number; text: string }
  /** The spec's Lua failed at run time (the rule is skipped for that window). */
  | { type: 'script-error'; at: number; text: string };

/** What the detector reads each update: the GPU monitor window at the live end. */
export interface MonitorInput {
  /** Stream sample just after the window. */
  end: number;
  sampleRate: number;
  stats: WindowStats[];
  /** ACC-X spectrum peak of the newest 4096 samples, when the view was live; else null. */
  peak: { hz: number; amplitude: number } | null;
  /** Channels the source does not send: rules that read them are skipped. */
  absent?: ReadonlySet<number>;
}

/** Channels the process rules read between them: without any of these, they are not run. */
const PROCESS_INPUTS = [CH.PC, CH.MDOT_OX, CH.MDOT_FU, CH.VALVE, CH.THRUST, CH.P_CELL, CH.PTANK_OX, CH.PTANK_FU, CH.T_WALL];

/** Everything a rule can look at, for one update. */
export interface Ctx {
  at: number;
  t: number;
  s: WindowStats[];
  m: (ch: number) => number;
  sd: (ch: number) => number;
  valve: 'open' | 'closed' | 'mixed';
  /** Seconds the valve has been continuously open / shut (0 if not). */
  openFor: number;
  closedFor: number;
  /** Seconds since the valve last started to open (Infinity before the first opening). */
  sinceOpen: number;
  /**
   * The last cutoff after the valve had been open for at least one whole window, while the valve stays shut:
   * seconds since the command went to 0 (exact, from the valve channel's mean in the window that saw it),
   * the Pc of the last fully open window, and how long the valve had been open.
   */
  cutoff: { ago: number; pcBefore: number; openLen: number } | null;
  /**
   * While the valve is pulsing: seconds into the pulse train, and Pc and each side's metered flow per unit of valve
   * duty over the last 2 s (GPU means summed; null before any duty). A lag in the valve or the chamber spreads a pulse
   * out but keeps its area, so these are what a fully open valve would give, whatever the pulses look like.
   */
  pulsing: { seconds: number; pcPerDuty: number | null; flowPerDuty: [number, number] | null } | null;
  /** Highest GPU maximum of a channel over the last `overS` seconds of windows. */
  recentMax: (ch: number, overS: number) => number;
  /** One side's flow with the valve fully open at its tank pressure: nominal × √((PT − Pc nominal) / (PT firing − Pc nominal)). */
  flowFull: (side: 0 | 1) => number;
  /** Chamber pressure with the valve fully open at these tank pressures: nominal × the tanks' √ΔP flow. */
  pcFull: () => number;
  firing: boolean;
  off: boolean;
  peak: MonitorInput['peak'];
  /** Change per second of a channel's GPU mean over the last `overS` seconds (null until there is that much history). */
  slope: (ch: number, overS?: number) => number | null;
  /** The channel's GPU mean about `ago` seconds earlier (null if there is no history that far back). */
  past: (ch: number, ago: number) => number | null;
  /** σ the channel would show from its own trend alone within the 100 ms window. */
  rampSigma: (ch: number) => number;
  /** Typical σ for the current state, or null when not judged. */
  typical: (ch: number) => number | null;
  /** Chamber pressure the metered flow should give (c* constant), psia. */
  pcExpected: () => number;
  /** Measured Pc ÷ expected (1 = consistent), or null when too little flow to judge. */
  pcRatio: () => number | null;
  /** Measured thrust ÷ (thrust per psia × Pc), or null when Pc is too low to judge. */
  thrustRatio: () => number | null;
  /** Flow one side should have for its tank pressure: nominal × √((PT − Pc) / (PT_firing − Pc_nominal)). */
  flowForTank: (side: 0 | 1) => number;
  /** True when the channel's σ is more than k × its typical σ (plus its ramp). */
  noisy: (ch: number, k?: number) => boolean;
  /** Whether a rule's anomaly is open right now. */
  isOpen: (rule: string) => boolean;
}

interface Check {
  level: 0 | 1 | 2;
  title?: string;
  detail?: string;
}

/**
 * A candidate's evidence test. `now`: whether the anomaly itself shows in this window (true), is gone
 * (false), or cannot be judged in the stand's current state (null). Evidence from other channels counts
 * in any state; evidence about the anomaly ("seen with the engine off") only while it shows.
 */
type Test = (c: Ctx, now: boolean | null) => { verdict: 'likely' | 'ruled-out'; why: string } | null;
interface CandidateDef {
  mode: FailureModeId;
  on?: number;
  because: string;
  test?: Test;
}

interface Rule {
  id: string;
  title: string;
  comp: ComponentId;
  channels: number[];
  /** A rule about one sensor's own reading (it needs only that channel). */
  sensor?: boolean;
  /** Seconds a rule must hold before an anomaly opens, and be clear before it closes. */
  persistS?: number;
  clearS?: number;
  /** Seconds a candidate's evidence must hold before its verdict changes (default VERDICT_HOLD_S). */
  holdS?: number;
  /** null: the check cannot be made in the stand's current state (an open anomaly stays as it is). */
  eval: (c: Ctx) => Check | null;
  candidates: CandidateDef[];
}

/** Seconds a candidate's evidence must hold before its verdict changes. */
const VERDICT_HOLD_S = 0.5;
/** Seconds the valve must stay shut to end a firing episode (a pulse train's gaps are shorter). */
const EPISODE_GAP_S = 0.3;
const HISTORY_S = 3;
/** Length of the GPU monitor window the detector reads (the engine's MONITOR_SECONDS), s. */
const MONITOR_WINDOW_S = 0.1;

const tag = (ch: number) => CHANNELS[ch].tag;
const unit = (ch: number) => CHANNELS[ch].unit;
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '—');
const pct = (r: number) => `${Math.round(r * 100)} %`;
/** The part a channel's sensor is drawn on. */
export function compOf(ch: number): ComponentId {
  if (ch === CH.VALVE) return 'valve';
  const id = CHANNELS[ch].id;
  const m = BIPROP.spec.schematic?.sensors.find((k) => k.sensor === id || k.also === id);
  return (m && (BIPROP.spec.schematic!.parts.find((p) => p.id === m.part)?.partOf ?? m.part)) ?? 'daq';
}
const SIDES = [
  { side: 0 as const, name: 'Ox', fm: CH.MDOT_OX, pt: CH.PTANK_OX, pinj: CH.PINJ_OX, nominal: NOMINAL.ox_gps, feed: 'feed-ox' as ComponentId, tank: 'tank-ox' as ComponentId },
  { side: 1 as const, name: 'Fuel', fm: CH.MDOT_FU, pt: CH.PTANK_FU, pinj: CH.PINJ_FU, nominal: NOMINAL.fu_gps, feed: 'feed-fu' as ComponentId, tank: 'tank-fu' as ComponentId },
];

// ── evidence tests shared by several rules ───────────────────────────────────

const out = (why: string) => ({ verdict: 'ruled-out' as const, why });
const likely = (why: string) => ({ verdict: 'likely' as const, why });

/** A channel's reading is real if an independent channel moved with it. */
const sensorFaultsOn = (ch: number, real: (c: Ctx) => string | null, suspect?: (c: Ctx) => string | null): CandidateDef[] => [
  {
    mode: 'sensor-bias',
    on: ch,
    because: `wrong calibration coefficients on ${tag(ch)} make it read steadily wrong`,
    test: (c) => { const r = real(c); if (r) return out(r); const s = suspect?.(c); return s ? likely(s) : null; },
  },
  {
    mode: 'sensor-drift',
    on: ch,
    because: `${tag(ch)} creeping away from the truth would read wrong while the physics is fine`,
    test: (c) => { const r = real(c); if (r) return out(r); const s = suspect?.(c); return s ? likely(s) : null; },
  },
];

/** Valve shut and nothing burning (a valve that fails to close keeps the engine lit after cutoff). */
const quiet = (c: Ctx) => c.off && c.m(CH.PC) < 5;
const engineOffRulesOut = (what: string): Test => (c, now) => (now && quiet(c) ? out(`seen with the engine off for ${f1(c.closedFor)} s: ${what} needs combustion`) : null);

/** Is a spectrum peak at mains hum (50/60 Hz or their low harmonics)? */
const isMains = (hz: number) => MAINS_HZ.some((f) => [1, 2, 3, 5].some((k) => Math.abs(hz - f * k) < 4));
const isResonance = (hz: number) => KNOWN_RESONANCES_HZ.some((f) => Math.abs(hz - f) < 0.03 * f);
/** Cavitation crackle: the vibration peak sits in the 5–6 kHz band while Pc stays steady (an acoustic mode shakes Pc too). */
const crackle = (c: Ctx) => !!c.peak && c.peak.hz >= 5000 && c.peak.hz <= 6000 && !c.noisy(CH.PC, 3);

// ── the rules ────────────────────────────────────────────────────────────────

function sensorRules(ch: number): Rule[] {
  const rail = RAILS[ch];
  const tol = 0.001 * rail.span;
  const comp = compOf(ch);
  /**
   * Is a reading at the bottom of the range normal here? In the vacuum cell, Pc and the injector
   * pressures read 0 psia with the engine off, and the window still holds some of those samples
   * just after the valve opens.
   */
  const lowRailNormal = (c: Ctx) => (ch === CH.PC || ch === CH.PINJ_OX || ch === CH.PINJ_FU) && !(c.valve === 'open' && c.openFor >= 0.2);
  const atHi = (c: Ctx) => c.s[ch].max >= rail.hi - tol;
  const atLo = (c: Ctx) => c.s[ch].min <= rail.lo + tol && !lowRailNormal(c);
  const pinned = (c: Ctx): 'hi' | 'lo' | null => (c.s[ch].min >= rail.hi - tol ? 'hi' : c.s[ch].max <= rail.lo + tol && !lowRailNormal(c) ? 'lo' : null);
  const atRail = (v: number, c: Ctx) => Math.abs(v - (pinned(c) === 'lo' ? rail.lo : rail.hi)) <= tol;
  const railName = (w: 'hi' | 'lo') => (w === 'hi' ? `full scale (${f1(rail.hi)} ${unit(ch)})` : `zero (${f1(rail.lo)} ${unit(ch)})`);
  const rules: Rule[] = [
    {
      id: `pinned:${ch}`,
      title: `${tag(ch)} pinned at the end of its range`,
      comp,
      channels: [ch],
      persistS: 0.1,
      eval: (c) => {
        const p = pinned(c);
        return p ? { level: 2, title: `${tag(ch)} pinned at ${railName(p)}`, detail: `flat at the rail, σ ${c.sd(ch).toPrecision(2)}` } : { level: 0 };
      },
      candidates: [
        {
          mode: 'sensor-open',
          because: 'a broken wire or failed transducer pins a channel to one end of its ADC range',
          test: (c) => {
            const p = pinState(c);
            if (p.climbing) {
              return out(`it climbed into the end of its range (from ${f1(p.before!)} ${unit(ch)}): a real reading past the end of the range, not a broken wire`);
            }
            if (p.before !== null && atRail(p.before, c)) return null; // it never left the rail: as likely frozen there
            return likely(p.before !== null ? `jumped from ${f1(p.before)} ${unit(ch)} straight to the rail and stays flat` : 'flat at the end of the range with no noise');
          },
        },
        {
          mode: 'sensor-stuck',
          because: 'a frozen channel keeps the reading it had when it froze, which can be a rail',
          test: (c) => {
            const p = pinState(c);
            if (p.before === null) return null;
            return atRail(p.before, c) ? likely(`it has read ${f1(p.before)} ${unit(ch)} since before the engine changed state`) : out(`it jumped from ${f1(p.before)} ${unit(ch)} to the rail: a frozen channel holds its last value`);
          },
        },
        {
          mode: 'sensor-intermittent',
          because: 'a loose connector that has lost contact reads at a rail until it makes contact again',
          test: (c) => { const p = pinState(c); return p.for >= 3 ? out(`pinned for ${f1(p.for)} s without recovering`) : null; },
        },
      ],
    },
    {
      id: `glitch:${ch}`,
      title: `${tag(ch)} spikes to the end of its range`,
      comp,
      channels: [ch],
      persistS: 0,
      clearS: 3,
      eval: (c) => {
        if (pinned(c)) return null;
        const far = (r: number) => Math.abs(c.m(ch) - r) > 0.1 * rail.span; // a reading that lives near the rail can touch it for real
        const hi = atHi(c) && far(rail.hi);
        const lo = atLo(c) && far(rail.lo);
        return hi || lo ? { level: 1, title: `${tag(ch)} spikes to ${hi ? 'full scale' : 'zero'} and back`, detail: `min ${f1(c.s[ch].min)}, max ${f1(c.s[ch].max)}, mean ${f1(c.m(ch))} ${unit(ch)}` } : { level: 0 };
      },
      candidates: [
        { mode: 'sensor-intermittent', because: 'a loose connector makes and breaks contact, so the channel glitches to a rail for a few milliseconds', test: () => likely('brief spikes to the end of the range between normal readings') },
        { mode: 'sensor-open', because: 'a transducer starting to fail can lose contact before it fails for good' },
      ],
    },
  ];
  /** How long the channel has been pinned, and what it read just before (latched when the pinning started). */
  let pinnedSince = Infinity;
  let before: number | null = null;
  let earlier: number | null = null;
  function pinState(c: Ctx): { for: number; before: number | null; climbing: boolean } {
    if (pinned(c)) {
      if (!Number.isFinite(pinnedSince)) {
        pinnedSince = c.t;
        before = c.past(ch, 0.4);
        earlier = c.past(ch, 0.8);
      }
    } else {
      pinnedSince = Infinity;
      before = earlier = null;
    }
    // a real reading creeping past the end of the range: near the rail and already heading for it
    const p = pinned(c);
    const r = p === 'lo' ? rail.lo : rail.hi;
    const climbing = before !== null && earlier !== null && Math.abs(before - r) < 0.15 * rail.span && Math.abs(before - r) < Math.abs(earlier - r) - 0.005 * rail.span;
    return { for: Number.isFinite(pinnedSince) ? c.t - pinnedSince : 0, before, climbing };
  }
  if (ch !== CH.VALVE && ch !== CH.P_CELL) {
    rules.push({
      id: `frozen:${ch}`,
      title: `${tag(ch)} frozen`,
      comp,
      channels: [ch],
      persistS: 0.3,
      eval: (c) => {
        const typ = c.typical(ch);
        if (typ === null || typ === 0 || pinned(c)) return null;
        return c.sd(ch) <= 1e-6 * rail.span ? { level: 2, title: `${tag(ch)} frozen at ${f1(c.m(ch))} ${unit(ch)}`, detail: `σ = 0 over 100 ms (typically ${typ} ${unit(ch)})` } : { level: 0 };
      },
      candidates: [{ mode: 'sensor-stuck', because: 'a hung signal conditioner holds the last value', test: () => likely('σ = 0: no working sensor is that quiet') }],
    });
    const coupled = COUPLED[ch] ?? [];
    const noisyCoupled = (c: Ctx) => coupled.filter((k) => c.noisy(k, 3));
    const sensorNoise: CandidateDef = {
      mode: 'sensor-noise',
      because: 'a ground loop or a nearby power cable adds hum and noise to one channel',
      test: (c) => {
        const others = noisyCoupled(c);
        if (others.length) return out(`${others.map(tag).join(' and ')} ${others.length > 1 ? 'are' : 'is'} noisy too: a real oscillation, not pickup on one wire`);
        if ((ch === CH.ACC_X || ch === CH.ACC_Y) && c.peak && c.peak.amplitude > 0) {
          if (isMains(c.peak.hz)) return likely(`the spectrum peak is at ${Math.round(c.peak.hz)} Hz: mains hum`);
          return out(`the spectrum peak is at ${Math.round(c.peak.hz)} Hz, not mains hum`);
        }
        return coupled.length ? likely(`only ${tag(ch)} is noisy; ${coupled.map(tag).join(', ')} are quiet`) : null;
      },
    };
    const combustion = (mode: FailureModeId, because: string, extra?: Test): CandidateDef => ({
      mode,
      because,
      test: (c, now) => engineOffRulesOut(FAILURE_MODES[mode].name.toLowerCase())(c, now) ?? extra?.(c, now) ?? null,
    });
    const chug = combustion('chug', 'the feed system and chamber oscillating together at 100–300 Hz shake Pc, the injector pressures and thrust', (c) => {
      if (!c.firing) return null;
      if (!c.noisy(CH.PC, 3)) return out('Pc is steady: chugging always shows on chamber pressure');
      if (c.peak && c.peak.hz > 1000 && !isResonance(c.peak.hz)) return out(`the vibration peak is at ${Math.round(c.peak.hz)} Hz, far above a 100–300 Hz chug`);
      if (c.peak && c.peak.hz < 500) return likely(`a ${Math.round(c.peak.hz)} Hz tone in the vibration spectrum`);
      return null;
    });
    const acoustic = combustion('acoustic', 'a high-frequency chamber acoustic mode shakes the injector and Pc', (c) => {
      if (!c.firing) return null;
      if (c.peak && c.peak.hz < 1000) return out(`the vibration peak is at ${Math.round(c.peak.hz)} Hz, too low for a chamber acoustic mode`);
      if (c.peak && c.peak.hz > 2500 && !isResonance(c.peak.hz) && c.noisy(CH.PC, 3)) return likely(`a strong ${Math.round(c.peak.hz)} Hz peak with Pc rough`);
      return null;
    });
    const cavitation = combustion('cavitation', 'vapour bubbles forming and collapsing in a feed line crackle near 5.5 kHz', (c) => {
      if (!c.firing) return null;
      if (crackle(c)) return likely(`crackle at ${Math.round(c.peak!.hz)} Hz in the vibration spectrum with Pc steady`);
      if (c.noisy(CH.PC, 3)) return out('Pc is rough: cavitation upstream of the injector leaves Pc steady');
      return null;
    });
    const gas = combustion('gas-ingestion', 'helium in a propellant line makes combustion rough and Pc drop out', (c) => {
      if (!c.firing) return null;
      const r = c.pcRatio();
      if (r !== null && r > 0.97) return out(`Pc is ${pct(r)} of what the metered flow should give: no propellant is missing`);
      return r !== null && r < 0.92 ? likely(`Pc is low (${pct(r)}) and rough for the metered flow`) : null;
    });
    let cands: CandidateDef[];
    switch (ch) {
      case CH.PC:
      case CH.PINJ_OX:
      case CH.PINJ_FU:
        cands = [chug, acoustic, gas, cavitation, sensorNoise];
        break;
      case CH.MDOT_OX:
      case CH.MDOT_FU:
        cands = [cavitation, gas, sensorNoise];
        break;
      case CH.THRUST:
        cands = [
          {
            mode: 'loose-mount',
            because: 'a loose thrust-stand flexure rings longer after every start and stop',
            test: (c, now) => (now && quiet(c) && c.closedFor > 3 ? out(`still noisy ${f1(c.closedFor)} s after shutdown: ringing would have died away`) : null),
          },
          chug,
          sensorNoise,
        ];
        break;
      case CH.ACC_X:
      case CH.ACC_Y:
        cands = [
          {
            mode: 'vibration',
            because: 'a loose fitting, a facility pump or a cracked bracket puts a tone on the accelerometers',
            test: (c, now) => {
              if (now && quiet(c)) return likely('vibration with the engine off: it does not come from combustion');
              if (c.peak && c.peak.amplitude > 0 && !isResonance(c.peak.hz) && !c.noisy(CH.PC, 3)) return likely(`a ${Math.round(c.peak.hz)} Hz tone that is not a known resonance, with Pc steady`);
              return null;
            },
          },
          acoustic,
          chug,
          cavitation,
          sensorNoise,
        ];
        break;
      default:
        cands = [sensorNoise, { mode: 'sensor-intermittent', because: 'a loose connector makes the reading jump' }];
    }
    rules.push({
      id: `noisy:${ch}`,
      title: `${tag(ch)} unusually noisy`,
      comp,
      channels: [ch],
      persistS: 0.5,
      clearS: 1.5,
      eval: (c) => {
        const typ = c.typical(ch);
        if (typ === null || !(c.firing || c.off) || (c.off && c.m(CH.PC) > BANDS.pcShutPsia) || c.isOpen(`glitch:${ch}`) || c.isOpen(`pinned:${ch}`)) return null;
        const over = c.s[ch].exceedances > 0 && (ch === CH.ACC_X || ch === CH.ACC_Y);
        const level = c.noisy(ch, BANDS.noiseK[1]) || over ? 2 : c.noisy(ch, BANDS.noiseK[0]) ? 1 : 0;
        return level ? { level, title: `${tag(ch)} unusually noisy${over ? ', over its redline' : ''}`, detail: `σ ${c.sd(ch).toPrecision(3)} ${unit(ch)} (typically ${typ} ${c.firing ? 'while firing' : 'with the engine off'})` } : { level: 0 };
      },
      candidates: cands,
    });
  }
  return rules;
}

/** Process rules: what the physics of a healthy stand allows. */
function processRules(): Rule[] {
  const rules: Rule[] = [];
  const pcIsReal = (c: Ctx) => {
    const tr = c.thrustRatio();
    return tr !== null && Math.abs(tr - 1) < 0.05 ? `thrust agrees with Pc (${pct(tr)} of ${THRUST_PER_PSIA.toFixed(2)} N/psia × Pc): the Pc reading is real` : null;
  };
  const ofNormal = (c: Ctx) => {
    const of = c.m(CH.OF);
    return Math.abs(of / NOMINAL_OF - 1) < 0.03 ? `O/F is normal (${of.toFixed(3)}): both flowmeters would have to be off by the same factor` : null;
  };
  const cellHigh = (c: Ctx) => c.m(CH.P_CELL) > 9;
  /** Pc and both flowmeters as steady as a healthy burn, or wandering the way passing gas bubbles make them. */
  const sig = (c: Ctx, ch: number) => c.sd(ch) / TYPICAL_SIGMA[ch][1]!;
  const pcNominal = (c: Ctx) => Math.abs(c.m(CH.PC) / NOMINAL.pc_psia - 1) < 0.02;
  const feedSteady = (c: Ctx) => sig(c, CH.PC) > 0.5 && sig(c, CH.PC) < 1.12 && sig(c, CH.MDOT_OX) < 1.12 && sig(c, CH.MDOT_FU) < 1.2;
  const feedWanders = (c: Ctx) => sig(c, CH.PC) > 1.2 || sig(c, CH.MDOT_OX) > 1.3 || sig(c, CH.MDOT_FU) > 1.35;
  rules.push({
    id: 'pc-low',
    title: 'Chamber pressure low for the metered flow',
    comp: 'chamber',
    channels: [CH.PC, CH.MDOT_OX, CH.MDOT_FU],
    persistS: 0.3,
    eval: (c) => {
      const r = c.pcRatio();
      if (!c.firing || r === null) return null;
      const detail = `Pc ${f1(c.m(CH.PC))} psia; ${f1(c.m(CH.MDOT_OX) + c.m(CH.MDOT_FU))} g/s metered → ${f1(c.pcExpected())} psia expected (${pct(r)})`;
      if (r < BANDS.noCombustion) return { level: 2, title: 'No combustion: chamber pressure near zero with propellant flowing', detail };
      return { level: r < 1 - BANDS.pcForFlow[1] ? 2 : r < 1 - BANDS.pcForFlow[0] ? 1 : 0, detail };
    },
    candidates: [
      {
        mode: 'no-light',
        because: 'propellant that does not ignite flows through without raising Pc',
        test: (c, now) => {
          const r = c.pcRatio();
          if (now && r !== null && r > 0.5) return out(`Pc is ${pct(r)} of expected: the engine is burning`);
          if (c.openFor > 1 && c.m(CH.T_WALL) < BANDS.litWallC) return likely(`TC-WALL still ${f1(c.m(CH.T_WALL))} °C after ${f1(c.openFor)} s of flow`);
          return null;
        },
      },
      {
        mode: 'leak',
        because: 'propellant escaping from the injector manifold is metered but never reaches the chamber',
        test: (c) =>
          !c.firing ? null
          : cellHigh(c) ? likely(`P-CELL ${f1(c.m(CH.P_CELL))} torr: propellant is escaping into the cell`)
          : (c.thrustRatio() ?? 1) > 1.05 ? out(`thrust is ${pct(c.thrustRatio()!)} of what Pc gives: the chamber is not short of propellant, Pc reads low for another reason`) : pcNominal(c) ? out(`Pc is nominal (${f1(c.m(CH.PC))} psia): the chamber gets its full flow, so the metered flow reads high instead`) : feedSteady(c) ? likely('Pc and both flows are as steady as a healthy burn: a steady loss between the flowmeters and the chamber') : feedWanders(c) ? out('Pc and the flow wander: a leak loses propellant steadily') : null,
      },
      {
        mode: 'gas-ingestion',
        because: 'helium counted as liquid by a turbine flowmeter means less propellant than metered reaches the chamber',
        test: (c) => (!c.firing ? null : cellHigh(c) ? out(`P-CELL high (${f1(c.m(CH.P_CELL))} torr): helium ingestion leaves the cell pressure normal`) : feedWanders(c) ? likely(`Pc (σ ${c.sd(CH.PC).toFixed(1)} psia) and the flow wander as bubbles pass`) : feedSteady(c) ? out('Pc and both flows are as steady as a healthy burn: bubbles would make them wander') : null),
      },
      {
        mode: 'throat-erosion',
        because: 'a wider throat lowers Pc at the same flow while thrust barely moves',
        test: (c) => {
          const tr = c.thrustRatio();
          const r = c.pcRatio();
          if (tr === null || r === null) return null;
          if (r < 0.95 && Math.abs(tr - 1) < 0.04) return out(`thrust fell with Pc (${pct(tr)} of Cf × At × Pc): the throat has not grown`);
          if (tr > 1.06) return likely(`thrust is ${pct(tr)} of what Pc alone gives: Pc fell, thrust did not`);
          return null;
        },
      },
      { mode: 'sensor-stuck', because: 'a frozen Pc transducer stops following the chamber', test: (c) => (!c.firing ? null : c.sd(CH.PC) > 0 ? out('Pc is moving (σ > 0)') : likely('Pc σ = 0 while firing')) },
      ...sensorFaultsOn(CH.PC, pcIsReal, (c) => { const tr = c.thrustRatio(); return tr !== null && tr > 1.06 ? `thrust (${f1(c.m(CH.THRUST))} N) is normal for the flow; only Pc is low` : null; }),
      {
        mode: 'sensor-bias',
        because: 'a flowmeter reading high makes the expected Pc too high',
        test: (c) => { if (!c.firing) return null; const o = ofNormal(c); return o ? out(o) : pcNominal(c) ? likely(`Pc is nominal (${f1(c.m(CH.PC))} psia) while the metered flow is high: the flowmeter over-reads`) : null; },
      },
    ],
  });
  rules.push({
    id: 'thrust-low',
    title: 'Thrust low for the chamber pressure',
    comp: 'stand',
    channels: [CH.THRUST, CH.PC],
    persistS: 0.3,
    eval: (c) => {
      const tr = c.thrustRatio();
      if (!c.firing || tr === null) return null;
      return { level: tr < 1 - BANDS.thrustForPc[1] ? 2 : tr < 1 - BANDS.thrustForPc[0] ? 1 : 0, detail: `${f1(c.m(CH.THRUST))} N at Pc ${f1(c.m(CH.PC))} psia → ${f1(THRUST_PER_PSIA * c.m(CH.PC))} N expected (${pct(tr)})` };
    },
    candidates: [
      {
        mode: 'vacuum-pump',
        because: 'back-pressure in a cell whose pumps stopped pushes against the nozzle exit',
        test: (c) => (c.m(CH.P_CELL) > 12 ? likely(`P-CELL ${f1(c.m(CH.P_CELL))} torr`) : c.m(CH.P_CELL) < 8 ? out(`P-CELL normal (${f1(c.m(CH.P_CELL))} torr): no back-pressure`) : null),
      },
      ...sensorFaultsOn(
        CH.THRUST,
        (c) => { const r = c.pcRatio(); return r !== null && r > 1.05 ? `Pc reads ${pct(r)} of what the metered flow gives: Pc is the odd one out` : null; },
        (c) => { const r = c.pcRatio(); return c.m(CH.P_CELL) < 8 && r !== null && Math.abs(r - 1) < 0.04 ? 'Pc agrees with the metered flow and the cell pressure is normal: only the load cell disagrees' : null; },
      ),
      ...sensorFaultsOn(
        CH.PC,
        (c) => { const r = c.pcRatio(); return r !== null && Math.abs(r - 1) < 0.04 ? `Pc agrees with the metered flow (${pct(r)})` : null; },
        (c) => { const r = c.pcRatio(); const tf = c.m(CH.THRUST) / (THRUST_PER_PSIA * c.pcExpected()); return r !== null && r > 1.05 && Math.abs(tf - 1) < 0.04 ? `thrust matches the metered flow; only Pc reads high (${pct(r)})` : null; },
      ),
    ],
  });
  rules.push({
    id: 'thrust-high',
    title: 'Thrust high for the chamber pressure',
    comp: 'stand',
    channels: [CH.THRUST, CH.PC],
    persistS: 0.3,
    eval: (c) => {
      const tr = c.thrustRatio();
      if (!c.firing || tr === null) return null;
      return { level: tr > 1 + BANDS.thrustForPc[1] ? 2 : tr > 1 + BANDS.thrustForPc[0] ? 1 : 0, detail: `${f1(c.m(CH.THRUST))} N at Pc ${f1(c.m(CH.PC))} psia → ${f1(THRUST_PER_PSIA * c.m(CH.PC))} N expected (${pct(tr)})` };
    },
    candidates: [
      {
        mode: 'throat-erosion',
        because: 'a wider throat lowers Pc while thrust barely moves',
        test: (c) => { const r = c.pcRatio(); return r !== null && r < 0.95 ? likely(`Pc is ${pct(r)} of what the metered flow gives, thrust is not`) : null; },
      },
      { mode: 'sensor-stuck', because: 'a frozen Pc transducer reads low while the engine pushes', test: (c) => (!c.firing ? null : c.sd(CH.PC) > 0 ? out('Pc is moving (σ > 0)') : likely('Pc σ = 0 while firing')) },
      ...sensorFaultsOn(CH.PC, (c) => { const r = c.pcRatio(); return r !== null && Math.abs(r - 1) < 0.04 ? `Pc agrees with the metered flow (${pct(r)})` : null; }),
      ...sensorFaultsOn(CH.THRUST, (c) => { const ok = Math.abs(c.m(CH.THRUST) / (THRUST_PER_PSIA * c.pcExpected()) - 1) < 0.05; return ok ? 'thrust is what the metered flow should give' : null; }),
    ],
  });
  for (const sd of SIDES) {
    const other = SIDES[1 - sd.side];
    const frac = (c: Ctx, k: typeof sd) => c.m(k.fm) / k.nominal;
    const flowIsReal = (c: Ctx) => {
      const r = c.pcRatio();
      return r !== null && Math.abs(r - 1) < 0.04 && Math.abs(frac(c, sd) - 1) > 0.06 ? `Pc moved with the metered flow (${pct(r)} of expected): the flow really changed` : null;
    };
    const tankNormal = (c: Ctx) => Math.abs(c.m(sd.pt) - TANK.firing[sd.side]) < 5;
    const flowCands = (low: boolean): CandidateDef[] => [
      ...(low
        ? [
            {
              mode: 'clog' as const,
              because: `debris or frozen propellant restricts the ${sd.name.toLowerCase()} side`,
              test: (c: Ctx) => {
                if (!c.firing) return null;
                if (Math.abs(frac(c, other) - frac(c, sd)) < 0.05) return out(`${other.name.toLowerCase()} flow dropped by the same fraction: a one-sided clog would not do that`);
                if (crackle(c)) return null; // a cavitating line also loses flow on one side
                return tankNormal(c) && Math.abs(frac(c, other) - 1) < 0.05 ? likely(`only this side dropped, with its tank pressure normal`) : null;
              },
            },
            {
              mode: 'valve' as const,
              because: 'a main valve stuck part-open throttles both sides',
              test: (c: Ctx) => (Math.abs(frac(c, other) - frac(c, sd)) < 0.05 ? likely(`both sides dropped to ${pct(frac(c, sd))} of nominal`) : Math.abs(frac(c, other) - 1) < 0.05 ? out(`${other.name.toLowerCase()} flow is normal: the valve feeds both sides`) : null),
            },
            {
              mode: 'cavitation' as const,
              because: 'vapour at a venturi or valve chokes the flow and crackles near 5.5 kHz',
              test: (c: Ctx) => (!c.firing ? null : crackle(c) ? likely(`crackle at ${Math.round(c.peak!.hz)} Hz in the vibration spectrum`) : null),
            },
          ]
        : [
            {
              mode: 'leak' as const,
              because: 'a leak downstream of the flowmeter adds to the metered flow',
              test: (c: Ctx) => {
                if (c.firing && c.m(CH.P_CELL) > 9) return likely(`P-CELL ${f1(c.m(CH.P_CELL))} torr`);
                if (c.off && c.closedFor > 0.5 && Math.abs(c.m(sd.fm)) > BANDS.flowShutGps[0]) return likely(`${tag(sd.fm)} still reads ${f1(c.m(sd.fm))} g/s with the valve shut`);
                if (quiet(c) && c.closedFor > 2 && Math.abs(c.m(sd.fm)) < 1) return out(`${tag(sd.fm)} reads ${f1(c.m(sd.fm))} g/s with the valve shut: nothing is leaking past it`);
                return null;
              },
            },
          ]),
      {
        mode: 'regulator',
        because: `a regulator that ${low ? 'droops' : 'fails open'} moves the ${sd.name.toLowerCase()} tank pressure, and the flow follows √ΔP`,
        test: (c) => {
          if (!c.firing) return null;
          const dev = c.m(sd.pt) - TANK.firing[sd.side];
          if (Math.abs(dev) < 5) return out(`${tag(sd.pt)} is normal (${f1(c.m(sd.pt))} psia)`);
          if (low ? dev > 0 : dev < 0) return out(`${tag(sd.pt)} is ${low ? 'high' : 'low'} (${f1(c.m(sd.pt))} psia): a regulator that ${low ? 'droops' : 'fails open'} would move it the other way`);
          return likely(`${tag(sd.pt)} ${f1(c.m(sd.pt))} psia vs ${TANK.firing[sd.side]} psia normal`);
        },
      },
      ...sensorFaultsOn(sd.fm, flowIsReal, (c) => (Math.abs(c.m(CH.PC) / NOMINAL.pc_psia - 1) < 0.03 ? `Pc is nominal (${f1(c.m(CH.PC))} psia), as if the flow had not changed` : null)),
    ];
    for (const low of [true, false]) {
      rules.push({
        id: `flow-${low ? 'low' : 'high'}:${sd.side}`,
        title: `${sd.name} flow ${low ? 'low' : 'high'}`,
        comp: sd.feed,
        channels: [sd.fm],
        persistS: 0.3,
        eval: (c) => {
          if (!c.firing) return null;
          const dev = (low ? 1 : -1) * (1 - frac(c, sd));
          return { level: dev > BANDS.flow[1] ? 2 : dev > BANDS.flow[0] ? 1 : 0, detail: `${f1(c.m(sd.fm))} g/s vs ${sd.nominal} g/s nominal (${pct(frac(c, sd))}); O/F ${c.m(CH.OF).toFixed(3)}` };
        },
        candidates: flowCands(low),
      });
    }
    const tankExpected = (c: Ctx) => (c.firing ? TANK.firing[sd.side] : TANK.set[sd.side]);
    const flowFollowsTank = (c: Ctx) => {
      if (!c.firing) return null;
      const fe = c.flowForTank(sd.side);
      const fm = c.m(sd.fm);
      if (Math.abs(fm / fe - 1) < 0.03 && Math.abs(fm / sd.nominal - 1) > 0.03) return 'real';
      if (Math.abs(fm / sd.nominal - 1) < 0.02 && Math.abs(fm / fe - 1) > 0.03) return 'false';
      return null;
    };
    for (const high of [true, false]) {
      rules.push({
        id: `tank-${high ? 'high' : 'low'}:${sd.side}`,
        title: `${sd.name} run-tank pressure ${high ? 'high' : 'low'}`,
        comp: sd.tank,
        channels: [sd.pt],
        persistS: 0.5,
        eval: (c) => {
          if (!(c.firing || c.off)) return null;
          const dev = (high ? 1 : -1) * (c.m(sd.pt) - tankExpected(c));
          const lim = CHANNELS[sd.pt].limits;
          const over = high ? c.m(sd.pt) > lim.hi : c.m(sd.pt) < lim.lo;
          return { level: over || dev > BANDS.tankPsi[1] ? 2 : dev > BANDS.tankPsi[0] ? 1 : 0, detail: `${f1(c.m(sd.pt))} psia vs ${tankExpected(c)} psia ${c.firing ? 'while firing' : 'regulated'}` };
        },
        candidates: [
          {
            mode: 'regulator',
            because: `a regulator that ${high ? 'fails open lets tank pressure creep up' : 'droops lets tank pressure sag'}`,
            test: (c) => { const f = flowFollowsTank(c); return f === 'real' ? likely(`${tag(sd.fm)} followed the tank pressure (√ΔP): the pressure is real`) : f === 'false' ? out(`${tag(sd.fm)} stayed at nominal while firing: the tank pressure did not really change`) : null; },
          },
          ...(high ? [] : [{
            mode: 'leak' as const,
            because: 'a feed-line leak drains the run tank',
            test: (c: Ctx) => (c.off && Math.abs(c.m(sd.fm)) > BANDS.flowShutGps[0] ? likely(`${tag(sd.fm)} reads ${f1(c.m(sd.fm))} g/s with the valve shut`) : c.off && c.closedFor > 2 && Math.abs(c.m(sd.fm)) < 1 ? out(`no flow with the valve shut (${f1(c.m(sd.fm))} g/s): nothing is draining the tank`) : null),
          }]),
          ...sensorFaultsOn(sd.pt, (c) => (flowFollowsTank(c) === 'real' ? `${tag(sd.fm)} followed the tank pressure: the pressure is real` : null), (c) => (flowFollowsTank(c) === 'false' ? `${tag(sd.fm)} stayed at nominal while firing` : null)),
        ],
      });
    }
    rules.push({
      id: `flow-shut:${sd.side}`,
      title: `${sd.name} flow with the main valve shut`,
      comp: sd.feed,
      channels: [sd.fm],
      persistS: 0.3,
      eval: (c) => {
        if (!(c.valve === 'closed' && c.closedFor >= 0.5)) return null;
        const f = Math.abs(c.m(sd.fm));
        return { level: f > BANDS.flowShutGps[1] ? 2 : f > BANDS.flowShutGps[0] ? 1 : 0, title: `${tag(sd.fm)} reads ${f1(c.m(sd.fm))} g/s with the main valve shut`, detail: `valve command 0 for ${f1(c.closedFor)} s` };
      },
      candidates: [
        {
          mode: 'leak',
          because: 'propellant leaking from the feed line flows past the flowmeter with the valve shut',
          test: (c) => {
            const rise = c.slope(CH.P_CELL, 1);
            if (rise !== null && rise > 0.1) return likely(`P-CELL rising ${rise.toFixed(2)} torr/s with the valve shut`);
            if (c.m(sd.pt) < TANK.set[sd.side] - 4) return likely(`${tag(sd.pt)} sagging (${f1(c.m(sd.pt))} psia)`);
            return null;
          },
        },
        {
          mode: 'valve',
          because: 'a main valve that fails to close keeps propellant flowing after cutoff',
          test: (c) => (c.m(CH.PC) > 10 ? likely(`Pc ${f1(c.m(CH.PC))} psia: propellant is still burning`) : c.m(CH.PC) < 2 ? out(`Pc ${f1(c.m(CH.PC))} psia: nothing reaches the chamber, so the valve is shut`) : null),
        },
        ...sensorFaultsOn(sd.fm, (c) => {
          const rise = c.slope(CH.P_CELL, 1);
          if (rise !== null && rise > 0.1) return `P-CELL is rising (${rise.toFixed(2)} torr/s): propellant really is escaping`;
          if (c.m(CH.PC) > 10) return `Pc ${f1(c.m(CH.PC))} psia: propellant really is flowing`;
          return null;
        }),
      ],
    });
  }
  rules.push({
    id: 'burning-shut',
    title: 'Combustion continues after cutoff',
    comp: 'valve',
    channels: [CH.PC, CH.VALVE],
    persistS: 0.2,
    eval: (c) => {
      if (!(c.valve === 'closed' && c.closedFor >= 0.3)) return null;
      return c.m(CH.PC) > BANDS.pcShutPsia ? { level: 2, detail: `Pc ${f1(c.m(CH.PC))} psia ${f1(c.closedFor)} s after the valve command went to 0` } : { level: 0 };
    },
    candidates: [
      { mode: 'valve', because: 'a main valve that fails to close keeps the engine burning', test: (c) => { const q = c.m(CH.MDOT_OX) + c.m(CH.MDOT_FU); if (c.valve !== 'closed') return null; return q > 10 ? likely(`${f1(q)} g/s still flowing`) : q < 2 ? out(`no propellant flowing (${f1(q)} g/s): the valve is shut`) : null; } },
      { mode: 'sensor-stuck', because: 'a frozen Pc transducer holds its last firing value', test: (c) => (c.sd(CH.PC) > 0 ? out('Pc is moving (σ > 0)') : likely('Pc σ = 0: it is not following anything')) },
      ...sensorFaultsOn(CH.PC, (c) => (c.m(CH.THRUST) > 50 ? `thrust ${f1(c.m(CH.THRUST))} N: the engine really is pushing` : null)),
    ],
  });
  const tempRule = (ch: number, other: number, warnC: number, comp: ComponentId): Rule => ({
    id: `temp-high:${ch}`,
    title: `${tag(ch)} high`,
    comp,
    channels: [ch],
    persistS: 0.3,
    eval: (c) => {
      const v = c.m(ch);
      return { level: v > CHANNELS[ch].limits.hi ? 2 : v > warnC ? 1 : 0, detail: `${Math.round(v)} °C (normal firing tops out near ${ch === CH.T_WALL ? 960 : 1150} °C; redline ${CHANNELS[ch].limits.hi} °C)` };
    },
    candidates: [
      {
        mode: 'cooling-loss',
        because: 'a blocked film-cooling orifice lets a hot streak reach the wall',
        test: (c) => {
          if (c.off && c.closedFor > 4) return out(`still hot ${f1(c.closedFor)} s after shutdown: the wall cools within seconds once the flame is out`);
          const r = c.pcRatio();
          return c.firing && r !== null && Math.abs(r - 1) < 0.05 && !c.noisy(CH.PC, 3) ? likely('Pc, flows and combustion are all normal: only the wall is too hot') : null;
        },
      },
      {
        mode: 'acoustic',
        because: 'an acoustic instability scrubs the wall and heats it fast',
        test: (c) => (c.firing && !c.noisy(CH.PC, 3) && !c.noisy(CH.ACC_X, 2) ? out('Pc and the injector accelerometer are steady: no instability') : c.noisy(CH.ACC_X, 4) ? likely('the injector is shaking hard') : null),
      },
      { mode: 'sensor-open', because: 'a burnt-out thermocouple reads full scale', test: (c) => (c.s[ch].min < RAILS[ch].hi - 0.001 * RAILS[ch].span ? out('not pinned at full scale') : likely('pinned at full scale')) },
      ...sensorFaultsOn(ch, (c) => (c.m(other) > (other === CH.T_WALL ? 980 : 1180) ? `${tag(other)} is high too: two thermocouples agree` : null)),
    ],
  });
  rules.push(tempRule(CH.T_WALL, CH.T_THROAT, BANDS.wallWarnC, 'chamber'));
  rules.push(tempRule(CH.T_THROAT, CH.T_WALL, BANDS.throatWarnC, 'nozzle'));
  rules.push({
    id: 'no-heating',
    title: 'Chamber not heating while firing',
    comp: 'chamber',
    channels: [CH.T_WALL, CH.PC],
    persistS: 0.2,
    eval: (c) => {
      if (!(c.valve === 'open' && c.openFor >= 1)) return null;
      return c.m(CH.T_WALL) < BANDS.litWallC ? { level: 2, detail: `TC-WALL ${f1(c.m(CH.T_WALL))} °C after ${f1(c.openFor)} s of firing (a lit engine passes ${BANDS.litWallC} °C within a second)` } : { level: 0 };
    },
    candidates: [
      { mode: 'no-light', because: 'unburnt propellant does not heat the chamber', test: (c, now) => { const r = c.pcRatio(); return r !== null && r < BANDS.noCombustion ? likely(`Pc is ${pct(r)} of expected`) : now && r !== null && r > 0.6 ? out(`Pc is ${pct(r)} of expected: the engine is burning`) : null; } },
      { mode: 'sensor-stuck', because: 'a frozen thermocouple holds its pre-fire value', test: (c) => (c.sd(CH.T_WALL) > 0 ? out('TC-WALL is moving (σ > 0)') : null) },
      { mode: 'sensor-open', because: 'a thermocouple with an open junction reads a rail', test: (c) => (c.s[CH.T_WALL].min > RAILS[CH.T_WALL].lo + 1 ? out('not pinned at the bottom of its range') : c.s[CH.T_WALL].max <= RAILS[CH.T_WALL].lo + 1 ? likely(`pinned at the bottom of its range (${f1(RAILS[CH.T_WALL].lo)} °C): colder than the cell itself`) : null) },
      ...sensorFaultsOn(CH.T_WALL, (c) => (c.m(CH.T_THROAT) < BANDS.litWallC ? 'TC-THR is cold too: two thermocouples agree' : null)),
    ],
  });
  rules.push({
    id: 'cell-high',
    title: 'Vacuum cell pressure high',
    comp: 'cell',
    channels: [CH.P_CELL],
    persistS: 0.3,
    eval: (c) => {
      const v = c.m(CH.P_CELL);
      return { level: v > CHANNELS[CH.P_CELL].limits.hi ? 2 : v > BANDS.cellWarnTorr ? 1 : 0, detail: `${f1(v)} torr (normal firing tops out near 7.3 torr; redline ${CHANNELS[CH.P_CELL].limits.hi} torr)` };
    },
    candidates: [
      {
        mode: 'vacuum-pump',
        because: 'with the pumps stopped, exhaust and outgassing accumulate in the cell',
        test: (c) => { const s = c.slope(CH.P_CELL, 1); return c.off && s !== null && s < -0.3 ? out(`P-CELL falling ${(-s).toFixed(2)} torr/s with the engine off: the pumps are working`) : null; },
      },
      {
        mode: 'leak',
        because: 'propellant leaking into the cell raises its pressure',
        test: (c) => (c.firing && (c.pcRatio() ?? 1) > 0.97 && Math.abs(c.m(CH.MDOT_OX) / NOMINAL.ox_gps - 1) < 0.05 && Math.abs(c.m(CH.MDOT_FU) / NOMINAL.fu_gps - 1) < 0.05 ? out('Pc matches the metered flow and the flows are nominal: no propellant is going missing') : null),
      },
      { mode: 'no-light', because: 'unburnt propellant fills the cell', test: (c, now) => { const r = c.pcRatio(); return now && r !== null && r > 0.6 ? out(`Pc is ${pct(r)} of expected: the engine is burning`) : r !== null && r < BANDS.noCombustion ? likely('no chamber pressure with propellant flowing') : null; } },
      ...sensorFaultsOn(CH.P_CELL, (c) => { const tr = c.thrustRatio(); return tr !== null && tr < 0.95 ? `thrust is low for Pc (${pct(tr)}): the back-pressure is real` : null; }),
    ],
  });
  rules.push({
    id: 'cell-rising',
    title: 'Vacuum cell pressure rising with the engine off',
    comp: 'cell',
    channels: [CH.P_CELL],
    persistS: 0.5,
    clearS: 2,
    eval: (c) => {
      const s = c.slope(CH.P_CELL, 1);
      if (!(c.off && c.closedFor > 1.5) || s === null) return null;
      return s > BANDS.cellRiseTorrPerS ? { level: 1, detail: `P-CELL ${f1(c.m(CH.P_CELL))} torr, rising ${s.toFixed(2)} torr/s` } : { level: 0 };
    },
    candidates: [
      { mode: 'leak', because: 'propellant leaking from the feed lines into the cell', test: (c) => (SIDES.some((d) => Math.abs(c.m(d.fm)) > BANDS.flowShutGps[0]) ? likely('a flowmeter reads flow with the valve shut') : null) },
      { mode: 'vacuum-pump', because: 'outgassing accumulates when the pumps stop', test: (c) => (SIDES.every((d) => Math.abs(c.m(d.fm)) < 1) ? likely('no propellant is flowing: the gas is not a leak') : null) },
      { mode: 'sensor-drift', because: 'a drifting cell gauge reads a slow climb' },
    ],
  });
  /** Pc rougher than a healthy firing, judged against the firing σ even in the first half-second. */
  const pcRough = (c: Ctx) => c.sd(CH.PC) > 2 * TYPICAL_SIGMA[CH.PC][1]! && c.m(CH.PC) > BANDS.pcShutPsia;
  /** Did both injector manifolds spike with Pc? A real pressure spike reaches them; a Pc connector glitch does not. */
  const manifoldsSpiked = (c: Ctx) => {
    const exc = c.s[CH.PC].max - c.m(CH.PC);
    return exc > 0 && [CH.PINJ_OX, CH.PINJ_FU].every((k) => c.s[k].max - c.m(k) > 0.5 * exc);
  };
  rules.push({
    id: 'thrust-ringing',
    title: 'Thrust rings after a start or stop',
    comp: 'stand',
    channels: [CH.THRUST],
    persistS: 0,
    // judged only in short windows after each transient, so the evidence gets a short hold and the
    // anomaly clears only when a later transient settles cleanly
    clearS: 1,
    holdS: 0.1,
    eval: (c) => {
      // judged in the first 0.6 s of windows wholly after the valve opened or shut: a healthy stand has
      // stopped ringing by the first of them
      const after = c.valve === 'open' ? c.openFor : c.valve === 'closed' ? c.closedFor : -1;
      if (after < 0 || after > 0.6) return null;
      // the engine itself is rough or still burning: the load cell follows it, so the stand cannot be judged
      // and a Pc channel that is stuck or pinned cannot vouch for a steady chamber
      if ((c.valve === 'open' && c.sd(CH.PC) === 0) || c.isOpen(`pinned:${CH.PC}`) || c.isOpen(`frozen:${CH.PC}`)) return null;
      if (pcRough(c) || (c.valve === 'closed' && (c.s[CH.PC].max > 5 || SIDES.some((d) => Math.abs(c.m(d.fm)) > BANDS.flowShutGps[0]))) || c.isOpen('burning-shut') || SIDES.some((d) => c.isOpen(`flow-shut:${d.side}`))) return null;
      // a load cell that is noisy all the time is its own anomaly
      if (c.isOpen(`noisy:${CH.THRUST}`)) return { level: 0 };
      const typ = TYPICAL_SIGMA[CH.THRUST][c.valve === 'open' ? 1 : 0]!;
      const limit = 6 * typ + (c.valve === 'open' ? 0.002 : 0.0045) * RAILS[CH.THRUST].span;
      return c.sd(CH.THRUST) > limit
        ? { level: 1, detail: `LC-F σ ${c.sd(CH.THRUST).toFixed(1)} N ${f1(after)} s after the valve ${c.valve === 'open' ? 'opened' : 'shut'} (a healthy stand settles below ${limit.toFixed(1)} N)` }
        : { level: 0 };
    },
    candidates: [
      {
        mode: 'loose-mount',
        because: 'a loose bolt in the thrust-stand flexure lowers its stiffness and damping, so it rings longer after every start and stop',
        test: (c, now) => (now && !pcRough(c) && !(c.valve === 'open' && c.s[CH.PC].max > CHANNELS[CH.PC].limits.hi) ? likely('Pc is steady: the stand rings, not the engine') : null),
      },
      {
        mode: 'hard-start',
        because: 'a hard start kicks the load cell into ringing',
        test: (c, now) => (now && c.valve === 'closed' ? out('it also rings after shutdown, where there is no ignition') : now && c.s[CH.PC].max < CHANNELS[CH.PC].limits.hi ? out(`no Pc spike (peak ${f1(c.s[CH.PC].max)} psia)`) : null),
      },
      {
        mode: 'sensor-noise',
        on: CH.THRUST,
        because: 'noise pickup on the load cell channel',
        test: (c) => (c.firing && c.openFor > 1 && !c.noisy(CH.THRUST, 3) ? out('LC-F is quiet in steady firing: the noise comes and goes with starts and stops') : null),
      },
      { mode: 'valve', because: 'a main valve that strokes slowly or unevenly reshapes every start and stop transient the stand responds to' },
    ],
  });
  rules.push({
    id: 'vib-tone',
    title: 'A strong tone on the accelerometers',
    comp: 'stand',
    channels: [CH.ACC_X, CH.ACC_Y],
    persistS: 0.5,
    clearS: 1.5,
    eval: (c) => {
      // the spectrum is only computed while the view is live; a rough chamber is the noisy rules' business
      if (!c.peak || !(c.firing || c.off) || c.noisy(CH.PC, 3)) return null;
      if (c.isOpen(`noisy:${CH.ACC_X}`) || c.isOpen(`noisy:${CH.ACC_Y}`)) return { level: 0 };
      const { hz, amplitude } = c.peak;
      return amplitude > BANDS.toneG && !isResonance(hz)
        ? { level: 1, detail: `${amplitude.toFixed(2)} g at ${Math.round(hz)} Hz ${c.firing ? 'while firing' : 'with the engine off'} (the stand's own resonances peak below ${BANDS.toneG} g)` }
        : { level: 0 };
    },
    candidates: [
      {
        mode: 'vibration',
        because: 'a loose fitting, a facility pump or a cracked bracket puts a tone on the accelerometers',
        test: (c, now) => (now && c.peak ? likely(`a steady ${Math.round(c.peak.hz)} Hz tone with Pc steady: it is not combustion`) : null),
      },
      {
        mode: 'cavitation',
        because: 'cavitation crackles near 5.5 kHz',
        test: (c, now) => (now && c.peak && (c.peak.hz < 4500 || c.peak.hz > 6500) ? out(`the tone is at ${Math.round(c.peak.hz)} Hz, far from cavitation's 5–6 kHz crackle`) : null),
      },
    ],
  });
  rules.push({
    id: 'hard-start',
    title: 'Pressure spike at ignition',
    comp: 'chamber',
    channels: [CH.PC, CH.THRUST, CH.ACC_X],
    persistS: 0,
    clearS: 1,
    holdS: 0, // the evidence lasts only as long as the spike
    eval: (c) => {
      if (c.sinceOpen > BANDS.hardStartS) return { level: 0 };
      const peak = c.s[CH.PC].max;
      return peak > CHANNELS[CH.PC].limits.hi ? { level: 2, detail: `Pc peaked at ${f1(peak)} psia within ${Math.round(c.sinceOpen * 1000)} ms of the valve opening (redline ${CHANNELS[CH.PC].limits.hi} psia)` } : { level: 0 };
    },
    candidates: [
      { mode: 'hard-start', because: 'late ignition pools propellant that then lights all at once', test: (c) => (c.sinceOpen <= BANDS.hardStartS && manifoldsSpiked(c) ? likely('both injector manifold pressures spiked with Pc: the pressure spike was real') : null) },
      { mode: 'sensor-intermittent', because: 'a glitch on the Pc channel looks like a spike', test: (c) => {
        if (c.sinceOpen <= BANDS.hardStartS && manifoldsSpiked(c)) return out('both injector manifolds spiked with Pc: a connector glitch on PC would not reach them');
        return c.isOpen('hard-start') && !c.isOpen(`glitch:${CH.PC}`) ? out(`the spike peaked below full scale (${f1(RAILS[CH.PC].hi)} psia): a connector glitch jumps to the end of the range`) : null;
      } },
    ],
  });

  // ── valve timing ──
  /** A Pc channel that cannot be trusted to follow the chamber. */
  const pcSuspect = (c: Ctx) => c.isOpen(`pinned:${CH.PC}`) || c.isOpen(`frozen:${CH.PC}`) || c.isOpen(`glitch:${CH.PC}`);
  /**
   * Windows that start this long after the cutoff are judged: earlier ones still hold the healthy decay's
   * first milliseconds, later ones have nothing left to see.
   */
  const CUT_FROM_S = 0.005;
  const CUT_TO_S = 0.12;
  /**
   * Highest Pc a healthy cutoff leaves `a` seconds after the command, psia. Measured on the healthy stand: Pc holds
   * about 6 ms (valve stroke, then the chamber empties), then falls with a ~6 ms time constant. Bound: 8 ms, then 8 ms.
   */
  const healthyTail = (pcBefore: number, a: number) => pcBefore * Math.exp(-Math.max(0, a - 0.008) / 0.008) + 3;
  /** How long after the command the current window starts. */
  const tailStart = (c: Ctx) => (c.cutoff ? c.cutoff.ago - MONITOR_WINDOW_S : -1);
  rules.push({
    id: 'slow-cutoff',
    title: 'Chamber pressure decays slowly after cutoff',
    comp: 'valve',
    channels: [CH.PC, CH.VALVE],
    persistS: 0,
    clearS: 0.05, // judged only in the first ~0.1 s after each cutoff: the next clean cutoff clears it
    holdS: 0,
    eval: (c) => {
      const k = c.cutoff;
      if (!k || k.openLen < 0.3 || k.pcBefore < 30 || pcSuspect(c) || c.isOpen('burning-shut')) return null;
      const a = tailStart(c);
      if (a < CUT_FROM_S || a > CUT_TO_S) return null;
      const pc = c.s[CH.PC];
      const bound = healthyTail(k.pcBefore, a);
      // still falling: a valve stuck part-open holds Pc up instead (that is burning-shut's business)
      return pc.max > bound && pc.min < 0.6 * pc.max
        ? { level: 1, detail: `Pc still ${f1(pc.max)} psia ${Math.round(a * 1000)} ms after the valve command shut (a valve that closes in a few ms leaves under ${f1(bound)} psia)` }
        : { level: 0 };
    },
    candidates: [
      {
        mode: 'valve',
        because: 'a main valve that strokes slowly keeps passing propellant for tens of milliseconds after the command',
        test: (c, now) => {
          if (!now || !c.cutoff) return null;
          const q = Math.max(c.s[CH.MDOT_OX].max, c.s[CH.MDOT_FU].max);
          return q > BANDS.flowShutGps[0] ? likely(`the flowmeters still read up to ${f1(q)} g/s ${Math.round(tailStart(c) * 1000)} ms after the command: propellant keeps flowing while the valve closes`) : null;
        },
      },
      { mode: 'sensor-stuck', on: CH.PC, because: 'a frozen Pc transducer holds its last firing value', test: (c, now) => (now && c.sd(CH.PC) > 0 ? out('Pc is moving (σ > 0): it falls, just late') : null) },
    ],
  });
  /** Pc per unit of valve duty ÷ full Pc: 1 when every pulse delivers its full impulse, however it is shaped. */
  const impulse = (c: Ctx) => { const q = c.pulsing?.pcPerDuty; return q == null ? null : q / c.pcFull(); };
  /** Metered flow per unit of duty ÷ full flow for the tank pressures. */
  const flowShare = (c: Ctx) => { const q = c.pulsing?.flowPerDuty; return q ? (q[0] + q[1]) / (c.flowFull(0) + c.flowFull(1)) : null; };
  const flowsShort = (c: Ctx) => (flowShare(c) ?? 1) < 1 - BANDS.pulseImpulse;
  /** The pulse train's O/F (each side's metered flow summed over the same windows), and how far it is from nominal. */
  const pulseOF = (c: Ctx) => {
    const q = c.pulsing?.flowPerDuty;
    if (!q || q[1] < 0.05 * NOMINAL.fu_gps) return null;
    const of = q[0] / q[1];
    return { of, skew: of / NOMINAL_OF - 1 };
  };
  rules.push({
    id: 'pulse-short',
    title: 'Pulses fall short of full chamber pressure',
    comp: 'valve',
    channels: [CH.PC, CH.VALVE],
    persistS: 0.5,
    clearS: 1,
    eval: (c) => {
      const p = c.pulsing;
      if (!p || p.seconds < 1 || pcSuspect(c)) return null;
      const full = c.pcFull();
      const peak = c.recentMax(CH.PC, 0.6);
      if (full < 30) return null;
      const r = peak / full;
      return r < BANDS.pulsePeak ? { level: 1, detail: `pulses peak at ${f1(peak)} psia; the tank pressures give ${f1(full)} psia fully open (${pct(r)})` } : { level: 0 };
    },
    candidates: [
      {
        mode: 'valve',
        because: 'a main valve that opens slowly never gets fully open in a short pulse; one stuck part-open never opens fully',
        test: (c) => {
          const r = impulse(c);
          if (r === null) return null;
          if (Math.abs(r - 1) < BANDS.pulseImpulse) return likely(`Pc averages ${pct(r)} of valve duty × full Pc: each pulse still delivers its full impulse, spread out in time, as a slow valve does`);
          const p = pulseOF(c);
          if (p === null) return null;
          if (Math.abs(p.skew) > BANDS.pulseOfSkew[1]) return out(`the pulses' O/F is ${p.of.toFixed(2)} (normally ${NOMINAL_OF.toFixed(2)}): one propellant is short, but the main valve feeds both`);
          return Math.abs(p.skew) < BANDS.pulseOfSkew[0] && flowsShort(c)
            ? likely(`both propellants fell together (${pct(flowShare(c)!)} of full flow per unit of duty, O/F ${p.of.toFixed(2)} as normal): something common to both lines throttles every pulse, a main valve that does not open fully`)
            : null;
        },
      },
      {
        mode: 'clog',
        because: 'a restriction in one feed line lowers that side\'s flow in every pulse',
        test: (c) => {
          const r = impulse(c);
          if (r === null) return null;
          if (Math.abs(r - 1) < BANDS.pulseImpulse) return out(`Pc averages ${pct(r)} of valve duty × full Pc: the pulses get their full propellant, only later`);
          const p = pulseOF(c);
          if (p === null) return null;
          if (Math.abs(p.skew) > BANDS.pulseOfSkew[1]) return likely(`the pulses' O/F is ${p.of.toFixed(2)} (normally ${NOMINAL_OF.toFixed(2)}): the ${p.skew > 0 ? 'fuel' : 'ox'} side delivers less than its share`);
          return Math.abs(p.skew) < BANDS.pulseOfSkew[0] && flowsShort(c) ? out(`both propellants fell together (O/F ${p.of.toFixed(2)} as normal): a clog restricts one side`) : null;
        },
      },
      ...sensorFaultsOn(CH.PC, (c) => {
        const r = impulse(c);
        if (r === null) return null;
        if (Math.abs(r - 1) < BANDS.pulseImpulse) return `Pc averages ${pct(r)} of valve duty × full Pc: a Pc channel reading low would read low on average too`;
        const q = flowShare(c);
        return q !== null && flowsShort(c) && Math.abs(q - r) < BANDS.pulseImpulse ? `the flowmeters fell with Pc (${pct(q)} of full flow per unit of duty, Pc ${pct(r)}): the Pc reading is real` : null;
      }),
    ],
  });

  // ── gas slugs ──
  /** Flowmeters running well above their own window mean: a turbine over-speeding in a pocket of gas. */
  const fmSpikes = (c: Ctx) => SIDES.filter((d) => c.m(d.fm) > 0.3 * d.nominal && c.s[d.fm].max > BANDS.fmSpike * c.m(d.fm));
  const pcDips = (c: Ctx) => c.s[CH.PC].min < BANDS.pcDip * c.m(CH.PC);
  rules.push({
    id: 'pc-dropout',
    title: 'Chamber pressure drops out as a flowmeter spikes',
    comp: 'chamber',
    channels: [CH.PC, CH.MDOT_OX, CH.MDOT_FU],
    persistS: 0,
    clearS: 2.5, // slugs arrive a few times a second, with quiet windows between them
    holdS: 0,
    eval: (c) => {
      if (!c.firing || pcSuspect(c)) return null;
      const spikes = fmSpikes(c);
      if (!pcDips(c) || !spikes.length) return { level: 0 };
      const d = spikes[0];
      return {
        level: 1,
        title: `Chamber pressure drops out as the ${d.name.toLowerCase()} flowmeter spikes`,
        detail: `Pc dips to ${f1(c.s[CH.PC].min)} psia (mean ${f1(c.m(CH.PC))}) while ${tag(d.fm)} jumps to ${f1(c.s[d.fm].max)} g/s (mean ${f1(c.m(d.fm))})`,
      };
    },
    candidates: [
      {
        mode: 'gas-ingestion',
        because: 'a pocket of helium passing through the line over-speeds the turbine flowmeter while the chamber gets gas instead of propellant',
        test: (c, now) => {
          const d = now ? fmSpikes(c)[0] : undefined;
          return d ? likely(`${tag(d.fm)} over-reads by ${Math.round((c.s[d.fm].max / c.m(d.fm) - 1) * 100)} % at the moment Pc drops: gas, not liquid, is passing the meter`) : null;
        },
      },
      {
        mode: 'sensor-intermittent',
        on: CH.PC,
        because: 'a loose connector on the Pc channel makes it drop out',
        test: (c, now) => (now && c.s[CH.THRUST].min < 0.9 * c.m(CH.THRUST) ? out(`thrust dips with Pc (to ${f1(c.s[CH.THRUST].min)} N): the dropout is real`) : null),
      },
      ...SIDES.map((d): CandidateDef => ({
        mode: 'sensor-intermittent',
        on: d.fm,
        because: `a loose connector on ${tag(d.fm)} makes it jump`,
        test: (c, now) => (now && pcDips(c) && c.s[CH.THRUST].min < 0.9 * c.m(CH.THRUST) ? out('Pc and thrust drop at the same moment: the flow really changed') : null),
      })),
      {
        mode: 'cavitation',
        because: 'vapour cavities at a cavitating venturi choke the flow',
        test: (c, now) => {
          const d = now ? fmSpikes(c)[0] : undefined;
          return d ? out(`${tag(d.fm)} over-reads (${f1(c.s[d.fm].max)} g/s): cavitation lowers the metered flow, it does not raise it`) : null;
        },
      },
    ],
  });
  return rules;
}

/** Sensor rules for every measured channel (FV-CMD is the valve command, a discrete that lives at its rails). */
const RULES_FOR_TESTS = (): Rule[] => [
  ...Array.from({ length: NUM_RAW }, (_, ch) => ch).filter((ch) => ch !== CH.VALVE).flatMap(sensorRules).map((r) => ({ ...r, sensor: true })),
  ...processRules(),
];

interface RuleState {
  rule: Rule;
  /** Data time the condition started holding (or stopped, while open). */
  since: number | null;
  clearSince: number | null;
  anomaly: Anomaly | null;
  pending: Map<FailureModeId, { verdict: 'likely' | 'ruled-out'; since: number; why: string }>;
}

/** Most anomalies kept, open or cleared (oldest cleared ones are forgotten first). */
const MAX_ANOMALIES = 2000;

export class FailureDetector {
  private states: RuleState[] = [];
  private nextId = 1;
  private history: Array<{ t: number; means: number[]; maxes: number[] }> = [];
  /** The last cutoff after a whole open window (see Ctx.cutoff), and the Pc of the newest fully open window. */
  private cutoff: { t: number; pcBefore: number; openLen: number } | null = null;
  private lastOpenPc = 0;
  private lastEnd = -1;
  private valveState: 'open' | 'closed' | 'mixed' = 'closed';
  private openSince: number | null = null;
  private closedSince: number | null = 0;
  private lastOpenStart = -Infinity;
  /** Firing bookkeeping for milestones. */
  private firing: { start: number; lastOn: number; peakPc: number; steadyLogged: boolean; pulsingLogged: boolean; duty: number; windows: number } | null = null;
  private rate = 1;
  /** Every anomaly seen this run, newest last. */
  readonly anomalies: Anomaly[] = [];

  constructor() {
    this.reset();
  }

  /** Start over, e.g. when a new source takes over. */
  reset(): void {
    this.states = RULES_FOR_TESTS().map((rule) => ({ rule, since: null, clearSince: null, anomaly: null, pending: new Map() }));
    this.history = [];
    this.lastEnd = -1;
    this.valveState = 'closed';
    this.openSince = null;
    this.closedSince = 0;
    this.lastOpenStart = -Infinity;
    this.firing = null;
    this.cutoff = null;
    this.lastOpenPc = 0;
    this.anomalies.length = 0;
  }

  /** Anomalies open now. */
  get open(): Anomaly[] {
    return this.anomalies.filter((a) => a.end === null);
  }

  /** Anomalies that were open at stream sample `s` (for a timeline playhead). */
  activeAt(s: number): Anomaly[] {
    return this.anomalies.filter((a) => a.start <= s && (a.end === null || s < a.end));
  }

  /** Feed one monitor window. Returns what happened (anomalies opened, causes ruled out, milestones). */
  update(input: MonitorInput): DetectorEvent[] {
    if (input.end <= this.lastEnd) return [];
    const events: DetectorEvent[] = [];
    const rate = (this.rate = input.sampleRate);
    const at = input.end;
    const t = at / rate;
    const s = input.stats;
    this.lastEnd = at;
    // valve: open only if open for the whole window, shut only if shut for all of it
    const v: 'open' | 'closed' | 'mixed' = s[CH.VALVE].min > 0.5 ? 'open' : s[CH.VALVE].max < 0.5 ? 'closed' : 'mixed';
    this.trackValve(v, s, t, at, events);
    this.history.push({ t, means: s.map((x) => x.mean), maxes: s.map((x) => x.max) });
    while (this.history.length > 2 && this.history[0].t < t - HISTORY_S) this.history.shift();

    const openFor = this.openSince !== null ? t - this.openSince : 0;
    const closedFor = this.closedSince !== null ? t - this.closedSince : 0;
    const firing = v === 'open' && openFor >= STEADY_AFTER_S;
    const off = v === 'closed' && closedFor >= SETTLED_AFTER_S;
    const typical = (ch: number) => (ch >= NUM_RAW ? null : firing ? TYPICAL_SIGMA[ch][1] : off ? TYPICAL_SIGMA[ch][0] : null);
    const slope = (ch: number, overS = 0.5): number | null => {
      const past = this.history.find((h) => h.t >= t - overS);
      if (!past || t - past.t < 0.6 * overS) return null;
      return (s[ch].mean - past.means[ch]) / (t - past.t);
    };
    const windowS = 0.1;
    const rampSigma = (ch: number) => Math.abs(slope(ch, 0.3) ?? 0) * windowS / Math.sqrt(12);
    const flowFull = (side: 0 | 1) => {
      const d = SIDES[side];
      return d.nominal * Math.sqrt(Math.max(0, s[d.pt].mean - NOMINAL.pc_psia) / (TANK.firing[side] - NOMINAL.pc_psia));
    };
    const openRules = new Set(this.states.filter((x) => x.anomaly).map((x) => x.rule.id));
    const c: Ctx = {
      at,
      t,
      s,
      m: (ch) => s[ch].mean,
      sd: (ch) => s[ch].std,
      valve: v,
      openFor,
      closedFor,
      sinceOpen: t - this.lastOpenStart,
      cutoff: this.cutoff && v === 'closed' ? { ago: t - this.cutoff.t, pcBefore: this.cutoff.pcBefore, openLen: this.cutoff.openLen } : null,
      pulsing: this.firing?.pulsingLogged
        ? {
            seconds: t - this.firing.start / rate,
            ...(() => {
              let pc = 0;
              let ox = 0;
              let fu = 0;
              let duty = 0;
              for (const h of this.history) {
                if (h.t <= t - 2) continue;
                pc += h.means[CH.PC];
                ox += h.means[CH.MDOT_OX];
                fu += h.means[CH.MDOT_FU];
                duty += h.means[CH.VALVE];
              }
              return duty > 0 ? { pcPerDuty: pc / duty, flowPerDuty: [ox / duty, fu / duty] as [number, number] } : { pcPerDuty: null, flowPerDuty: null };
            })(),
          }
        : null,
      recentMax: (ch, overS) => this.history.reduce((m, h) => (h.t > t - overS ? Math.max(m, h.maxes[ch]) : m), -Infinity),
      flowFull: (side) => flowFull(side),
      pcFull: () => (NOMINAL.pc_psia * (flowFull(0) + flowFull(1))) / NOMINAL_FLOW,
      firing,
      off,
      peak: input.peak,
      slope,
      past: (ch, ago) => {
        const h = [...this.history].reverse().find((x) => x.t <= t - ago);
        return h ? h.means[ch] : null;
      },
      rampSigma,
      typical,
      pcExpected: () => NOMINAL.pc_psia * (s[CH.MDOT_OX].mean + s[CH.MDOT_FU].mean) / NOMINAL_FLOW,
      pcRatio: () => {
        const flow = s[CH.MDOT_OX].mean + s[CH.MDOT_FU].mean;
        return flow > 0.2 * NOMINAL_FLOW ? s[CH.PC].mean / (NOMINAL.pc_psia * flow / NOMINAL_FLOW) : null;
      },
      thrustRatio: () => (s[CH.PC].mean > 20 ? s[CH.THRUST].mean / (THRUST_PER_PSIA * s[CH.PC].mean) : null),
      flowForTank: (side) => {
        const pt = s[side === 0 ? CH.PTANK_OX : CH.PTANK_FU].mean;
        const nominal = side === 0 ? NOMINAL.ox_gps : NOMINAL.fu_gps;
        return nominal * Math.sqrt(Math.max(0, pt - s[CH.PC].mean) / (TANK.firing[side] - NOMINAL.pc_psia));
      },
      noisy: (ch, k = BANDS.noiseK[0]) => {
        const typ = typical(ch);
        if (typ === null || ch >= NUM_RAW) return false;
        const span = RAILS[ch].span;
        return s[ch].std > k * typ + rampSigma(ch) + (k >= BANDS.noiseK[1] ? 0.005 : 0.002) * span;
      },
      isOpen: (id) => openRules.has(id),
    };

    const gone = input.absent;
    const processOk = !gone || !PROCESS_INPUTS.some((ch) => gone.has(ch));
    for (const st of this.states) {
      if (gone && (st.rule.channels.some((ch) => gone.has(ch)) || (!st.rule.sensor && !processOk))) continue;
      this.step(st, c, events);
    }
    return events;
  }

  private trackValve(v: 'open' | 'closed' | 'mixed', s: WindowStats[], t: number, at: number, events: DetectorEvent[]): void {
    const was = this.valveState;
    if (v === 'open') this.lastOpenPc = s[CH.PC].mean;
    if (was === 'open' && v !== 'open' && this.openSince !== null) {
      // the window holds the last of the open run then the shut valve: the open share of it says when the command dropped
      const w = s[CH.VALVE].n / this.rate;
      const cut = v === 'mixed' ? t - w + s[CH.VALVE].mean * w : t - w;
      this.cutoff = { t: cut, pcBefore: this.lastOpenPc, openLen: cut - (this.openSince - w) };
    } else if (v !== 'closed' && was === 'closed') this.cutoff = null; // the valve opens again
    if (v !== was) {
      if (v === 'open' || (v === 'mixed' && was === 'closed')) {
        if (was === 'closed') this.lastOpenStart = t - 0.05;
      }
      this.openSince = v === 'open' ? (was === 'mixed' ? t - 0.05 : t) : null;
      this.closedSince = v === 'closed' ? (was === 'mixed' ? t - 0.05 : t) : null;
      this.valveState = v;
    }
    // A firing episode runs from the valve first opening until it has stayed shut for EPISODE_GAP_S. Pulses
    // shorter than the 100 ms window cannot be told apart, so a pulse train is one episode with a duty cycle.
    if (v !== 'closed') {
      // the window began up to 100 ms before `at`: that is where the opening was first seen
      this.firing ??= { start: Math.max(0, at - Math.round(0.1 * this.rate)), lastOn: at, peakPc: 0, steadyLogged: false, pulsingLogged: false, duty: 0, windows: 0 };
      this.firing.lastOn = at;
    }
    const f = this.firing;
    if (f) {
      f.peakPc = Math.max(f.peakPc, s[CH.PC].max);
      if (v !== 'closed') {
        f.duty += s[CH.VALVE].mean;
        f.windows++;
      }
      const openFor = this.openSince !== null ? t - this.openSince : 0;
      if (!f.steadyLogged && v === 'open' && openFor >= STEADY_AFTER_S) {
        f.steadyLogged = true;
        events.push({ type: 'milestone', at: f.start, text: 'Main valve opened: firing' });
        events.push({ type: 'milestone', at, text: `Steady firing: Pc ${s[CH.PC].mean.toFixed(1)} psia, thrust ${s[CH.THRUST].mean.toFixed(1)} N, O/F ${s[CH.OF].mean.toFixed(3)}` });
      }
      if (!f.steadyLogged && !f.pulsingLogged && v !== 'open' && (at - f.start) / this.rate >= 2 * STEADY_AFTER_S) {
        f.pulsingLogged = true; // a second in, and never open for a whole window run: the valve is pulsing
        events.push({ type: 'milestone', at: f.start, text: 'Main valve pulsing' });
      }
      if (v === 'closed' && this.closedSince !== null && t - this.closedSince >= EPISODE_GAP_S) {
        const dur = (f.lastOn - f.start) / this.rate;
        const peak = `peak Pc ${f.peakPc.toFixed(1)} psia`;
        const text = f.steadyLogged
          ? `Main valve closed: firing lasted ${dur.toFixed(2)} s, ${peak}`
          : dur < STEADY_AFTER_S + 0.1
            ? `Short firing: ${dur.toFixed(2)} s, ${peak}`
            : `Pulsed firing: ${dur.toFixed(2)} s at about ${Math.round((100 * f.duty) / Math.max(1, f.windows))} % valve duty, ${peak}`;
        events.push({ type: 'milestone', at: f.steadyLogged ? f.lastOn : f.start, text });
        this.firing = null;
      }
    }
  }

  private step(st: RuleState, c: Ctx, events: DetectorEvent[]): void {
    const r = st.rule;
    const check = r.eval(c);
    if (check === null) {
      // the check cannot be made in this state: the anomaly stays as it is, but its causes are still weighed
      // (only once the stand has settled: a start-up or shut-down transient is no evidence either way)
      if (st.anomaly && (c.off || c.firing)) this.judge(st, c, events, null);
      return;
    }
    const persist = r.persistS ?? 0.2;
    const clear = r.clearS ?? 1;
    if (check.level > 0) {
      st.clearSince = null;
      st.since ??= c.t;
      if (!st.anomaly && c.t - st.since >= persist) {
        const a: Anomaly = {
          id: this.nextId++,
          rule: r.id,
          title: check.title ?? r.title,
          detail: check.detail ?? '',
          severity: check.level === 2 ? 'error' : 'warning',
          worst: check.level === 2 ? 'error' : 'warning',
          comp: r.comp,
          channels: r.channels,
          channelIds: r.channels.map((ch) => CHANNELS[ch].id),
          tags: r.channels.map((ch) => CHANNELS[ch].tag),
          start: Math.max(0, Math.round(st.since * this.rate)),
          lastSeen: c.at,
          end: null,
          candidates: r.candidates.map((d) => ({
            mode: d.mode, name: FAILURE_MODES[d.mode].name, summary: FAILURE_MODES[d.mode].summary,
            ...(d.on !== undefined ? { on: d.on, onTag: CHANNELS[d.on].tag } : {}),
            because: d.because, verdict: 'possible', why: '', at: c.at,
          })),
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
        a.lastSeen = c.at;
        if (check.title) a.title = check.title;
        if (check.detail) a.detail = check.detail;
        const sev: Severity = check.level === 2 ? 'error' : 'warning';
        if (sev === 'error' && a.worst === 'warning') {
          a.worst = 'error';
          events.push({ type: 'escalated', at: c.at, anomaly: a });
        }
        a.severity = sev;
      }
    } else {
      st.since = null;
      if (st.anomaly) {
        st.clearSince ??= c.t;
        if (c.t - st.clearSince >= clear) {
          const a = st.anomaly;
          a.end = c.at;
          st.anomaly = null;
          events.push({ type: 'cleared', at: c.at, anomaly: a });
        }
      }
    }
    if (st.anomaly) this.judge(st, c, events, check.level > 0);
  }

  /** Re-run every candidate's evidence test; a verdict changes once its evidence has held VERDICT_HOLD_S. */
  private judge(st: RuleState, c: Ctx, events: DetectorEvent[], now: boolean | null): void {
    const a = st.anomaly!;
    st.rule.candidates.forEach((def, i) => {
      const cand = a.candidates[i];
      if (cand.verdict === 'ruled-out' || !def.test || now === false) return; // evidence from after the anomaly went away proves nothing about its cause
      const res = def.test(c, now);
      const key = def.mode + ':' + i;
      if (!res || res.verdict === cand.verdict) {
        st.pending.delete(key as FailureModeId);
        if (res) cand.why = res.why;
        return;
      }
      const hold = st.rule.holdS ?? VERDICT_HOLD_S;
      const p = st.pending.get(key as FailureModeId);
      if (hold > 0 && (!p || p.verdict !== res.verdict)) {
        st.pending.set(key as FailureModeId, { verdict: res.verdict, since: c.t, why: res.why });
        return;
      }
      if (p && c.t - p.since < hold) {
        p.why = res.why;
        return;
      }
      st.pending.delete(key as FailureModeId);
      cand.verdict = res.verdict;
      cand.why = res.why;
      cand.at = c.at;
      events.push({ type: res.verdict, at: c.at, anomaly: a, candidate: cand });
    });
    const left = a.candidates.filter((x) => x.verdict !== 'ruled-out');
    if (a.candidates.length > 1 && left.length === 1 && left[0].verdict === 'possible') {
      Object.assign(left[0], { verdict: 'likely', why: 'every other cause has been ruled out', at: c.at });
      events.push({ type: 'likely', at: c.at, anomaly: a, candidate: left[0] });
    }
  }
}

/** Candidates in reading order: likely, then possible, then ruled out (each in catalogue order). */
export function rankCandidates(list: Candidate[]): Candidate[] {
  const order: Record<Verdict, number> = { likely: 0, possible: 1, 'ruled-out': 2 };
  return list.map((c, i) => [c, i] as const).sort((x, y) => order[x[0].verdict] - order[y[0].verdict] || x[1] - y[1]).map(([c]) => c);
}

/** Every rule the detector runs, for tests and documentation. */
export function allRules(): Array<{ id: string; title: string; comp: ComponentId; candidates: FailureModeId[] }> {
  return RULES_FOR_TESTS().map((r) => ({ id: r.id, title: r.title, comp: r.comp, candidates: r.candidates.map((c) => c.mode) }));
}
