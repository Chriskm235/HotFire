/**
 * The example engine: a vacuum hot-fire stand testing a ~100 lbf-class (445 N) MMH / MON-3
 * bipropellant thruster, read from its engine spec (spec/examples/biprop-100lbf.hotfire.json).
 *
 * HotFire runs whatever spec is loaded; this module is the biprop's fixed view of it, for the
 * code that is still written for that engine (the Game Master's simulator, the biprop's
 * failure detector and drawing, and the tests). `CH` names its channel indices; they are
 * checked against the spec's ids when this module loads, so the two cannot drift apart.
 *
 * Channels 0–15 are the DAQ's measured channels (16-bit ADC counts, calibrated on the GPU);
 * 16–18 are derived per sample on the GPU from the spec's formulas (O/F, Isp, c*).
 */
import bipropJson from './spec/examples/biprop-100lbf.hotfire.json';
import { ChannelSet, type Channel } from './spec/channel-set';
import { validateSpec } from './spec/validate';

export { ADC_MAX, evalCal, euToCounts, linearCal, quadraticCal, type Calibration } from './spec/channel-set';

const check = validateSpec(bipropJson);
if (!check.spec) throw new Error(`the example biprop spec is invalid: ${check.errors.join('; ')}`);

/** The biprop engine spec, ready to run. */
export const BIPROP = new ChannelSet(check.spec);

/** Channel indices of the biprop spec. */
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

/** The spec id behind each name in CH. */
const CH_IDS: Record<keyof typeof CH, string> = {
  PC: 'PC',
  PINJ_OX: 'PINJ_OX',
  PINJ_FU: 'PINJ_FU',
  PTANK_OX: 'PT_OX',
  PTANK_FU: 'PT_FU',
  MDOT_OX: 'FM_OX',
  MDOT_FU: 'FM_FU',
  THRUST: 'LC_F',
  T_WALL: 'TC_WALL',
  T_THROAT: 'TC_THR',
  T_OX_FEED: 'TC_OXF',
  T_FU_FEED: 'TC_FUF',
  ACC_X: 'ACC_X',
  ACC_Y: 'ACC_Y',
  P_CELL: 'P_CELL',
  VALVE: 'FV_CMD',
  OF: 'OF',
  ISP: 'ISP',
  CSTAR: 'CSTAR',
};
for (const [k, ch] of Object.entries(CH)) {
  const at = BIPROP.index(CH_IDS[k as keyof typeof CH]);
  if (at !== ch) throw new Error(`biprop spec: CH.${k} is ${ch} but the spec puts ${CH_IDS[k as keyof typeof CH]} at ${at}`);
}

export const NUM_RAW = BIPROP.numRaw;
export const NUM_CH = BIPROP.numCh;

export type ChannelDef = Channel;
export const CHANNELS: readonly Channel[] = BIPROP.channels;

/** Engine constants of the biprop spec, by their old names. */
const constant = (id: string) => {
  const v = BIPROP.constants.get(id);
  if (v === undefined) throw new Error(`biprop spec: constant ${id} is missing`);
  return v;
};
export const ENGINE = {
  /** Nozzle throat area, m² (Dt ≈ 18.9 mm). */
  throatArea_m2: constant('throatArea'),
  /** Below this flow (g/s, per propellant) the engine counts as off and O/F, Isp and c* are 0. */
  minFlow_gps: constant('minFlow'),
  /** Standard gravity, m/s². */
  g0: constant('g0'),
  /** 1 psi in pascals. */
  psiToPa: constant('psiToPa'),
};
