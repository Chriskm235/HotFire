/**
 * A spec, ready to run: one flat list of channels (the sensors in order, then the derived
 * channels), each with its calibration polynomial, redlines and display settings, plus the
 * WGSL that computes the derived channels on the GPU.
 *
 * Channel indices are positions in this list: a sensor's index is also its column in the
 * channel-major chunks a source sends, and every GPU buffer is laid out in this order.
 */
import { evaluate, parse, references, toWgsl, wgslFloat, type Node } from './expr';
import type { Calibration as CalSpec, EngineSpec, Expected, SensorDef } from './types';

export const ADC_MAX = 65535;

/** Calibration polynomial: EU = c0 + c1·x + c2·x² + c3·x³, where x = raw ADC counts. */
export type Calibration = [c0: number, c1: number, c2: number, c3: number];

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

/** Inverse calibration (a simulator turning a physical value into ADC counts). */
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

export function sensorCal(s: Pick<SensorDef, 'range' | 'calibration'>): Calibration {
  const c: CalSpec = s.calibration ?? { type: 'linear' };
  if (c.type === 'polynomial') return [...c.coefficients];
  return c.type === 'quadratic' ? quadraticCal(s.range.lo, s.range.hi) : linearCal(s.range.lo, s.range.hi);
}

export const IDENTITY: Calibration = [0, 1, 0, 0];

/** HotFire's colour-blind-safe chart colours, in the order groups without their own colour take them. */
export const GROUP_PALETTE = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#9887ef', '#9c9c9c'];

export interface Channel {
  index: number;
  id: string;
  /** Chart label (the spec's tag, or the id). */
  tag: string;
  name: string;
  unit: string;
  group: string;
  kind: 'sensor' | 'derived';
  /** ADC counts → engineering units (identity for derived channels). */
  cal: Calibration;
  /** Redlines; ±Infinity where there is none. */
  limits: { lo: number; hi: number };
  /** Transducer full scale (sensors only). */
  range: { lo: number; hi: number } | null;
  expected: { firing?: Expected; off?: Expected };
  minHalfSpan: number;
  decimals: number;
  description: string;
  /** Every name a source may give the column (id, tag, name and aliases). */
  names: string[];
  /** Derived: the sensors it is computed from, directly or through other derived channels. */
  inputs: number[];
}

export interface Group {
  id: string;
  name: string;
  color: string;
}

export class ChannelSet {
  readonly channels: Channel[];
  readonly groups: Group[];
  /** Measured channels: indices 0 … numRaw − 1. */
  readonly numRaw: number;
  readonly numCh: number;
  readonly constants: ReadonlyMap<string, number>;
  /** Firing command and spectrum channels, or −1 when the spec has none. */
  readonly firingCommand: number;
  readonly spectrum: number;
  readonly headline: number[];
  private readonly byId: Map<string, number>;
  private readonly formulas: Array<{ expression: Node; when: Node | null }>;

  /** `spec` must have passed validateSpec(). */
  constructor(readonly spec: EngineSpec) {
    this.groups = spec.groups.map((g, i) => ({ id: g.id, name: g.name, color: g.color ?? GROUP_PALETTE[i % GROUP_PALETTE.length] }));
    this.constants = new Map(spec.constants.map((c) => [c.id, c.value]));
    this.numRaw = spec.sensors.length;
    this.byId = new Map();
    this.formulas = [];
    const common = (c: EngineSpec['sensors'][number] | EngineSpec['derived'][number], index: number) => {
      const span = 'range' in c ? c.range.hi - c.range.lo : 0;
      return {
        index,
        id: c.id,
        tag: c.tag ?? c.id,
        name: c.name,
        unit: c.unit,
        group: c.group,
        limits: { lo: c.redline?.lo ?? -Infinity, hi: c.redline?.hi ?? Infinity },
        expected: c.expected ?? {},
        minHalfSpan: c.display?.minHalfSpan ?? (span > 0 ? span * 0.01 : 1),
        decimals: c.display?.decimals ?? 1,
        description: c.description ?? '',
        names: [c.id, c.tag ?? c.id, c.name, ...(c.aliases ?? [])],
      };
    };
    this.channels = spec.sensors.map((s, i): Channel => ({ ...common(s, i), kind: 'sensor', cal: sensorCal(s), range: { ...s.range }, inputs: [] }));
    this.channels.forEach((c) => this.byId.set(c.id, c.index));
    for (const d of spec.derived) {
      const index = this.channels.length;
      const expression = parse(d.expression);
      const when = d.when ? parse(d.when) : null;
      const inputs = new Set<number>();
      for (const r of [...references(expression), ...(when ? references(when) : [])]) {
        const k = this.byId.get(r);
        if (k === undefined) continue; // a constant
        if (k < this.numRaw) inputs.add(k);
        else this.channels[k].inputs.forEach((x) => inputs.add(x));
      }
      this.channels.push({ ...common(d, index), kind: 'derived', cal: IDENTITY, range: null, inputs: [...inputs].sort((a, b) => a - b) });
      this.byId.set(d.id, index);
      this.formulas.push({ expression, when });
    }
    this.numCh = this.channels.length;
    this.firingCommand = this.index(spec.roles.firingCommand ?? '');
    this.spectrum = this.index(spec.roles.spectrum ?? '');
    this.headline = spec.headline.map((h) => this.index(h)).filter((i) => i >= 0);
  }

