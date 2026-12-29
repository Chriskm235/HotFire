/**
 * The example biprop's Game Master simulation, for the tests: its engine spec's Lua model and failure
 * symptoms (src/shared/spec/examples/biprop-100lbf.hotfire.json) run by the Game Master's simulator.
 */
import { BIPROP } from '../shared/channels';
import { SpecSimulator } from '../gamemaster/sim/spec-sim';
import type { FaultTiming } from '../shared/spec/types';

/** Samples per second the biprop's simulation streams. */
export const BIPROP_RATE = BIPROP.spec.simulation!.sampleRate;

export async function bipropSim(seed: number): Promise<SpecSimulator> {
  const made = await SpecSimulator.create(BIPROP.spec, seed);
  if (!made.sim) throw new Error(made.errors.join('\n'));
  return made.sim;
}

/** Start at once, no delay or ramp, until cleared. */
export const NOW: FaultTiming = { start: 'now', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: false };
