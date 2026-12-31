/**
 * Per-sample rule triggers: each rule's `trigger` formula (the derived channels' language, true or
 * false) compiled into one WGSL shader that runs on every new sample, after the derived channels.
 * For each trigger the GPU keeps, since it was last read, the first and the last sample it held on
 * and on how many, so the detector can open an anomaly timed to the very sample.
 *
 * The tally is kept so that all zeros means "never held": the first sample is stored as
 * 0xFFFFFFFF − index (atomicMax keeps the earliest), the last as index + 1. Stream indices are 32
 * bits: at 20 kHz they wrap after 59 hours of data.
 */
import type { ChannelSet } from './channel-set';
import { expandRules } from './failures';
import { evaluate, parse, references, toWgsl, wgslFloat, type Node } from './expr';

export interface RuleTrigger {
  /** Index of the rule among the expanded rules (the detector's order) */
  rule: number;
  id: string;
  /** The formula, placeholders filled in */
  text: string;
  node: Node;
}

/** What the GPU saw of one trigger since it was last read: stream sample indices. */
export interface TriggerHit {
  first: number;
  last: number;
  count: number;
}

/** Bytes the GPU keeps per trigger: first, last, count and a pad. */
export const TRIGGER_BYTES = 16;

/** Every trigger of the set's failure library, in rule order. */
export function triggersOf(set: ChannelSet): RuleTrigger[] {
  const def = set.spec.failures;
  if (!def) return [];
  const info = (id: string) => {
    const k = set.index(id);
    return k < 0 ? undefined : { tag: set.channels[k].tag, unit: set.channels[k].unit };
  };
  return expandRules(def, info).flatMap((r, rule) => (r.trigger === undefined ? [] : [{ rule, id: r.id, text: r.trigger, node: parse(r.trigger) }]));
}

/**
 * The triggers' shader. One thread per new sample: it reads the channels the triggers use from the
 * ring (derived channels already written), evaluates each, and tallies a hit in workgroup memory;
 * then one thread per trigger adds the workgroup's tally to the buffer, so a trigger that holds on
 * every sample costs one global atomic per 256 samples, not one per sample.
 */
export function triggerWgsl(set: ChannelSet, triggers: RuleTrigger[]): string {
  const n = triggers.length;
  const used = new Set<string>();
  triggers.forEach((tr) => references(tr.node).forEach((r) => used.add(r)));
  const lets = set.channels.filter((c) => used.has(c.id)).map((c) => `    let c_${c.index} = ring[at(${c.index}u, i)]; // ${c.id}`);
  const name = (id: string) => {
    const k = set.index(id);
    return k < 0 ? wgslFloat(set.constants.get(id)!) : `c_${k}`;
  };
  const body = triggers.map((tr, k) => `    // ${tr.id}: ${tr.text}\n    if (${toWgsl(tr.node, name)}) { hit(${k}u, idx); }`);
  return `// Generated from the engine spec "${set.spec.id}": ${n} per-sample rule trigger${n === 1 ? '' : 's'}.
// Each is the spec's own formula, compiled to WGSL with its order of operations kept.

struct Params {
  head    : u32,
  count   : u32,
  capMask : u32,
  base    : u32,
};

const N : u32 = ${n}u;

@group(0) @binding(0) var<uniform>             p    : Params;
@group(0) @binding(1) var<storage, read>       ring : array<f32>;
/** Per trigger: 0xFFFFFFFF − first index, last index + 1, count, pad (all 0: never held). */
@group(0) @binding(2) var<storage, read_write> tally : array<atomic<u32>>;

var<workgroup> wFirst : array<atomic<u32>, N>;
var<workgroup> wLast  : array<atomic<u32>, N>;
var<workgroup> wCount : array<atomic<u32>, N>;

fn at(ch : u32, i : u32) -> u32 {
  return ch * (p.capMask + 1u) + ((p.head + i) & p.capMask);
}

fn hf_div(a : f32, b : f32) -> f32 {
  if (b == 0.0) { return 0.0; }
  return a / b;
}

fn hf_mod(a : f32, b : f32) -> f32 {
  if (b == 0.0) { return 0.0; }
  return a - b * floor(a / b);
}

fn hit(k : u32, idx : u32) {
  atomicMax(&wFirst[k], 0xFFFFFFFFu - idx);
  atomicMax(&wLast[k], idx + 1u);
  atomicAdd(&wCount[k], 1u);
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid : vec3u, @builtin(local_invocation_index) lid : u32) {
  for (var k = lid; k < N; k += 256u) {
    atomicStore(&wFirst[k], 0u);
    atomicStore(&wLast[k], 0u);
    atomicStore(&wCount[k], 0u);
  }
  workgroupBarrier();
  let i = gid.x;
  if (i < p.count) {
    let idx = p.base + i;
${lets.join('\n')}
${body.join('\n')}
  }
  workgroupBarrier();
  for (var k = lid; k < N; k += 256u) {
    let c = atomicLoad(&wCount[k]);
    if (c > 0u) {
      atomicMax(&tally[4u * k], atomicLoad(&wFirst[k]));
      atomicMax(&tally[4u * k + 1u], atomicLoad(&wLast[k]));
      atomicAdd(&tally[4u * k + 2u], c);
    }
  }
}
`;
}

/** Decode the GPU's tally: one entry per trigger, null where it never held. */
export function decodeTally(data: ArrayBuffer, n: number, offset = 0): Array<TriggerHit | null> {
  const u = new Uint32Array(data, offset, n * 4);
  return Array.from({ length: n }, (_, k) => (u[4 * k + 2] === 0 ? null : { first: 0xffffffff - u[4 * k], last: u[4 * k + 1] - 1, count: u[4 * k + 2] }));
}

/**
 * The same tally on the CPU in float64, for the tests: `samples[i]` holds every channel's value of
 * stream sample `base + i` (sensors and derived, in the set's order).
 */
export function tallyReference(set: ChannelSet, triggers: RuleTrigger[], samples: ArrayLike<number>[], base = 0): Array<TriggerHit | null> {
  return triggers.map((tr) => {
    let hit: TriggerHit | null = null;
    samples.forEach((v, i) => {
      const env = (id: string) => {
        const k = set.index(id);
        return k < 0 ? set.constants.get(id)! : v[k];
      };
      if (evaluate(tr.node, env) !== true) return;
      const idx = base + i;
      hit = hit ? { first: hit.first, last: idx, count: hit.count + 1 } : { first: idx, last: idx, count: 1 };
    });
    return hit;
  });
}
