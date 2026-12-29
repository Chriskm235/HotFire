/**
 * What a healthy stand looks like, for the failure detector.
 *
 * HotFire's own expectations: the stand's datasheet numbers (shared/operating-point.ts)
 * plus the normal noise of each channel, measured on fault-free runs. The detector
 * flags readings that leave these bands, or that disagree with each other in ways
 * the physics does not allow. Nothing here knows which fault, if any, a source is
 * simulating.
 */
import { CH, CHANNELS, NUM_RAW, evalCal } from '../../shared/channels';
import { FEED_MODEL, NOMINAL, nominalPerformance } from '../../shared/operating-point';

/** Total propellant flow at the nominal point, g/s. */
export const NOMINAL_FLOW = NOMINAL.ox_gps + NOMINAL.fu_gps;
/** Thrust per psia of chamber pressure at the nominal point (vacuum Cf × throat area), N/psia. */
export const THRUST_PER_PSIA = nominalPerformance().thrust_N / NOMINAL.pc_psia;
/** Nominal mixture ratio. */
export const NOMINAL_OF = NOMINAL.ox_gps / NOMINAL.fu_gps;

/** Seconds the valve must stay open before the engine counts as firing steadily. */
export const STEADY_AFTER_S = 0.5;
/** Seconds the valve must stay shut before the engine counts as settled off. */
export const SETTLED_AFTER_S = 1.0;

/**
 * Typical noise (σ over the detector's 100 ms window) of each raw channel, [engine off, firing
 * steadily], measured on fault-free runs. null: not judged in that state (a thermocouple heating
 * at hundreds of °C/s, the valve command, the cell pressure while it pumps down).
 */
export const TYPICAL_SIGMA: ReadonlyArray<readonly [number | null, number | null]> = [
  [0, 1.2], // PC: in the vacuum cell it reads 0 psia (the bottom of its range) when off
  [0.17, 1.2], // PINJ-OX
  [0.17, 1.2], // PINJ-FU
  [0.25, 0.25], // PT-OX
  [0.25, 0.25], // PT-FU
  [0.15, 0.58], // FM-OX
  [0.15, 0.37], // FM-FU
  [0.6, 1.2], // LC-F
  [0.4, null], // TC-WALL
  [0.4, null], // TC-THR
  [0.03, 0.03], // TC-OXF
  [0.03, 0.03], // TC-FUF
  [0.021, 1.7], // ACC-X
  [0.021, 1.7], // ACC-Y
  [null, null], // P-CELL
  [null, null], // FV-CMD
];

/** The ends of each raw channel's range: what it reads at 0 and at full-scale ADC counts. */
export const RAILS = CHANNELS.slice(0, NUM_RAW).map((c) => {
  const lo = evalCal(c.cal, 0);
  const hi = evalCal(c.cal, 65535);
  return { lo, hi, span: hi - lo };
});

/** Bands and thresholds the rules use. Fractions are of the expected value. */
export const BANDS = {
  /** Chamber pressure against the metered flow (c* constant): warning, error. */
  pcForFlow: [0.05, 0.25],
  /** Below this fraction of the expected Pc there is no real combustion. */
  noCombustion: 0.3,
  /** Thrust against chamber pressure: warning, error. */
  thrustForPc: [0.08, 0.2],
  /** One side's flow against nominal while firing steadily: warning, error. */
  flow: [0.08, 0.2],
  /** Run-tank pressure against regulated pressure, psi: warning, error (the redlines also make it an error). */
  tankPsi: [8, 25],
  /** Flow read with the valve shut, g/s: warning, error. */
  flowShutGps: [3, 8],
  /** Chamber pressure with the valve shut, psia (combustion continuing). */
  pcShutPsia: 15,
  /** Warning margins below the temperature redlines, °C (wall ≈ 960 °C and throat ≈ 1150 °C in a normal burn). */
  wallWarnC: 980,
  throatWarnC: 1180,
  /** Wall temperature that a lit engine passes within a second of firing, °C. */
  litWallC: 150,
  /** Cell pressure, torr: warning (normal firing tops out near 7.3), and rising while shut, torr/s. */
  cellWarnTorr: 10,
  cellRiseTorrPerS: 0.3,
  /** Noise: warning above k₁ × typical (+ 0.2 % of span), error above k₂ × typical (+ 0.5 %). */
  noiseK: [4, 12],
  /** Accelerometer spectrum peak, g, above which a tone is not the stand's own resonance (they peak below 1 g). */
  toneG: 2,
  /** Seconds after a valve opening in which a Pc spike over the redline counts as a hard start. */
  hardStartS: 0.3,
  /** Pulse peaks below this fraction of the fully open Pc for the tank pressures fall short. Healthy 50 ms pulses reach it. */
  pulsePeak: 0.85,
  /** Pc per unit of valve duty within this fraction of the fully open Pc: each pulse delivers its full impulse. */
  pulseImpulse: 0.12,
  /** A pulse train's O/F within the first fraction of nominal is normal (both propellants together); beyond the second, one side is short. */
  pulseOfSkew: [0.05, 0.1],
  /** A flowmeter's 100 ms maximum over this multiple of its mean is a spike (healthy firing stays under 1.03, cavitation 1.12). */
  fmSpike: 1.18,
  /** Pc's 100 ms minimum under this fraction of its mean is a dropout (healthy firing stays above 0.96). */
  pcDip: 0.88,
} as const;

/** Regulated run-tank pressure, psia: [ox, fuel] with no flow, and while firing. */
export const TANK = { set: FEED_MODEL.tankSet, firing: FEED_MODEL.tankFiring } as const;

/** The stand's known structural resonances on the injector accelerometers, Hz. A peak at one of these is normal. */
export const KNOWN_RESONANCES_HZ = [2100, 3650];
/** Mains frequencies and how close a peak must be to one of their first harmonics to count as hum, Hz. */
export const MAINS_HZ = [50, 60];

/** Channels whose readings move together when something real happens (a sensor fault moves only its own). */
export const COUPLED: Partial<Record<number, number[]>> = {
  [CH.PC]: [CH.PINJ_OX, CH.PINJ_FU, CH.THRUST],
  [CH.PINJ_OX]: [CH.PC, CH.MDOT_OX],
  [CH.PINJ_FU]: [CH.PC, CH.MDOT_FU],
  [CH.MDOT_OX]: [CH.PINJ_OX, CH.PC],
  [CH.MDOT_FU]: [CH.PINJ_FU, CH.PC],
  [CH.THRUST]: [CH.PC],
  [CH.ACC_X]: [CH.ACC_Y, CH.PC],
  [CH.ACC_Y]: [CH.ACC_X, CH.PC],
  [CH.T_WALL]: [CH.T_THROAT],
  [CH.T_THROAT]: [CH.T_WALL],
};
