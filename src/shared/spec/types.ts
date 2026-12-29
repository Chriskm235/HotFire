/**
 * The engine spec: everything HotFire needs to know about one engine and its test stand,
 * in one JSON document that travels as a single bundle file (`*.hotfire.json`).
 *
 * It is the contract between the viewer and any data source, like the ingest protocol:
 * HotFire reads it, the Game Master simulates from it, and neither imports the other.
 *
 * Phase 1 covers the measured sensors, the quantities derived from them on the GPU, the
 * engine constants those formulas use, and how the telemetry is grouped and headlined.
 * Later phases add the schematic and the failure library (symptoms and the tests that
 * rule each failure in or out) to the same document.
 */

/** The `format` field every spec file carries, so a wrong file is refused with a clear message. */
export const SPEC_FORMAT = 'hotfire-engine-spec';
export const SPEC_VERSION = 1;

/** A sensor, derived channel or constant id: usable in formulas and scripts, so letters, digits and '_' only. */
export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

export interface EngineSpec {
  format: typeof SPEC_FORMAT;
  version: number;
  /** Short machine name, e.g. "biprop-100lbf". */
  id: string;
  /** Human name, e.g. "100 lbf MMH/MON-3 bipropellant thruster". */
  name: string;
  description?: string;
  /** Telemetry groups, in display order. Each sensor and derived channel belongs to one. */
  groups: GroupDef[];
  /** The DAQ's measured channels, in the order a source sends them when it names no columns. */
  sensors: SensorDef[];
  /** Channels the GPU computes per sample from the sensors (and earlier derived channels). */
  derived: DerivedDef[];
  /** Named numbers the formulas use (throat area, g0, unit conversions, ...). */
  constants: ConstantDef[];
  /** Sensors with a special job. */
  roles: Roles;
  /** The headline gauges on the Telemetry tab, in order (sensor or derived ids). */
  headline: string[];
}

export interface GroupDef {
  id: string;
  /** Title over the group's charts, e.g. "Propellant flow". */
  name: string;
  /** Chart colour (#rrggbb). Omitted: the next colour of HotFire's colour-blind-safe set, in order. */
  color?: string;
}

/** A transducer's ADC calibration. Linear maps 0 → range.lo and 65535 counts → range.hi. */
export type Calibration =
  | { type: 'linear' }
  /** Mildly non-linear (e.g. a thermocouple after cold-junction compensation): EU = lo + 0.9·span·u + 0.1·span·u², u = counts / 65535. */
  | { type: 'quadratic' }
  /** EU = c0 + c1·x + c2·x² + c3·x³, x = raw counts. */
  | { type: 'polynomial'; coefficients: [number, number, number, number] };

/** An expected reading and how far from it is still healthy. */
export interface Expected {
  value: number;
  tolerance: number;
}

export interface Limits {
  lo?: number;
  hi?: number;
}

interface ChannelCommon {
  /** Unique id, used in formulas, scripts and incoming column names, e.g. "PINJ_OX". */
  id: string;
  /** Short label on charts, e.g. "PINJ-OX" (defaults to the id). */
  tag?: string;
  /** Other column names a data source may use for it, e.g. "MDOT_OX" (the id, tag and name always match). */
  aliases?: string[];
  name: string;
  /** Unit of the engineering value, e.g. "psia", "g/s", "°C" ('' for none). */
  unit: string;
  /** Group id (see EngineSpec.groups). */
  group: string;
  /** Redlines: a sample below lo or above hi is an exceedance. */
  redline?: Limits;
  /** Expected readings while the engine fires steadily and while it is off (each optional). */
  expected?: { firing?: Expected; off?: Expected };
  display?: {
    /** Decimals in readouts (default 1). */
    decimals?: number;
    /** Smallest half-span the chart autoscale zooms to, so pure noise is not blown up (default 1 % of the range). */
    minHalfSpan?: number;
  };
  description?: string;
}

export interface SensorDef extends ChannelCommon {
  /** The transducer's full scale: the ADC spans it, and a reading outside it cannot be real. */
  range: { lo: number; hi: number };
  /** How ADC counts become engineering units (default linear over the range). */
  calibration?: Calibration;
}

export interface DerivedDef extends ChannelCommon {
  /** Lua expression over sensor ids, earlier derived ids and constants, e.g. "FM_OX / FM_FU". */
  expression: string;
  /** Lua condition: where false the channel is 0 rather than a ratio of noise (e.g. "FM_OX >= minFlow and FM_FU >= minFlow"). */
  when?: string;
}

export interface ConstantDef {
  id: string;
  value: number;
  unit?: string;
  description?: string;
}

export interface Roles {
  /** The valve or ignition command (a 0/1 discrete): open/firing above 0.5. Optional. */
  firingCommand?: string;
  /** The accelerometer the GPU's FFT analyses for the vibration spectrum. Optional. */
  spectrum?: string;
}
