/**
 * The engine spec: everything HotFire needs to know about one engine and its test stand,
 * in one JSON document, kept as a folder of files (spec/project.ts) or one bundle file (`*.hotfire.json`).
 *
 * It is the contract between the viewer and any data source, like the ingest protocol:
 * HotFire reads it, the Game Master simulates from it, and neither imports the other.
 *
 * It covers the measured sensors, the quantities derived from them on the GPU, the engine
 * constants those formulas use, how the telemetry is grouped and headlined, and the schematic:
 * the parts, what connects them, and where each sensor sits; the failure library (the rules that
 * find each failure, and the symptoms the Game Master gives it); and the simulation the Game
 * Master runs to make data for the engine.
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
  /** The engine and stand drawing. Optional: without one the Schematic tab says so. */
  schematic?: SchematicDef;
  /** The test stand's remotely worked valves and pumps, as a source reports them. Optional. */
  stand?: StandDef;
  /** What can go wrong, and how the failure detector recognises it. Optional: without it there is no detector. */
  failures?: FailuresDef;
  /** How the Game Master simulates the engine and stand. Optional: without it the Game Master cannot run this engine. */
  simulation?: SimulationDef;
  /** Lua shared by the scripts: modules they load with require. Optional. */
  lua?: LuaDef;
}

/** Lua the spec's scripts share. */
export interface LuaDef {
  /** Modules any script may load with `require 'name'`, in the detector, the Game Master or both. */
  modules: LuaModuleDef[];
}

/** A Lua module: written here, or imported (from a file, a URL or a GitHub repository at a commit). */
export interface LuaModuleDef {
  /** What require names it: "json", "pl.utils" (letters, digits, _ and dots). */
  name: string;
  /** The module's Lua: it runs once, at the first require, and what it returns is the module. */
  code: string;
  /** Where it is loaded (default both). */
  side?: 'both' | 'detector' | 'simulation';
  /** Where it was imported from, so it can be updated. */
  source?: LuaModuleSource;
}

