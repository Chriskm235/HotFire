/**
 * Turns one block of simulated samples, and the stand's state changes inside it,
 * into ingest-protocol messages in the right order: the samples before a change,
 * the `state` message, then the samples from it. HotFire applies a state message
 * from the next sample it receives, so each change lands on its exact sample.
 */
import { NUM_RAW } from '../shared/channels';
import type { SourceMessage } from '../shared/ingest-protocol';
import type { StandSnapshot } from '../shared/stand';

/** Samples a..b of a channel-major block of n samples, as 16-bit counts. */
export function slicePlanar(counts: Uint32Array, n: number, a: number, b: number): Uint16Array {
  const k = b - a;
  const out = new Uint16Array(NUM_RAW * k);
  for (let ch = 0; ch < NUM_RAW; ch++) out.set(counts.subarray(ch * n + a, ch * n + b), ch * k);
  return out;
}

/**
 * `counts`: n samples per channel, channel-major, generated from simulation time t0 at `rate`.
 * `changes`: state changes with the simulation time each applies from, oldest first.
 */
export function blockMessages(
  stream: string,
  counts: Uint32Array,
  n: number,
  t0: number,
  rate: number,
  changes: ReadonlyArray<{ t: number; state: StandSnapshot }>,
): SourceMessage[] {
  const out: SourceMessage[] = [];
  let from = 0;
  for (const c of changes) {
    const k = Math.min(n, Math.max(from, Math.round((c.t - t0) * rate)));
    if (k > from) out.push({ hotfire: 1, type: 'samples', stream, data: slicePlanar(counts, n, from, k) });
    out.push({ hotfire: 1, type: 'state', stream, stand: c.state.stand, valves: c.state.valves });
    from = k;
  }
  if (from < n) out.push({ hotfire: 1, type: 'samples', stream, data: from === 0 ? Uint16Array.from(counts) : slicePlanar(counts, n, from, n) });
  return out;
}
