/**
 * Channel map for a vacuum hot-fire stand testing a ~100 lbf-class (445 N)
 * MMH / MON-3 bipropellant thruster.
 *
 * Channels 0–15 are "raw" DAQ channels: they arrive as 16-bit ADC counts and the
 * GPU converts them to engineering units (EU) with a calibration polynomial.
 * Channels 16–18 are "derived": the GPU computes them per-sample from the raw
 * channels after calibration.
 */

export const ADC_MAX = 65535;

/** Channel indices. These are also passed into the WGSL shaders as override constants. */
export const CH = {
  PC: 0,
  PINJ_OX: 1,
  PINJ_FU: 2,
  PTANK_OX: 3,
  PTANK_FU: 4,
  MDOT_OX: 5,
  MDOT_FU: 6,
  THRUST: 7,
  T_WALL: 8,
  T_THROAT: 9,
  T_OX_FEED: 10,
  T_FU_FEED: 11,
  ACC_X: 12,
  ACC_Y: 13,
  P_CELL: 14,
  VALVE: 15,
  OF: 16,
  ISP: 17,
  CSTAR: 18,
} as const;

export const NUM_RAW = 16;
export const NUM_CH = 19;

/** Calibration polynomial: EU = c0 + c1·x + c2·x² + c3·x³, where x = raw ADC counts. */
export type Calibration = [c0: number, c1: number, c2: number, c3: number];

export type Group = 'pressure' | 'flow' | 'thrust' | 'temperature' | 'vibration' | 'facility' | 'derived';

export interface ChannelDef {
  tag: string;
  name: string;
  unit: string;
  group: Group;
  cal: Calibration;
  /** Redlines. A sample is an exceedance if value < lo or value > hi. ±Infinity = no limit. */
  limits: { lo: number; hi: number };
  /** Smallest half-span the chart autoscale will zoom to, so pure noise is not blown up. */
  minHalfSpan: number;
  /** Decimals to show in readouts. */
  decimals: number;
}

const NONE = Infinity;

/** Linear transducer: 0 counts → lo, 65535 counts → hi. */
export function linearCal(lo: number, hi: number): Calibration {
  return [lo, (hi - lo) / ADC_MAX, 0, 0];
}

/**
 * Mildly non-linear sensor (e.g. a thermocouple after cold-junction compensation):
 * with u = x / 65535,  EU = lo + 0.9·(hi−lo)·u + 0.1·(hi−lo)·u²
 */
export function quadraticCal(lo: number, hi: number): Calibration {
  const span = hi - lo;
  return [lo, (0.9 * span) / ADC_MAX, (0.1 * span) / (ADC_MAX * ADC_MAX), 0];
}

/** Inverse calibration used by the simulator to turn a physical value into ADC counts. */
export function euToCounts(cal: Calibration, eu: number): number {
  const [c0, c1, c2] = cal;
  let x: number;
  if (c2 === 0) {
    x = (eu - c0) / c1;
  } else {
    // c2·x² + c1·x + (c0 − eu) = 0, positive root
    const disc = c1 * c1 - 4 * c2 * (c0 - eu);
    x = (-c1 + Math.sqrt(Math.max(0, disc))) / (2 * c2);
  }
  return Math.min(ADC_MAX, Math.max(0, Math.round(x)));
}

/** Evaluate a calibration polynomial in float64 (CPU reference). */
export function evalCal(cal: Calibration, x: number): number {
  const [c0, c1, c2, c3] = cal;
  return c0 + x * (c1 + x * (c2 + x * c3));
}

const IDENTITY: Calibration = [0, 1, 0, 0];

