/**
 * Fault library for the Game Master.
 *
 * Each entry describes one failure the simulator can produce: what it is, the
 * knobs the Game Master can turn, and the clues an operator watching the
 * telemetry should be able to find. The physics lives in hotfire.ts; this file
 * is only the catalogue and the data types that travel between the pages.
 */
import { CHANNELS, NUM_RAW } from '../../shared/channels';

export type FaultKind =
  | 'sensor-open'
  | 'sensor-stuck'
  | 'sensor-drift'
  | 'sensor-bias'
  | 'sensor-noise'
  | 'sensor-intermittent'
  | 'leak'
  | 'clog'
  | 'cavitation'
  | 'gas-ingestion'
  | 'regulator'
  | 'valve'
  | 'hard-start'
  | 'chug'
  | 'acoustic'
  | 'no-light'
  | 'throat-erosion'
  | 'cooling-loss'
  | 'loose-mount'
  | 'vibration'
  | 'vacuum-pump';

export type FaultCategory = 'Sensors & DAQ' | 'Feed system' | 'Combustion' | 'Engine & stand hardware' | 'Facility';
export const CATEGORIES: FaultCategory[] = ['Sensors & DAQ', 'Feed system', 'Combustion', 'Engine & stand hardware', 'Facility'];

export type ParamValue = number | string;

export type ParamDef =
  | { key: string; label: string; type: 'number'; min: number; max: number; step: number; unit: string; default: number }
  | { key: string; label: string; type: 'choice'; options: Array<{ value: string; label: string }>; default: string };

export interface FaultTiming {
  /**
   * 'now': as soon as any delay has passed. 'next-ignition': at the next main-valve opening.
   * 'firing': whenever the valve is open (immediately if the engine is already firing).
   */
  start: 'now' | 'next-ignition' | 'firing';
  /** Seconds to wait after the fault is added before the start condition is checked. */
  delayS: number;
  /** Seconds for the fault to grow from nothing to full strength (0 = all at once). */
  rampS: number;
  /** Seconds the fault lasts once active (0 = until cleared). */
  durationS: number;
  /** End the fault when the engine shuts down (not in the gaps of a pulse train). */
  endAtShutdown: boolean;
}

export interface FaultDef {
  kind: FaultKind;
  category: FaultCategory;
  name: string;
  /** What physically goes wrong. */
  summary: string;
  /** What an operator watching the viewer should be able to spot. */
  clues: string;
  params: ParamDef[];
  timing: FaultTiming;
}

export interface FaultSpec {
  kind: FaultKind;
  params: Record<string, ParamValue>;
  timing: FaultTiming;
}

export type FaultState = 'armed' | 'active' | 'ended';

/** A fault as the simulator reports it, safe to send between pages. */
export interface FaultSnapshot extends FaultSpec {
  uid: string;
  state: FaultState;
  /** 0 → 1 while ramping in. */
  level: number;
  /** Simulator time when it was added, seconds. */
  addedAt: number;
  /** Seconds since it became active, or null if it has not started. */
  activeFor: number | null;
  /** Who added it: 'gm' (the fault library) or 'quick' (the one-click anomaly buttons). */
  source: string;
}

const UNTIL_CLEARED: FaultTiming = { start: 'now', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: false };

const SIDE = { key: 'side', label: 'Propellant', type: 'choice', default: 'ox', options: [{ value: 'ox', label: 'Oxidiser (MON-3)' }, { value: 'fu', label: 'Fuel (MMH)' }] } as const satisfies ParamDef;
const CHANNEL = (def: number): ParamDef => ({
  key: 'channel',
  label: 'Sensor',
  type: 'choice',
  default: String(def),
  // every raw channel except the valve command, which is a digital output, not a sensor
  options: CHANNELS.slice(0, NUM_RAW - 1).map((c, i) => ({ value: String(i), label: `${c.tag} · ${c.name}` })),
});