export interface LuaModuleSource {
  /** A URL it was fetched from (a raw file) */
  url?: string;
  /** A GitHub repository, "owner/repo", the path of the file in it, the branch or tag asked for, and the commit it was at */
  repo?: string;
  path?: string;
  ref?: string;
  commit?: string;
  /** The licence, as GitHub or the file names it ("MIT") */
  license?: string;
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

// ── the stand ────────────────────────────────────────────────────────────────

/**
 * The stand's discretes: the valves and pumps a stand controller works, which a source reports in the
 * ingest protocol's `state` message (a real DAQ records them as digital channels beside the analog
 * ones). HotFire names them in its log and draws them on the schematic; the Game Master's operator
 * console works them. The engine's own main valve is not here: its command is an analog channel.
 */
export interface StandDef {
  valves: StandValveDef[];
}

export interface StandValveDef {
  /** Tag as on the P&ID and in the `state` message, e.g. "HV-101" (letters, digits, - and _). */
  tag: string;
  name: string;
  /** Words for open and shut (default OPEN and CLOSED; a pump might say ON and OFF). */
  on?: string;
  off?: string;
}

// ── schematic ────────────────────────────────────────────────────────────────

/**
 * The drawing of the engine and its stand, in drawing units (the viewBox is 0 0 width height).
 * Parts are drawn from a library of P&ID-style symbols; lines carry a medium between parts;
 * sensors are bubbles placed on the part they measure. Formulas here are Lua expressions like
 * the derived channels', over the channel ids (their latest value), the constants, and the
 * stand's reported valves (tag with '-' as '_', 1 when open: "PG_401").
 */
export interface SchematicDef {
  width: number;
  height: number;
  /** What lines carry, in legend order. */
  media: MediumDef[];
  parts: PartDef[];
  lines: LineDef[];
  sensors: SensorMarkDef[];
  /** Free text on the drawing (notes, "to atm."). */
  texts?: TextDef[];
}

/** How a line connects two parts: a fluid line, power, a data or sensor signal, or a mechanical load path. */
export type MediumKind = 'plumbing' | 'electrical' | 'signal' | 'mechanical';

/** Line looks, so colour is never the only cue. */
export const LINE_STYLES = ['pipe', 'thin-pipe', 'band', 'dashed', 'dotted', 'solid'] as const;
export type LineStyle = (typeof LINE_STYLES)[number];

export interface MediumDef {
  id: string;
  /** Legend text, e.g. "Oxidiser (MON-3)". */
  name: string;
  kind: MediumKind;
  /** #rrggbb */
  color: string;
  style: LineStyle;
  /**
   * How fast its lines animate, as a fraction of nominal (0 stops, at most 1.5), e.g. "FM_OX / oxNominal",
   * or a condition (true = nominal). Omitted: plumbing and mechanical lines stand still, electrical and
   * signal lines run at half speed. A line may override it.
   */
  flow?: string;
  /** Drawing units per second at nominal (default by style). */
  speed?: number;
}

/** The symbol library parts are drawn from. Each fills its box (x, y, w, h), turned by `rotate`. */
export const SYMBOLS = [
  'tank', 'bottle', 'regulator', 'valve', 'filter', 'flowmeter', 'pump', 'turbine', 'heat-exchanger', 'gearbox', 'injector',
  'chamber', 'nozzle', 'plume', 'motor', 'igniter', 'loadcell', 'mount', 'box', 'enclosure', 'region', 'junction',
] as const;
export type SymbolKind = (typeof SYMBOLS)[number];

export interface PartDef {
  /** Unique part id, e.g. "tank-ox". */
  id: string;
  /** Inspector title, e.g. "Oxidiser run tank (MON-3)". */
  name: string;
  symbol: SymbolKind;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Degrees clockwise about the box centre. */
  rotate?: 0 | 90 | 180 | 270;
  /** Text inside the symbol (large), and a smaller line under it. */
  label?: string;
  sublabel?: string;
  /** Caption beside the symbol, and where (default below). */
  caption?: string;
  captionAt?: 'above' | 'below' | 'left' | 'right';
  /** Outline in a medium's colour (a tank of oxidiser), by medium id. */
  accent?: string;
  /** This shape belongs to another part: clicking it opens that part, and it lights with it (a valve's two poppets). */
  partOf?: string;
  /** Inspector: what the part is (one or two sentences). */
  description?: string;
  /** Inspector: how the part affects, and is seen in, the readings. */
  notes?: string[];
  /** Inspector: channels to show, most direct first. Default: the sensors placed on it. */
  inspect?: string[];
  /** Said above the inspector's sensors when none of them sits on the part itself. */
  inspectNote?: string;
  /** Inspector shows its channels as a compact table (a DAQ with every channel). */
  compact?: boolean;
  /** Glows orange with a temperature sensor's reading: dark at `cold`, full at `hot`. */
  heat?: { sensor: string; cold: number; hot: number };
  /** Valve symbols: drawn open (filled) while this condition holds, e.g. "FV_CMD > 0.5". */
  open?: string;
  /** Plume and glow symbols: brightness 0–1, e.g. "PC / pcNominal". */
  level?: string;
  /** A stand valve or pump reported in the source's discretes, shown on this part (filled when open). */
  standValve?: string;
  /** Inspector: stand valves to list with their state, and whether to show the firing-control state. */
  standValves?: string[];
  standState?: boolean;
  /** Drawn only when the source reports the stand's discretes (purge and vent plumbing). */
  standOnly?: boolean;
  /** Failure mode ids that start or show up at this part (the spec's failure library). */
  faults?: string[];
}

export interface LineDef {
  /** Where it comes from and goes to (part ids). Either may be left out: a line to atmosphere. */
  from?: string;
  to?: string;
  medium: string;
  /** The route, at least two points. Empty: a connection the inspector lists but the drawing does not show. */
  points: Array<[number, number]>;
  /** Overrides the medium's flow formula for this line. */
  flow?: string;
  standOnly?: boolean;
}

export interface SensorMarkDef {
  /** Sensor (or derived channel) id. */
  sensor: string;
  /** A second channel in the same bubble (ACC_Y beside ACC_X): it alarms and inspects with it. */
  also?: string;
  /** The part it measures. */
  part: string;
  x: number;
  y: number;
  /** Text in the bubble, one or two lines. Default: the tag, split at its first '-'. */
  label?: string[];
  /** Point on the part the bubble is tapped into (a stem is drawn to it). */
  tap?: [number, number];
  /** Where the live value goes (default right). */
  value?: 'right' | 'below' | 'left' | 'above';
  /** Show σ of the last 50 ms instead of the mean: vibration, whose mean is ~0. */
  rms?: boolean;
  /** A 0/1 command shown as words: [below 0.5, above], e.g. ["CLOSED", "OPEN"]. */
  states?: [string, string];
  /** Its reading fills the bubble with heat: dark at `cold`, full at `hot`. */
  heat?: { cold: number; hot: number };
}

export interface TextDef {
  x: number;
  y: number;
  text: string;
  size?: 'small' | 'normal' | 'caps';
  anchor?: 'start' | 'middle' | 'end';
}

// ── failures ────────────────────────────────────────────────────────────────

/**
 * The failure library: the failure modes of this engine and stand, and the rules the failure
 * detector runs. Checks and evidence tests are Lua 5.4 function bodies, run by HotFire on the GPU's
 * window statistics many times a second. The Lua they can use is listed in docs/FAILURES.md.
 */
export interface FailuresDef {
  /** Lua run once before any rule: helper functions and tables the rules share. */
  library?: string;
  /** Seconds the firing command must be on before the engine counts as firing (default 0.5), and off before it counts as off (default 1). */
  steadyAfter?: number;
  settledAfter?: number;
  /**
   * How the run log words a firing: what to call the firing command turning on, off and pulsing
   * (default "<tag> on", "<tag> off", "<tag> pulsing"), and the channels the steady-firing entry quotes
   * (default the first three headline channels).
   */
  episodes?: { on?: string; off?: string; pulsing?: string; steady?: string[] };
  modes: FailureModeDef[];
  rules: RuleDef[];
}

export const FAILURE_CATEGORIES = ['Sensors & DAQ', 'Feed system', 'Combustion', 'Engine & stand hardware', 'Facility', 'Other'] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export interface FailureModeDef {
  /** e.g. "sensor-open", "throat-erosion". */
  id: string;
  /** e.g. "Throat erosion". */
  name: string;
  category?: FailureCategory;
  /** What it is and how it shows, in plain language, for the operator. */
  summary: string;
  /** How the Game Master produces it. Optional: a failure without symptoms is detected but not simulated. */
  symptoms?: SymptomsDef;
}

// ── simulation (the Game Master) ─────────────────────────────────────────────

/**
 * How the Game Master simulates the engine. A Lua model steps at `modelRate` and sets what each sensor
 * truly reads, its noise, and any tones or resonances on it; the Game Master fills in the samples
 * between steps at `sampleRate` (interpolating, adding the noise, and running each tone and resonance
 * at the full rate), so the spectrum has real content up to half the sample rate.
 */
export interface SimulationDef {
  /** Samples per second per channel the Game Master streams. A whole multiple of modelRate. */
  sampleRate: number;
  /** Model steps per second (default 1000). */
  modelRate?: number;
  /** The test sequence, in order. The Game Master loops through it, or holds one phase. */
  phases: PhaseDef[];
  /**
   * Lua: the model. It must define `step()`, called every model step, and may define `init()`, called
   * at the start, and `restart()`, called each time the sequence starts again (a fresh solid motor, say).
   */
  model: string;
  /** One-click injections the Game Master offers beside the test mode, e.g. a hard start at the next firing. */
  presets?: PresetDef[];
  /**
   * The stand's operator console, which can drive this engine (the Game Master's "Operator console" test
   * mode). It sets the firing command itself, and hands the model the stand's valves and setpoints in the
   * global `stand` (nil in every other mode).
   */
  console?: ConsoleDef;
}

/**
 * The operator console: the stand controller the Game Master's console tab works. The controller runs
 * SAFE → ARMED → COUNTDOWN → FIRING → POST-FIRE PURGE → SAFE (or ABORT); what varies by stand is here.
 * Its formulas are in the derived channels' language, over the channels (each a 100 ms average, the
 * rms ones as RMS), the constants, the valves (a tag with '-' as '_', 1 when open) and the setpoints.
 */
export interface ConsoleDef {
  /** The valve the firing command opens, as the plumbing table names it: only the sequencer works it. */
  mainValve: { tag: string; name: string };
  /** The stand's valves the operator works (by stand.valves tag), in the plumbing table's order. */
  valves: ConsoleValveDef[];
  /** Numbers the operator sets while the stand is SAFE, handed to the model as `stand.<id>`. */
  setpoints?: SetpointDef[];
  /** What ARM needs, after the arm key, the test cell clear and the DAQ recording. */
  permissives: PermissiveDef[];
  /** The limits the controller aborts on while firing. */
  redlines: ConsoleRedlineDef[];
  /** Seconds after the main valve opens before the 'steady' redlines are watched (default 0.3). */
  steadyAfter?: number;
  /** Seconds the controller purges after a firing or an abort (default 3). */
  purgeSeconds?: number;
  /** The "Stand readings" tiles, in the order an operator scans them (sensor or derived ids). */
  readouts: string[];
  /** Channels read as RMS, not their mean: vibration, whose mean is about 0. */
  rms?: string[];
  /** The fire sequence: whether pulse trains are offered (default yes), the burn's default and longest length, and the countdown. */
  sequence?: { pulse?: boolean; burnS?: number; maxBurnS?: number; countdownS?: number };
}

export interface ConsoleValveDef {
  tag: string;
  /** Its position while the automatic sequence runs the stand. */
  auto: boolean;
  /** The controller opens it itself for the purge after a firing or an abort. */
  purge?: boolean;
  /** The sequencer closes it at T−0 (a chill-down bleed), and it stays shut until the operator opens it. */
  closeAtFire?: boolean;
}

export interface SetpointDef {
  /** Its name in formulas and in the model's `stand` table, e.g. "setOx". */
  id: string;
  /** e.g. "Ox regulator setpoint". */
  label: string;
  unit: string;
  min: number;
  max: number;
  /** Its value when the operator takes the stand, and under the automatic sequence. */
  value: number;
  step?: number;
}

export interface PermissiveDef {
  id: string;
  /** e.g. "Ox tank at setpoint ±10 psi". */
  label: string;
  /** Met while this holds, e.g. "abs(PT_OX - setOx) <= 10". */
  ok: string;
  /** Shown beside it: text with {name} for a channel's or setpoint's value, e.g. "{PT_OX} psia, set {setOx}". */
  detail?: string;
  /** Shown instead while it is not met, e.g. "HV-101 is closed". */
  failing?: string;
}

export interface ConsoleRedlineDef {
  /** Default: the channel's tag and the kind, e.g. "tc-thr-hi" ("O/F" gives "of-hi"). */
  id?: string;
  /** A sensor or derived channel. */
  channel: string;
  kind: 'hi' | 'lo';
  /** Default: the channel's own redline. */
  limit?: number;
  /** How long the reading must stay past the limit before the controller aborts, ms. */
  persistMs: number;
  label: string;
  /** Compare a peak-hold envelope (20 ms decay), for vibration. */
  peak?: boolean;
  /** Watched only once the main valve has been open steadyAfter seconds (a low-pressure limit). */
  steady?: boolean;
}

/** A one-click failure: a mode with symptoms, its knobs and its timing set. */
export interface PresetDef {
  id: string;
  /** Button text. */
  label: string;
  /** Tooltip: what it does. */
  title?: string;
  /** The failure mode it injects. */
  mode: string;
  params?: Record<string, number | string>;
  /** Overrides the mode's own timing, field by field. */
  timing?: Partial<FaultTiming>;
}

export interface PhaseDef {
  id: string;
  /** Status text, e.g. BURN. */
  name: string;
  /** Short name for menus, e.g. "Steady-state burn" (default: the name). */
  label?: string;
  seconds: number;
  /** The firing command's value through the phase (0 or 1). */
  command: number;
  /** Pulse the command: on for `on` seconds, off for `off`, repeating. */
  pulse?: { on: number; off: number };
  /** Whether the Game Master offers to hold the stand in this phase (default true). */
  hold?: boolean;
}

/** When an injected failure starts and stops. */
export interface FaultTiming {
  /**
   * 'now': as soon as any delay has passed. 'next-ignition': when the firing command next turns on.
   * 'firing': whenever the firing command is on (immediately if it is on already).
   */
  start: 'now' | 'next-ignition' | 'firing';
  /** Seconds to wait after the failure is injected before the start condition is checked. */
  delayS: number;
  /** Seconds to grow from nothing to full strength (0 = all at once). */
  rampS: number;
  /** Seconds it lasts once active (0 = until cleared). */
  durationS: number;
  /** End it when the engine shuts down (not in the gaps of a pulse train). */
  endAtShutdown: boolean;
}

/** A knob the Game Master offers for a failure. In the symptom scripts, `p.<key>` is its value. */
export type SymptomParam =
  | { key: string; label: string; type: 'number'; min: number; max: number; step: number; unit: string; default: number }
  | { key: string; label: string; type: 'choice'; options: Array<{ value: string; label: string }>; default: string }
  /** A sensor id: the listed ones, or every sensor but the firing command. */
  | { key: string; label: string; type: 'channel'; default: string; options?: string[] };

/** How the Game Master produces a failure. Its scripts are Lua function bodies run every model step while it is active. */
export interface SymptomsDef {
  /** What an operator watching the telemetry should be able to spot. */
  clues: string;
  params?: SymptomParam[];
  /** Default timing (each field defaults to: start now, no delay, no ramp, until cleared). */
  timing?: Partial<FaultTiming>;
  /** Lua, run before the model's step: change what the engine does, through the `fx` table the model reads. */
  physics?: string;
  /** Lua, run after the model's step: change what sensors report, with out(), pin(), quiet() and get(). */
  sensors?: string;
}

export interface RuleDef {
  /** Unique. In a rule with `each`, "{ch}" is replaced by the channel, e.g. "pinned:{ch}". */
  id: string;
  /** Shown until the check gives its own title. "{ch}", "{tag}", "{unit}" and the rule's vars are replaced. */
  title: string;
  /** The schematic part the anomaly shows on (default: the part of its first channel's bubble). Placeholders allowed. */
  part?: string;
  /** The channels it is about, main one first ("{ch}" allowed). */
  channels: string[];
  /** Make one rule per channel listed; in its Lua, `ch` is that channel's id. */
  each?: string[];
  /**
   * Extra placeholders for an each rule, by channel: { "FM_OX": { "side": "ox" } } makes "{side}" read "ox"
   * in the copy for FM_OX (in the id, title, part, channels, trigger, on and because).
   */
  vars?: Record<string, Record<string, string>>;
  /** Other channels its Lua reads: the rule is skipped while a source does not send any of them (or its own). */
  needs?: string[];
  /** A rule about one sensor's own reading. */
  sensor?: boolean;
  /** Seconds the condition must hold before an anomaly opens (default 0.2), and be gone before it clears (default 1). */
  persist?: number;
  clear?: number;
  /** Seconds a candidate's evidence must hold before its verdict changes (default 0.5). */
  hold?: number;
  /**
   * A per-sample tripwire: a formula (the language of derived channels, true or false) the GPU
   * evaluates on every sample, e.g. "PC > 160 and FV_CMD > 0.5" or "{rail}" with per-channel vars. It
   * times the anomaly; the check still judges it. While the trigger is holding, a check that returns 1
   * or 2 opens the anomaly at once (no persist time), starting at the first sample of the trigger's
   * current run of hits. A check that returns 0 opens nothing.
   */
  trigger?: string;
  /**
   * Lua function body. Return nil when the check cannot be made in the stand's current state (an open
   * anomaly stays as it is), 0 when all is well, or 1 (warning) / 2 (error), optionally followed by a
   * title and a detail with the live numbers behind it.
   */
  check: string;
  /** The failures that could explain it, in the order the operator should read them. */
  candidates: CandidateDef[];
}

export interface CandidateDef {
  /** A failure mode id. */
  mode: string;
  /** For a sensor failure: the channel it would be on ("{ch}" allowed). */
  on?: string;
  /** How this failure would cause the anomaly, in plain language ("{tag}" allowed). */
  because: string;
  /**
   * Lua function body: the evidence test, re-run while the anomaly is open. `now` is true while the
   * anomaly shows, false once it has gone, nil when the stand's state does not let it be judged.
   * Return nil (no evidence either way), or likely(why) / ruled_out(why).
   */
  test?: string;
}