  /** Index of a sensor or derived channel by id, or −1. */
  index(id: string): number {
    return this.byId.get(id) ?? -1;
  }

  get sensors(): Channel[] {
    return this.channels.slice(0, this.numRaw);
  }

  get derived(): Channel[] {
    return this.channels.slice(this.numRaw);
  }

  groupOf(ch: number): Group {
    return this.groups.find((g) => g.id === this.channels[ch].group) ?? { id: '', name: '', color: GROUP_PALETTE[6] };
  }

  /**
   * The derived channels for one sample in float64 (the tests' reference), from that sample's
   * engineering values of the sensors. Where a channel's `when` is false it is 0, as on the GPU.
   */
  deriveReference(sensorValues: ArrayLike<number>): number[] {
    const values = new Map<string, number>();
    this.sensors.forEach((c) => values.set(c.id, sensorValues[c.index]));
    const env = (id: string) => values.get(id) ?? this.constants.get(id)!;
    return this.derived.map((c, k) => {
      const f = this.formulas[k];
      const v = !f.when || evaluate(f.when, env) ? (evaluate(f.expression, env) as number) : 0;
      const out = Number.isFinite(v) ? v : 0;
      values.set(c.id, out);
      return out;
    });
  }

  /**
   * WGSL compute shader that reads each new sample's sensors from the ring and writes the derived
   * channels after them. One thread per sample; formulas compile to one expression each, in the
   * spec's order, so a derived channel can use the ones before it.
   */
  derivedWgsl(): string {
    const used = new Set<string>();
    this.formulas.forEach((f) => [f.expression, f.when].forEach((n) => n && references(n).forEach((r) => used.add(r))));
    const sensorLets = this.sensors.filter((c) => used.has(c.id)).map((c) => `  let s_${c.id} = ring[at(${c.index}u, i)];`);
    const name = (id: string) => {
      const k = this.byId.get(id);
      if (k === undefined) return wgslFloat(this.constants.get(id)!);
      return k < this.numRaw ? `s_${id}` : `d_${id}`;
    };
    const body = this.derived.map((c, k) => {
      const f = this.formulas[k];
      const value = `finite(${toWgsl(f.expression, name)})`;
      const lines = [`  // ${c.id} = ${this.spec.derived[k].expression}${f.when ? `   where ${this.spec.derived[k].when}` : ''}`, `  var d_${c.id} = 0.0;`];
      if (f.when) lines.push(`  if (${toWgsl(f.when, name)}) { d_${c.id} = ${value}; }`);
      else lines.push(`  d_${c.id} = ${value};`);
      lines.push(`  ring[at(${c.index}u, i)] = d_${c.id};`);
      return lines.join('\n');
    });
    return `// Generated from the engine spec "${this.spec.id}": derived channels, one thread per new sample.
// Each formula is the spec's own Lua expression, compiled to WGSL with its order of operations kept.
// A result that is not a finite number (a division by zero, say) is written as 0, so it cannot
// poison the statistics downstream.

struct Params {
  head    : u32,
  count   : u32,
  capMask : u32,
  _pad    : u32,
};

@group(0) @binding(0) var<uniform>             p    : Params;
@group(0) @binding(1) var<storage, read_write> ring : array<f32>;

fn at(ch : u32, i : u32) -> u32 {
  return ch * (p.capMask + 1u) + ((p.head + i) & p.capMask);
}

/** a / b, and 0 for b = 0: WGSL leaves float division by zero to the GPU (lavapipe gives tiny denormals, not ∞). */
fn hf_div(a : f32, b : f32) -> f32 {
  if (b == 0.0) { return 0.0; }
  return a / b;
}

/** Lua's floored a % b, and 0 for b = 0. */
fn hf_mod(a : f32, b : f32) -> f32 {
  if (b == 0.0) { return 0.0; }
  return a - b * floor(a / b);
}

/** x, or 0 if x is ±∞ or NaN (checked on the bits: compilers may assume floats are finite). */
fn finite(x : f32) -> f32 {
  if ((bitcast<u32>(x) & 0x7f800000u) == 0x7f800000u) { return 0.0; }
  return x;
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= p.count) { return; }
${sensorLets.join('\n')}

${body.join('\n\n')}
}
`;
  }
}