export const FAULTS: FaultDef[] = [
  // ── sensors & DAQ ─────────────────────────────────────────────────────────
  {
    kind: 'sensor-open',
    category: 'Sensors & DAQ',
    name: 'Sensor open circuit',
    summary: 'A broken wire or failed transducer. The channel pins to one end of the ADC range.',
    clues: 'The channel jumps to a flat line at full scale (or zero) with no noise, while related channels look normal. It may trip a redline that the physics does not support.',
    params: [CHANNEL(8), { key: 'rail', label: 'Fails to', type: 'choice', default: 'high', options: [{ value: 'high', label: 'Full scale (thermocouple burn-out)' }, { value: 'low', label: 'Zero' }] }],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'sensor-stuck',
    category: 'Sensors & DAQ',
    name: 'Frozen sensor',
    summary: 'The channel holds the value it had when the fault started, e.g. a hung signal conditioner.',
    clues: 'A perfectly flat trace with σ = 0, which no real sensor produces. It no longer follows the valve or the other channels.',
    params: [CHANNEL(0)],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'sensor-drift',
    category: 'Sensors & DAQ',
    name: 'Sensor drift',
    summary: 'The reading creeps away from the truth at a steady rate, e.g. a thermal zero shift in a pressure transducer.',
    clues: 'A slow ramp on one channel that the physics does not explain: the redundant or related channels stay put.',
    params: [CHANNEL(3), { key: 'rate', label: 'Drift rate', type: 'number', min: -20, max: 20, step: 0.5, unit: 'EU/s', default: 5 }],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'sensor-bias',
    category: 'Sensors & DAQ',
    name: 'Calibration error',
    summary: 'Wrong calibration coefficients were loaded: a gain error and an offset.',
    clues: 'The channel is steady but wrong. Derived values that use it (O/F, Isp, c*) move, and it disagrees with channels that should match it.',
    params: [
      CHANNEL(5),
      { key: 'gain', label: 'Gain error', type: 'number', min: -30, max: 30, step: 1, unit: '%', default: 10 },
      { key: 'offset', label: 'Offset', type: 'number', min: -50, max: 50, step: 0.5, unit: 'EU', default: 0 },
    ],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'sensor-noise',
    category: 'Sensors & DAQ',
    name: 'Ground loop / EMI pickup',
    summary: 'A ground loop or a nearby power cable puts mains hum and broadband noise on the channel.',
    clues: 'σ on one channel jumps while its mean stays the same. The trace thickens with a regular ripple at the mains frequency and its 3rd harmonic.',
    params: [
      CHANNEL(7),
      { key: 'amplitude', label: 'Amplitude', type: 'number', min: 0.2, max: 10, step: 0.1, unit: '% of span', default: 2 },
      { key: 'hz', label: 'Mains frequency', type: 'choice', default: '60', options: [{ value: '60', label: '60 Hz' }, { value: '50', label: '50 Hz' }] },
    ],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'sensor-intermittent',
    category: 'Sensors & DAQ',
    name: 'Intermittent connector',
    summary: 'A loose connector makes and breaks contact, so the channel glitches to a rail for a few milliseconds at a time.',
    clues: 'Narrow spikes to full scale or zero on one channel. The min/max envelope shows them even when they are a single sample wide.',
    params: [CHANNEL(9), { key: 'rate', label: 'Glitches', type: 'number', min: 0.5, max: 30, step: 0.5, unit: 'per s', default: 4 }],
    timing: UNTIL_CLEARED,
  },

  // ── feed system ───────────────────────────────────────────────────────────
  {
    kind: 'leak',
    category: 'Feed system',
    name: 'Propellant leak',
    summary: 'Propellant escapes into the vacuum cell, either from the feed line (always) or from the injector manifold (only while the valve is open).',
    clues: 'Feed-line leak: the flowmeter reads flow with the valve shut, the run tank sags and P-CELL rises between firings. Manifold leak: the flowmeter looks normal but Pc, thrust, Isp and c* are low for the metered flow, and P-CELL runs high.',
    params: [
      SIDE,
      { key: 'location', label: 'Location', type: 'choice', default: 'feed', options: [{ value: 'feed', label: 'Feed line (upstream of main valve)' }, { value: 'manifold', label: 'Injector manifold (downstream)' }] },
      { key: 'rate', label: 'Leak rate', type: 'number', min: 1, max: 40, step: 1, unit: 'g/s', default: 12 },
    ],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'clog',
    category: 'Feed system',
    name: 'Clog / partial blockage',
    summary: 'Debris or frozen propellant restricts one side. The location decides which pressures move.',
    clues: 'Flow on one side drops, so O/F moves (fuel clog → O/F redline) and Pc falls. A filter clog lowers the injector pressure; clogged injector orifices raise it toward tank pressure.',
    params: [
      { ...SIDE, default: 'fu' },
      { key: 'location', label: 'Location', type: 'choice', default: 'filter', options: [{ value: 'filter', label: 'Feed filter' }, { value: 'injector', label: 'Injector orifices' }] },
      { key: 'severity', label: 'Flow reduction', type: 'number', min: 5, max: 80, step: 1, unit: '%', default: 28 },
    ],
    timing: { ...UNTIL_CLEARED, rampS: 1.5 },
  },
  {
    kind: 'cavitation',
    category: 'Feed system',
    name: 'Cavitation',
    summary: 'Pressure at a venturi or valve falls to the propellant’s vapour pressure. Vapour bubbles form and collapse.',
    clues: 'Flow on one side drops and becomes ragged (σ up several times), injector pressure flickers, and high-frequency crackle around 5.5 kHz appears in the vibration spectrum. Only while propellant is flowing.',
    params: [SIDE, { key: 'intensity', label: 'Intensity', type: 'number', min: 10, max: 100, step: 5, unit: '%', default: 60 }],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'gas-ingestion',
    category: 'Feed system',
    name: 'Helium ingestion',
    summary: 'Helium pressurant gets into one propellant line. Bubbly: helium dissolved in the propellant comes out of solution as fine bubbles. Slugs: pockets of ullage gas are drawn into the outlet (a failed diaphragm or a sloshing tank) and pass through in bursts.',
    clues: 'The turbine flowmeter counts gas as liquid, so it reads about normal while less propellant actually reaches the chamber. Pc and thrust fall and turn rough at low frequency; Isp and c* (computed from the metered flow) come out low, but O/F looks normal. Unlike a manifold leak, P-CELL stays normal. Slugs show as sharp, brief Pc dropouts with flowmeter spikes.',
    params: [
      SIDE,
      { key: 'mode', label: 'Form', type: 'choice', default: 'bubbly', options: [{ value: 'bubbly', label: 'Bubbly (dissolved helium coming out)' }, { value: 'slug', label: 'Gas slugs (ullage drawn into the outlet)' }] },
      { key: 'void', label: 'Gas fraction (bubbly)', type: 'number', min: 2, max: 50, step: 1, unit: '% by volume', default: 15 },
      { key: 'rate', label: 'Slugs (slug mode)', type: 'number', min: 0.5, max: 10, step: 0.5, unit: 'per s', default: 3 },
    ],
    timing: { ...UNTIL_CLEARED, rampS: 1 },
  },
  {
    kind: 'regulator',
    category: 'Feed system',
    name: 'Pressurant regulator failure',
    summary: 'The helium regulator fails open (tank pressure creeps up) or droops (tank pressure sags).',
    clues: 'A run-tank pressure walks toward and through its redline. Flow on that side follows √ΔP, so O/F and Pc move with it.',
    params: [
      { ...SIDE, options: [...SIDE.options, { value: 'both', label: 'Both (common regulator)' }] },
      { key: 'mode', label: 'Failure', type: 'choice', default: 'creep', options: [{ value: 'creep', label: 'Fails open (overpressure)' }, { value: 'droop', label: 'Droops (underpressure)' }] },
      { key: 'magnitude', label: 'Pressure change', type: 'number', min: 5, max: 120, step: 5, unit: 'psi', default: 60 },
    ],
    timing: { ...UNTIL_CLEARED, rampS: 4 },
  },
  {
    kind: 'valve',
    category: 'Feed system',
    name: 'Main valve malfunction',
    summary: 'The main propellant valve sticks part-open, actuates slowly, or fails to close on cutoff.',
    clues: 'FV-CMD shows the command, not the valve position. Stuck part-open: Pc and flows plateau low. Slow: start-up and shutdown edges smear out, pulses never reach full Pc. Fails to close: flow and Pc continue after FV-CMD drops to 0.',
    params: [
      { key: 'mode', label: 'Failure', type: 'choice', default: 'fail-close', options: [{ value: 'fail-close', label: 'Fails to close' }, { value: 'stuck', label: 'Sticks part-open' }, { value: 'slow', label: 'Slow actuation' }] },
      { key: 'position', label: 'Stuck position', type: 'number', min: 5, max: 95, step: 5, unit: '% open', default: 30 },
      { key: 'stroke', label: 'Stroke time (slow mode)', type: 'number', min: 10, max: 500, step: 10, unit: 'ms', default: 120 },
    ],
    timing: UNTIL_CLEARED,
  },

  // ── combustion ────────────────────────────────────────────────────────────
  {
    kind: 'hard-start',
    category: 'Combustion',
    name: 'Hard start',
    summary: 'Ignition is late, propellant pools in the chamber, then lights all at once.',
    clues: 'A sharp Pc spike over the 160 psia redline in the first few milliseconds of a firing, a thrust kick, the load cell ringing, and a vibration burst.',
    params: [
      { key: 'spike', label: 'Pressure spike', type: 'number', min: 20, max: 250, step: 5, unit: 'psia', default: 140 },
      { key: 'delay', label: 'Ignition delay', type: 'number', min: 1, max: 30, step: 1, unit: 'ms', default: 6 },
    ],
    timing: { start: 'next-ignition', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: true },
  },
  {
    kind: 'chug',
    category: 'Combustion',
    name: 'Chugging (low-frequency instability)',
    summary: 'The feed system and chamber couple and oscillate together, typically at 100–300 Hz.',
    clues: 'A large sinusoid on Pc and thrust, with the injector pressures swinging against it. A tone appears low in the vibration spectrum.',
    params: [
      { key: 'hz', label: 'Frequency', type: 'number', min: 40, max: 400, step: 5, unit: 'Hz', default: 180 },
      { key: 'amplitude', label: 'Amplitude', type: 'number', min: 2, max: 40, step: 1, unit: '% of Pc', default: 15 },
    ],
    timing: { ...UNTIL_CLEARED, rampS: 0.5 },
  },
  {
    kind: 'acoustic',
    category: 'Combustion',
    name: 'Acoustic combustion instability',
    summary: 'A high-frequency chamber acoustic mode (e.g. first tangential) locks in with the combustion. It scrubs the wall and can burn through in seconds.',
    clues: 'A strong narrow peak in the vibration spectrum at the mode frequency, accelerometers over their ±25 g redlines, Pc σ up sharply, and wall and throat temperatures climbing toward their redlines.',
    params: [
      { key: 'hz', label: 'Mode frequency', type: 'number', min: 2500, max: 9500, step: 50, unit: 'Hz', default: 6200 },
      { key: 'amplitude', label: 'Amplitude', type: 'number', min: 2, max: 40, step: 1, unit: '% of Pc', default: 20 },
    ],
    timing: { ...UNTIL_CLEARED, rampS: 0.3 },
  },
  {
    kind: 'no-light',
    category: 'Combustion',
    name: 'Ignition failure (no light)',
    summary: 'Propellants flow but do not burn, e.g. frozen oxidiser or contaminated fuel.',
    clues: 'Normal flows and valve command, but Pc stays at a few psia, thrust near zero, temperatures do not rise, and P-CELL climbs. Isp and c* collapse.',
    params: [],
    timing: { start: 'next-ignition', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: true },
  },

  // ── engine & stand hardware ───────────────────────────────────────────────
  {
    kind: 'throat-erosion',
    category: 'Engine & stand hardware',
    name: 'Throat erosion',
    summary: 'The nozzle throat ablates and gets wider while the engine fires.',
    clues: 'Pc falls steadily at constant flow while thrust barely moves. c* (computed with the design throat area) falls with Pc.',
    params: [{ key: 'rate', label: 'Area growth', type: 'number', min: 0.5, max: 20, step: 0.5, unit: '% per s firing', default: 4 }],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'cooling-loss',
    category: 'Engine & stand hardware',
    name: 'Loss of film cooling',
    summary: 'A blocked film-cooling orifice lets a hot streak reach the chamber wall.',
    clues: 'TC-WALL and TC-THR climb well past their normal firing temperatures and through their redlines, with Pc, flows and thrust all normal.',
    params: [{ key: 'extra', label: 'Extra wall heating', type: 'number', min: 50, max: 600, step: 10, unit: '°C', default: 350 }],
    timing: { ...UNTIL_CLEARED, rampS: 2 },
  },
  {
    kind: 'loose-mount',
    category: 'Engine & stand hardware',
    name: 'Loose thrust-stand mount',
    summary: 'A loose bolt in the thrust-stand flexure lowers its stiffness and damping.',
    clues: 'Thrust rings longer and at a lower frequency after every start, stop and pulse. The mean thrust is still right.',
    params: [{ key: 'hz', label: 'New natural frequency', type: 'number', min: 20, max: 100, step: 5, unit: 'Hz', default: 45 }],
    timing: UNTIL_CLEARED,
  },
  {
    kind: 'vibration',
    category: 'Engine & stand hardware',
    name: 'Mysterious vibration',
    summary: 'An unexplained tone on the injector accelerometers: a loose fitting, a facility pump, or a cracked bracket.',
    clues: 'A new narrow peak in the vibration spectrum that does not match the known 2.1 kHz and 3.65 kHz resonances. "Always" means it is there with the engine off, so it is not from combustion.',
    params: [
      { key: 'hz', label: 'Frequency', type: 'number', min: 20, max: 9500, step: 5, unit: 'Hz', default: 780 },
      { key: 'amplitude', label: 'Amplitude', type: 'number', min: 0.2, max: 30, step: 0.2, unit: 'g', default: 6 },
      { key: 'axis', label: 'Axis', type: 'choice', default: 'x', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }, { value: 'both', label: 'X and Y' }] },
      { key: 'source', label: 'Present', type: 'choice', default: 'always', options: [{ value: 'always', label: 'Always (facility / structure)' }, { value: 'firing', label: 'Only while firing' }] },
      { key: 'wander', label: 'Frequency wander', type: 'number', min: 0, max: 20, step: 1, unit: '%', default: 0 },
    ],
    timing: UNTIL_CLEARED,
  },

  // ── facility ──────────────────────────────────────────────────────────────
  {
    kind: 'vacuum-pump',
    category: 'Facility',
    name: 'Vacuum pump trip',
    summary: 'The cell’s vacuum pumps stop. Exhaust and outgassing accumulate in the cell.',
    clues: 'P-CELL stops recovering and climbs through its 20 torr redline while firing. Thrust falls by back-pressure × nozzle exit area even though Pc is normal.',
    params: [],
    timing: UNTIL_CLEARED,
  },
];