export const CHANNELS: ChannelDef[] = [
  { tag: 'PC', name: 'Chamber pressure', unit: 'psia', group: 'pressure', cal: linearCal(0, 300), limits: { lo: -NONE, hi: 160 }, minHalfSpan: 2, decimals: 1 },
  { tag: 'PINJ-OX', name: 'Ox injector pressure', unit: 'psia', group: 'pressure', cal: linearCal(0, 500), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 2, decimals: 1 },
  { tag: 'PINJ-FU', name: 'Fuel injector pressure', unit: 'psia', group: 'pressure', cal: linearCal(0, 500), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 2, decimals: 1 },
  { tag: 'PT-OX', name: 'Ox run-tank pressure', unit: 'psia', group: 'pressure', cal: linearCal(0, 500), limits: { lo: 200, hi: 300 }, minHalfSpan: 2, decimals: 1 },
  { tag: 'PT-FU', name: 'Fuel run-tank pressure', unit: 'psia', group: 'pressure', cal: linearCal(0, 500), limits: { lo: 200, hi: 300 }, minHalfSpan: 2, decimals: 1 },
  { tag: 'FM-OX', name: 'Ox mass flow (MON-3)', unit: 'g/s', group: 'flow', cal: linearCal(-10, 200), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 1, decimals: 1 },
  { tag: 'FM-FU', name: 'Fuel mass flow (MMH)', unit: 'g/s', group: 'flow', cal: linearCal(-10, 200), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 1, decimals: 1 },
  { tag: 'LC-F', name: 'Thrust (load cell)', unit: 'N', group: 'thrust', cal: linearCal(-200, 1000), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 5, decimals: 1 },
  { tag: 'TC-WALL', name: 'Chamber wall temperature', unit: '°C', group: 'temperature', cal: quadraticCal(-50, 1400), limits: { lo: -NONE, hi: 1000 }, minHalfSpan: 2, decimals: 0 },
  { tag: 'TC-THR', name: 'Throat temperature', unit: '°C', group: 'temperature', cal: quadraticCal(-50, 1400), limits: { lo: -NONE, hi: 1250 }, minHalfSpan: 2, decimals: 0 },
  { tag: 'TC-OXF', name: 'Ox feed temperature', unit: '°C', group: 'temperature', cal: linearCal(-50, 100), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 0.5, decimals: 2 },
  { tag: 'TC-FUF', name: 'Fuel feed temperature', unit: '°C', group: 'temperature', cal: linearCal(-50, 100), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 0.5, decimals: 2 },
  { tag: 'ACC-X', name: 'Injector vibration, X', unit: 'g', group: 'vibration', cal: linearCal(-100, 100), limits: { lo: -25, hi: 25 }, minHalfSpan: 1, decimals: 2 },
  { tag: 'ACC-Y', name: 'Injector vibration, Y', unit: 'g', group: 'vibration', cal: linearCal(-100, 100), limits: { lo: -25, hi: 25 }, minHalfSpan: 1, decimals: 2 },
  { tag: 'P-CELL', name: 'Vacuum cell pressure', unit: 'torr', group: 'facility', cal: linearCal(0, 50), limits: { lo: -NONE, hi: 20 }, minHalfSpan: 0.5, decimals: 2 },
  { tag: 'FV-CMD', name: 'Main valve command', unit: '', group: 'facility', cal: linearCal(0, 1), limits: { lo: -NONE, hi: NONE }, minHalfSpan: 0.5, decimals: 0 },
  // ── derived on the GPU ─────────────────────────────────────────────────────
  { tag: 'O/F', name: 'Mixture ratio (ox / fuel)', unit: '', group: 'derived', cal: IDENTITY, limits: { lo: -NONE, hi: 2.1 }, minHalfSpan: 0.05, decimals: 3 },
  { tag: 'ISP', name: 'Specific impulse', unit: 's', group: 'derived', cal: IDENTITY, limits: { lo: -NONE, hi: NONE }, minHalfSpan: 5, decimals: 1 },
  { tag: 'C*', name: 'Characteristic velocity', unit: 'm/s', group: 'derived', cal: IDENTITY, limits: { lo: -NONE, hi: NONE }, minHalfSpan: 20, decimals: 0 },
];

/** Engine / stand constants used by the derived-quantity shader. */
export const ENGINE = {
  /** Nozzle throat area, m² (Dt ≈ 18.9 mm). */
  throatArea_m2: 2.8e-4,
  /**
   * Below this flow (g/s, per propellant; ~10–18 % of nominal) the engine is considered "off"
   * and derived values are 0. Near zero flow, O/F and Isp are ratios of noise and would
   * otherwise spike and trip false redlines during start-up and shutdown transients.
   */
  minFlow_gps: 10,
  /** Standard gravity, m/s². */
  g0: 9.80665,
  /** 1 psi in pascals. */
  psiToPa: 6894.757293168,
};
