/**
 * The stand's design numbers: its nominal operating point and feed-system pressures.
 *
 * Both sides use them. The Game Master's simulator is built around them, and
 * HotFire's schematic quotes them in its explanations ("the line loses about
 * 80 psi at nominal flow") and scales its line animation by them. They are the
 * stand's datasheet, so neither side has to import the other.
 */
import { ENGINE } from './channels';

/** Nominal steady-state operating point. */
export const NOMINAL = {
  pc_psia: 125,
  ox_gps: 94,
  fu_gps: 57,
  /** Vacuum thrust coefficient used to turn Pc into thrust. */
  cf: 1.84,
} as const;

/** Ground truth at the nominal point, for checking the GPU's derived values. */
export function nominalPerformance() {
  const mdot = (NOMINAL.ox_gps + NOMINAL.fu_gps) / 1000;
  const pcPa = NOMINAL.pc_psia * ENGINE.psiToPa;
  const thrust = NOMINAL.cf * pcPa * ENGINE.throatArea_m2;
  return {
    thrust_N: thrust,
    of: NOMINAL.ox_gps / NOMINAL.fu_gps,
    isp_s: thrust / (mdot * ENGINE.g0),
    cstar_mps: (pcPa * ENGINE.throatArea_m2) / mdot,
  };
}

// ── feed system, per side: [oxidiser, fuel] ─────────────────────────────────
/** Regulated run-tank pressure with no flow, psia. */
const TANK_SET = [250, 248];
/** Tank pressure sag at full flow (regulator droop), psi. */
const TANK_DROOP = [7, 5];
/** Tank pressure while firing normally, psia. */
const TANK_FIRING = [TANK_SET[0] - TANK_DROOP[0], TANK_SET[1] - TANK_DROOP[1]];
/** Pressure drop across the injector orifices at nominal flow, psi. */
const INJ_DROP = [38, 31];
/** Pressure drop along the feed line at nominal flow: what is left between tank and manifold, psi. */
const FEED_DROP = [0, 1].map((s) => TANK_FIRING[s] - NOMINAL.pc_psia - INJ_DROP[s]);
/** Tank pressure lost per g/s of a feed-line leak, psi. */
const LEAK_SAG_PSI_PER_GPS = 0.8;

/** The feed-system constants, [oxidiser, fuel]. */
export const FEED_MODEL = {
  tankSet: TANK_SET,
  droop: TANK_DROOP,
  tankFiring: TANK_FIRING,
  injDrop: INJ_DROP,
  feedDrop: FEED_DROP,
  leakSagPsiPerGps: LEAK_SAG_PSI_PER_GPS,
} as const;