export const FAULT_BY_KIND = Object.fromEntries(FAULTS.map((f) => [f.kind, f])) as Record<FaultKind, FaultDef>;

/** A spec with every parameter at its default. */
export function defaultSpec(kind: FaultKind): FaultSpec {
  const def = FAULT_BY_KIND[kind];
  return { kind, params: Object.fromEntries(def.params.map((p) => [p.key, p.default])), timing: { ...def.timing } };
}

/** Parameter value, falling back to the default. */
export function param(spec: FaultSpec, key: string): ParamValue {
  if (key in spec.params) return spec.params[key];
  const p = FAULT_BY_KIND[spec.kind].params.find((q) => q.key === key);
  if (!p) throw new Error(`${spec.kind} has no parameter "${key}"`);
  return p.default;
}

/** One-line human summary of the parameters, e.g. "TC-WALL · Full scale (thermocouple burn-out)". */
export function describeParams(spec: FaultSpec): string {
  const def = FAULT_BY_KIND[spec.kind];
  return def.params
    .map((p) => {
      const v = param(spec, p.key);
      if (p.type === 'choice') {
        const o = p.options.find((q) => q.value === String(v));
        return p.key === 'channel' ? CHANNELS[Number(v)].tag : (o?.label ?? String(v));
      }
      return `${p.label.toLowerCase()} ${v} ${p.unit}`;
    })
    .join(' · ');
}

/** One-line summary of when the fault starts and stops. */
export function describeTiming(t: FaultTiming): string {
  const start = t.start === 'next-ignition' ? 'next ignition' : t.start === 'firing' ? 'when firing' : 'now';
  const parts = [t.delayS > 0 ? `starts ${start} after ${t.delayS} s` : `starts ${start}`];
  if (t.rampS > 0) parts.push(`ramps in over ${t.rampS} s`);
  if (t.durationS > 0) parts.push(`lasts ${t.durationS} s`);
  if (t.endAtShutdown) parts.push('ends at shutdown');
  if (!t.durationS && !t.endAtShutdown) parts.push('until cleared');
  return parts.join(' · ');
}
