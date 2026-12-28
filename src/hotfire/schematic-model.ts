/**
 * The engine schematic: which components the stand has, what flows between them,
 * which sensors sit on each one, and the SVG drawing.
 *
 * This file is pure data plus two tiny display functions, so it can be checked in
 * Node (see testing/specs/schematic.spec.ts). schematic.ts puts it on screen.
 */
import { CH, CHANNELS, NUM_RAW } from '../shared/channels';
import { NOMINAL } from '../shared/operating-point';
import { STAND_VALVES } from '../shared/stand';
import type { FailureModeId } from './failure-modes';

/** What travels along a line in the drawing. */
export type Resource = 'ox' | 'fu' | 'signal' | 'he' | 'power' | 'exhaust' | 'mech' | 'n2';

/**
 * Line colours. The first six are a categorical set validated for dark mode in this
 * order (lightness band, chroma floor, colour-blind separation of neighbours, contrast).
 * Each also has its own line style, so colour is never the only cue.
 * 'mech' (mechanical links) and 'n2' (the GN₂ purge, a utility gas) are neutral greys,
 * told apart by line style.
 */
export const RESOURCES: Array<{ id: Resource; name: string; color: string; style: string }> = [
  { id: 'ox', name: 'Oxidiser (MON-3)', color: '#338ced', style: 'thick pipe' },
  { id: 'fu', name: 'Fuel (MMH)', color: '#e76624', style: 'thick pipe' },
  { id: 'signal', name: 'Sensor signals & data', color: '#00a888', style: 'dotted' },
  { id: 'he', name: 'Helium pressurant', color: '#9887ef', style: 'thin pipe' },
  { id: 'power', name: 'Electrical power (28 VDC)', color: '#d28e05', style: 'dashed' },
  { id: 'exhaust', name: 'Exhaust gas', color: '#e24d8b', style: 'wide band' },
  { id: 'mech', name: 'Mechanical link / load path', color: '#9c9c9c', style: 'thin solid' },
  { id: 'n2', name: 'Nitrogen purge (GN₂)', color: '#c4c4c4', style: 'thin pipe, short dashes' },
];
export const RESOURCE_BY_ID = Object.fromEntries(RESOURCES.map((r) => [r.id, r])) as Record<Resource, (typeof RESOURCES)[number]>;

export type ComponentId =
  | 'he' | 'reg-ox' | 'reg-fu' | 'tank-ox' | 'tank-fu' | 'feed-ox' | 'feed-fu'
  | 'valve' | 'injector' | 'chamber' | 'nozzle' | 'stand' | 'cell' | 'pump'
  | 'power' | 'driver' | 'daq' | 'gpu' | 'purge';

export interface Component {
  id: ComponentId;
  name: string;
  /** One line: what the part is. */
  what: string;
  /** Channels shown in the inspector, most direct first (raw and GPU-derived). */
  sensors: number[];
  /** Said above the sensors when none of them sits on the part itself. */
  sensorNote?: string;
  /** Show sensors as a compact table instead of one chart each. */
  compact?: boolean;
  /** Where this part's inputs come from. Outputs are found by reversing these. */
  inputs: Array<{ from: ComponentId; via: Resource }>;
  /** How this part affects, and is seen in, the readings. */
  interactions: string[];
  /** Failure modes that start at, or show up at, this part (see failure-modes.ts). */
  faults: FailureModeId[];
  /** Stand valves (src/shared/stand.ts) on this part, shown in the inspector when the source reports them. */
  valves?: string[];
  /** The inspector shows the stand's firing-control state. */
  standState?: boolean;
}

const SENSOR_FAULTS: FailureModeId[] = ['sensor-open', 'sensor-stuck', 'sensor-drift', 'sensor-bias', 'sensor-noise', 'sensor-intermittent'];

export const COMPONENTS: Component[] = [
  {
    id: 'he', name: 'Helium pressurant supply',
    what: 'High-pressure helium bottle. Helium fills the run tanks as propellant leaves, so the tanks stay at constant pressure.',
    sensors: [CH.PTANK_OX, CH.PTANK_FU],
    sensorNote: 'There is no sensor on the bottle. The run-tank pressures show what it delivers.',
    valves: ['HV-101'],
    inputs: [],
    interactions: [
      'Helium only flows while propellant flows: it replaces the volume of propellant that left the tank.',
      'Each side has its own regulator, so a problem on one side shows on one tank pressure only.',
      'A little helium dissolves in the propellant at tank pressure. If it comes out of solution, or ullage gas is drawn into a tank outlet, that line carries gas to the engine.',
      'HV-101 isolates the bottle. With it closed the tanks are locked up: they lose pressure as they feed the engine.',
    ],
    faults: ['regulator', 'gas-ingestion'],
  },
  ...(['ox', 'fu'] as const).map((s): Component => ({
    id: `reg-${s}`, name: s === 'ox' ? 'Ox pressure regulator' : 'Fuel pressure regulator',
    what: `Drops bottle pressure to the ${s === 'ox' ? 'oxidiser' : 'fuel'} run-tank set point.`,
    sensors: s === 'ox' ? [CH.PTANK_OX, CH.MDOT_OX] : [CH.PTANK_FU, CH.MDOT_FU],
    sensorNote: `The regulator's output is read by ${s === 'ox' ? 'PT-OX' : 'PT-FU'} on the run tank.`,
    valves: [s === 'ox' ? 'PV-201' : 'PV-301'],
    inputs: [{ from: 'he', via: 'he' }],
    interactions: [
      s === 'ox'
        ? 'Holds the ox tank at 250 psia with no flow. It droops about 7 psi at full flow, so the tank reads about 243 psia while firing.'
        : 'Holds the fuel tank at 248 psia with no flow. It droops about 5 psi at full flow, so the tank reads about 243 psia while firing.',
      `If it creeps open or droops, the tank pressure walks away from 243 psia. Flow follows √ΔP, so ${s === 'ox' ? 'FM-OX' : 'FM-FU'}, O/F and Pc move with it.`,
      `${s === 'ox' ? 'PV-201' : 'PV-301'} connects it to the tank. Closed, the tank is locked up and blows down as it feeds the engine.`,
    ],
    faults: ['regulator'],
  })),
  ...(['ox', 'fu'] as const).map((s): Component => ({
    id: `tank-${s}`, name: s === 'ox' ? 'Oxidiser run tank (MON-3)' : 'Fuel run tank (MMH)',
    what: `Holds the ${s === 'ox' ? 'MON-3 oxidiser' : 'MMH fuel'} at regulated pressure.`,
    sensors: s === 'ox' ? [CH.PTANK_OX] : [CH.PTANK_FU],
    valves: s === 'ox' ? ['PV-201', 'VV-202'] : ['PV-301', 'VV-302'],
    inputs: [{ from: `reg-${s}`, via: 'he' }],
    interactions: [
      `Tank pressure drives the whole ${s === 'ox' ? 'oxidiser' : 'fuel'} side. Flow ∝ √(tank pressure − chamber pressure), so every pressure and flow downstream follows it.`,
      'Redlines: 200 psia low and 300 psia high.',
      'A feed-line leak drains the tank: it reads about 0.8 psi lower for every g/s leaking.',
      `${s === 'ox' ? 'VV-202' : 'VV-302'} vents the ullage. Open, the tank falls toward 14.7 psia and there is no pressure left to drive flow.`,
    ],
    faults: ['regulator', 'leak', 'gas-ingestion'],
  })),
  ...(['ox', 'fu'] as const).map((s): Component => {
    const OX = s === 'ox';
    return {
      id: `feed-${s}`, name: OX ? 'Oxidiser feed line' : 'Fuel feed line',
      what: 'Filter, turbine flowmeter and feed thermocouple between the run tank and the main valve.',
      sensors: OX ? [CH.MDOT_OX, CH.T_OX_FEED, CH.PINJ_OX] : [CH.MDOT_FU, CH.T_FU_FEED, CH.PINJ_FU],
      inputs: [{ from: `tank-${s}`, via: s }],
      interactions: [
        `At nominal flow (${OX ? NOMINAL.ox_gps : NOMINAL.fu_gps} g/s) the line loses about ${OX ? 80 : 87} psi between the tank and the injector manifold.`,
        `${OX ? 'FM-OX' : 'FM-FU'} meters everything that passes it. A leak downstream of the meter (at the manifold) still reads as normal flow, but Pc, thrust and Isp come out low for that flow.`,
        `A filter clog lowers ${OX ? 'PINJ-OX' : 'PINJ-FU'} and the flow together. Cavitation makes the flow ragged and adds crackle near 5.5 kHz in the vibration spectrum.`,
        `The turbine flowmeter measures volume. Gas bubbles in the line make it read about normal while less propellant reaches the chamber, so Pc drops but the metered flow does not.`,
        'O/F is FM-OX ÷ FM-FU, so a change on either line moves it (redline 2.1).',
      ],
      faults: ['leak', 'clog', 'cavitation', 'gas-ingestion'],
    };
  }),
  {
    id: 'valve', name: 'Main propellant valve',
    what: 'One solenoid actuator opening the oxidiser and fuel poppets together.',
    sensors: [CH.VALVE, CH.MDOT_OX, CH.MDOT_FU, CH.PC],
    inputs: [{ from: 'feed-ox', via: 'ox' }, { from: 'feed-fu', via: 'fu' }, { from: 'driver', via: 'power' }],
    interactions: [
      'FV-CMD is the command from the sequencer, not the measured poppet position. A stuck or slow valve shows as flows and Pc that do not follow FV-CMD.',
      'Opening it starts flow on both sides, and Pc rises over a few milliseconds. Closing it quickly causes water hammer on the injector pressures.',
    ],
    faults: ['valve', 'leak'],
  },
  {
    id: 'injector', name: 'Injector',
    what: 'Two manifolds feeding rows of orifices that spray and mix the propellants in the chamber.',
    sensors: [CH.PINJ_OX, CH.PINJ_FU, CH.ACC_X, CH.ACC_Y],
    inputs: [{ from: 'valve', via: 'ox' }, { from: 'valve', via: 'fu' }, { from: 'purge', via: 'n2' }],
    interactions: [
      'Injector pressure = Pc + the orifice drop: 38 psi (oxidiser) and 31 psi (fuel) at nominal flow, growing with flow².',
      'Clogged orifices raise the manifold pressure toward tank pressure, the opposite of a filter clog.',
      'When an injector pressure swings against Pc, the feed system and chamber are coupled (chugging).',
      'ACC-X and ACC-Y are bolted to the injector. The spectrum on the Telemetry tab is ACC-X.',
      'With the main valve shut and the GN₂ purge open, both manifolds read the purge pressure (35 psia on this stand) instead of about 0.',
    ],
    faults: ['clog', 'leak', 'chug', 'hard-start', 'cavitation'],
  },
  {
    id: 'chamber', name: 'Combustion chamber',
    what: 'MMH and MON-3 are hypergolic: they ignite on contact, with no igniter.',
    sensors: [CH.PC, CH.T_WALL, CH.OF, CH.CSTAR],
    inputs: [{ from: 'injector', via: 'ox' }, { from: 'injector', via: 'fu' }],
    interactions: [
      'Pc is about 125 psia at nominal flow and is proportional to total mass flow ÷ throat area.',
      'c* = Pc × throat area ÷ total mass flow. It measures combustion efficiency regardless of the nozzle.',
      'Fuel film cooling keeps the wall cool. TC-WALL redline: 1000 °C. Pc redline: 160 psia.',
    ],
    faults: ['hard-start', 'chug', 'acoustic', 'no-light', 'cooling-loss'],
  },
  {
    id: 'nozzle', name: 'Throat and nozzle',
    what: 'Converging–diverging nozzle, area ratio 40, throat diameter about 18.9 mm.',
    sensors: [CH.T_THROAT, CH.PC, CH.THRUST, CH.ISP],
    inputs: [{ from: 'chamber', via: 'exhaust' }],
    interactions: [
      'Thrust = Cf × Pc × throat area, with Cf ≈ 1.84 in vacuum.',
      'Isp = thrust ÷ (total mass flow × g₀), computed per sample on the GPU from LC-F, FM-OX and FM-FU.',
      'If the throat erodes, Pc falls at constant flow while thrust barely moves. TC-THR redline: 1250 °C.',
    ],
    faults: ['throat-erosion', 'cooling-loss'],
  },
  {
    id: 'stand', name: 'Thrust stand and load cell',
    what: 'The engine hangs on a flexure mount; a load cell measures the force along the thrust axis.',
    sensors: [CH.THRUST, CH.ACC_X, CH.ISP],
    inputs: [{ from: 'chamber', via: 'mech' }],
    interactions: [
      'The mount rings at its natural frequency after every start, stop and pulse; the load cell sees the ringing on top of the thrust.',
      'Isp uses LC-F, so a load-cell problem shows in Isp too.',
    ],
    faults: ['loose-mount', 'vibration'],
  },
  {
    id: 'cell', name: 'Vacuum cell',
    what: 'Chamber evacuated to a few torr so the nozzle runs as it would in space.',
    sensors: [CH.P_CELL, CH.THRUST],
    inputs: [{ from: 'nozzle', via: 'exhaust' }],
    interactions: [
      'Exhaust raises cell pressure while firing; the pump pulls it back down between firings.',
      'Cell pressure above normal pushes on the 40× nozzle exit area and is subtracted from thrust.',
      'P-CELL redline: 20 torr. Unburnt propellant (no light) or a leak inside the cell raise it.',
    ],
    faults: ['vacuum-pump', 'leak', 'no-light'],
  },
  {
    id: 'pump', name: 'Vacuum pump',
    what: 'Removes exhaust gas from the cell continuously.',
    sensors: [CH.P_CELL],
    valves: ['VP-501'],
    inputs: [{ from: 'cell', via: 'exhaust' }, { from: 'power', via: 'power' }],
    interactions: [
      'If the pump trips, P-CELL stops recovering and climbs while firing, and thrust drops with it.',
      'VP-501 is the pumps\' command. A pump that trips while commanded ON is a fault: P-CELL climbs although VP-501 reads ON.',
    ],
    faults: ['vacuum-pump'],
  },
  {
    id: 'power', name: '28 VDC power',
    what: 'Stand power for the valve driver, the DAQ, sensor excitation and the vacuum pump.',
    sensors: [CH.VALVE],
    sensorNote: 'Bus voltage is not recorded on this stand; FV-CMD shows the valve driver it feeds.',
    inputs: [],
    interactions: ['Pressure transducers and the load cell run on excitation from this bus through the DAQ.'],
    faults: [],
  },
  {
    id: 'driver', name: 'Valve driver',
    what: 'Turns the sequencer’s open/close command into solenoid current.',
    sensors: [CH.VALVE],
    inputs: [{ from: 'power', via: 'power' }, { from: 'daq', via: 'signal' }],
    interactions: ['FV-CMD is this command, recorded by the DAQ. It says what the valve was told to do, not what it did.'],
    faults: ['valve'],
  },
  {
    id: 'daq', name: 'DAQ and sequencer',
    what: '16 channels × 16-bit ADC × 20 kHz = 320,000 samples/s. The sequencer runs the test and commands the valve.',
    sensors: Array.from({ length: NUM_RAW }, (_, i) => i),
    compact: true,
    standState: true,
    valves: STAND_VALVES.map((v) => v.tag),
    inputs: [
      { from: 'power', via: 'power' },
      ...(['tank-ox', 'tank-fu', 'feed-ox', 'feed-fu', 'injector', 'chamber', 'nozzle', 'stand', 'cell'] as const).map((from) => ({ from, via: 'signal' as const })),
    ],
    interactions: [
      'The DAQ sends raw ADC counts. Calibration to engineering units happens on the GPU.',
      'A sensor failure changes what one channel reports, not the physics. Compare it with the channels that should agree with it.',
      'If the source reports them, the DAQ also records the stand\'s discretes: the firing-control state (SAFE, ARMED, FIRING, ABORT…) and every valve and pump command. They are kept for the whole run, so the timeline shows them as they were at the playhead.',
    ],
    faults: SENSOR_FAULTS,
  },
  {
    id: 'purge', name: 'GN₂ injector purge',
    what: 'Dry nitrogen blown through both injector manifolds after a firing or an abort, to clear propellant and keep the orifices dry.',
    sensors: [CH.PINJ_OX, CH.PINJ_FU, CH.P_CELL],
    sensorNote: 'There is no sensor on the purge line. The injector pressures read the purge pressure while it flows.',
    valves: ['PG-401'],
    inputs: [],
    interactions: [
      'PG-401 opens the purge. With the main valve shut, both injector manifolds read the purge pressure, 35 psia, instead of about 0.',
      'The purge gas goes into the vacuum cell, so P-CELL sits a little higher while it flows.',
      'A stand controller opens it on its own after every firing and after an abort.',
    ],
    faults: [],
  },
  {
    id: 'gpu', name: 'GPU viewer (this page)',
    what: 'WebGPU compute shaders turn the raw counts into everything on screen.',
    sensors: [CH.OF, CH.ISP, CH.CSTAR],
    sensorNote: 'These three are not sensors: the GPU derives them per sample from the raw channels.',
    inputs: [{ from: 'daq', via: 'signal' }],
    interactions: [
      'Calibrate counts → units, derive O/F, Isp and c*, reduce the window (mean, σ, min, max, redlines), decimate for the charts, FFT ACC-X.',
      'O/F = FM-OX ÷ FM-FU. Isp = LC-F ÷ (ṁ g₀). c* = Pc × throat area ÷ ṁ.',
    ],
    faults: [],
  },
];
export const COMPONENT_BY_ID = Object.fromEntries(COMPONENTS.map((c) => [c.id, c])) as Record<ComponentId, Component>;

/** Components fed by `id`, with what they receive. */
export function outputsOf(id: ComponentId): Array<{ to: ComponentId; via: Resource }> {
  return COMPONENTS.flatMap((c) => c.inputs.filter((i) => i.from === id).map((i) => ({ to: c.id, via: i.via })));
}

// ── live display helpers ──────────────────────────────────────────────────────

/**
 * How fast to animate a line, as a fraction of its nominal rate: reading ÷ nominal,
 * clamped to [0, 1.5]. Below 3 % of nominal it is 0, so sensor noise around zero
 * flow does not make a closed line crawl.
 */
export function flowFraction(reading: number, nominal: number): number {
  if (!Number.isFinite(reading) || nominal <= 0) return 0;
  const f = reading / nominal;
  if (f < 0.03) return 0;
  return Math.min(1.5, f);
}

/** Brightest a heat glow gets: at the hot end of its part's expected range. */
export const HEAT_GLOW_MAX = 0.85;

/**
 * Opacity of a heat glow at `tempC` (°C), relative to its part's expected range: dark at
 * `coldC` and below, brighter in step with the temperature, full (HEAT_GLOW_MAX) at `hotC`
 * and above. A missing or bad reading draws no glow.
 */
export function heatGlow(tempC: number, coldC: number, hotC: number): number {
  if (!Number.isFinite(tempC) || !(hotC > coldC)) return 0;
  return HEAT_GLOW_MAX * Math.min(1, Math.max(0, (tempC - coldC) / (hotC - coldC)));
}

/** Room temperature: where a hot part's glow starts. */
export const AMBIENT_C = 20;

/**
 * Every part with a thermocouple, the channel that heats it, the shape that glows, and the
 * temperature range it is expected to see. Each glows relative to its own range, so a part
 * shows how hot it is for that part: the engine runs from room temperature to its redline,
 * a feed line across the propellant temperature band. The engine itself glows; a feed line's
 * heat shows on its thermocouple's bubble (`sensor-heat-<channel>`), not on the pipe.
 */
export const HEAT_GLOWS: ReadonlyArray<{ comp: ComponentId; ch: number; id: string; coldC: number; hotC: number; range: string }> = [
  { comp: 'chamber', ch: CH.T_WALL, id: 'chamber-glow', coldC: AMBIENT_C, hotC: CHANNELS[CH.T_WALL].limits.hi, range: 'room temperature to the TC-WALL redline' },
  { comp: 'nozzle', ch: CH.T_THROAT, id: 'nozzle-glow', coldC: AMBIENT_C, hotC: CHANNELS[CH.T_THROAT].limits.hi, range: 'room temperature to the TC-THR redline' },
  { comp: 'feed-ox', ch: CH.T_OX_FEED, id: `sensor-heat-${CH.T_OX_FEED}`, coldC: 10, hotC: 30, range: 'the propellant temperature band' },
  { comp: 'feed-fu', ch: CH.T_FU_FEED, id: `sensor-heat-${CH.T_FU_FEED}`, coldC: 10, hotC: 30, range: 'the propellant temperature band' },
];

/** Animation speed of a line at nominal rate, in drawing units per second. */
export const NOMINAL_SPEED = { ox: 70, fu: 70, he: 35, exhaust: 90, power: 45, signal: 30, n2: 30 } as const;

// ── drawing ───────────────────────────────────────────────────────────────────

/** Where each sensor bubble sits, which part it belongs to, and how its signal reaches the DAQ. */
export interface SensorMark {
  ch: number;
  comp: ComponentId;
  x: number;
  y: number;
  /** Two-line label inside the bubble. */
  label: [string, string?];
  /** Point on the part the bubble is tapped into. */
  tap?: [number, number];
  /** Which harness the signal wire joins: top (y = 30) or bottom (y = 510). */
  bus: 'top' | 'bottom' | 'none';
  /** Where the live value goes. */
  value: 'right' | 'below';
  /** Show σ (rms) instead of the mean: for vibration, whose mean is ~0. */
  rms?: boolean;
  /** Extra channel shown in the same bubble (ACC-Y beside ACC-X). */
  also?: number;
}

export const SENSOR_MARKS: SensorMark[] = [
  { ch: CH.PTANK_OX, comp: 'tank-ox', x: 275, y: 70, label: ['PT', 'OX'], tap: [275, 100], bus: 'top', value: 'right' },
  { ch: CH.MDOT_OX, comp: 'feed-ox', x: 440, y: 95, label: ['FM', 'OX'], tap: [440, 140], bus: 'top', value: 'right' },
  { ch: CH.T_OX_FEED, comp: 'feed-ox', x: 540, y: 95, label: ['TC', 'OXF'], tap: [540, 150], bus: 'top', value: 'right' },
  { ch: CH.PINJ_OX, comp: 'injector', x: 715, y: 105, label: ['PINJ', 'OX'], tap: [715, 150], bus: 'top', value: 'right' },
  { ch: CH.ACC_X, comp: 'injector', x: 780, y: 190, label: ['ACC', 'XY'], tap: [780, 225], bus: 'top', value: 'right', rms: true, also: CH.ACC_Y },
  { ch: CH.PC, comp: 'chamber', x: 870, y: 190, label: ['PC'], tap: [870, 230], bus: 'top', value: 'right' },
  { ch: CH.P_CELL, comp: 'cell', x: 1090, y: 110, label: ['P', 'CELL'], bus: 'top', value: 'below' },
  { ch: CH.PTANK_FU, comp: 'tank-fu', x: 275, y: 470, label: ['PT', 'FU'], tap: [275, 440], bus: 'bottom', value: 'right' },
  { ch: CH.MDOT_FU, comp: 'feed-fu', x: 440, y: 445, label: ['FM', 'FU'], tap: [440, 400], bus: 'bottom', value: 'right' },
  { ch: CH.T_FU_FEED, comp: 'feed-fu', x: 540, y: 445, label: ['TC', 'FUF'], tap: [540, 390], bus: 'bottom', value: 'right' },
  { ch: CH.PINJ_FU, comp: 'injector', x: 715, y: 435, label: ['PINJ', 'FU'], tap: [715, 390], bus: 'bottom', value: 'below' },
  { ch: CH.THRUST, comp: 'stand', x: 790, y: 462, label: ['LC', 'F'], tap: [790, 430], bus: 'bottom', value: 'right' },
  { ch: CH.T_WALL, comp: 'chamber', x: 870, y: 365, label: ['TC', 'WALL'], tap: [870, 310], bus: 'bottom', value: 'right' },
  { ch: CH.T_THROAT, comp: 'nozzle', x: 960, y: 355, label: ['TC', 'THR'], tap: [895, 284], bus: 'bottom', value: 'right' },
  { ch: CH.VALVE, comp: 'driver', x: 500, y: 570, label: ['FV', 'CMD'], bus: 'none', value: 'below' },
];

const R = 17;
const BUS_TOP = 30;
const BUS_BOTTOM = 510;

/** A line: a faint full-width pipe plus a moving dashed overlay whose speed shows the flow. */
function line(d: string, res: Resource, rate: string, comp?: ComponentId): string {
  const c = comp ? ` data-comp="${comp}"` : '';
  return `<path class="pipe r-${res}"${c} d="${d}"/><path class="flow r-${res}" data-rate="${rate}" d="${d}"/>`;
}

function part(id: ComponentId, body: string): string {
  const c = COMPONENT_BY_ID[id];
  return `<g class="comp" data-comp="${id}" tabindex="0" role="button" aria-label="${c.name}: open inspector"><title>${c.name}</title>${body}</g>`;
}

function sensorMarkup(m: SensorMark): string {
  const [a, b] = m.label;
  const text = b
    ? `<text class="s-tag" x="${m.x}" y="${m.y - 2}">${a}</text><text class="s-tag" x="${m.x}" y="${m.y + 8}">${b}</text>`
    : `<text class="s-tag big" x="${m.x}" y="${m.y + 4}">${a}</text>`;
  const stem = m.tap ? `<line class="stem" x1="${m.x}" y1="${m.y + (m.tap[1] > m.y ? R : -R)}" x2="${m.tap[0]}" y2="${m.tap[1]}"/>` : '';
  const vx = m.value === 'right' ? m.x + R + 5 : m.x;
  const vy = m.value === 'right' ? m.y + 4 : m.y + R + 14;
  const anchor = m.value === 'right' ? 'start' : 'middle';
  // a thermocouple that shows its part's heat: an orange fill inside the bubble, under the tag
  const heatId = `sensor-heat-${m.ch}`;
  const heat = HEAT_GLOWS.some((g) => g.id === heatId) ? `<circle class="glow s-heat" id="${heatId}" cx="${m.x}" cy="${m.y}" r="${R - 1.5}"/>` : '';
  return `${stem}<g class="sensor" data-comp="${m.comp}" data-ch="${m.ch}" tabindex="0" role="button" aria-label="Sensor ${m.label.join('-')}"><title>Click for the ${COMPONENT_BY_ID[m.comp].name} inspector</title><circle cx="${m.x}" cy="${m.y}" r="${R}"/>${heat}${text}</g><text class="s-val" id="sv-${m.ch}" x="${vx}" y="${vy}" text-anchor="${anchor}">—</text>`;
}

/** Signal wire from a bubble to its harness. */
function wire(m: SensorMark): string {
  if (m.bus === 'none') return '';
  const y0 = m.bus === 'top' ? m.y - R : m.y + R + (m.value === 'below' ? 20 : 0);
  const y1 = m.bus === 'top' ? BUS_TOP : BUS_BOTTOM;
  return `<path class="wire r-signal" data-comp="${m.comp}" data-ch="${m.ch}" d="M${m.x},${y0} V${y1}"/>`;
}

/**
 * A stand valve (src/shared/stand.ts): a bowtie on its line plus its tag. Drawn only when the
 * source reports discretes (class stand-only); filled when open, like the main valve.
 */
export interface StandValveMark {
  tag: string;
  x: number;
  y: number;
  /** Along a horizontal line ('h') or a vertical one ('v'). */
  dir: 'h' | 'v';
  /** Where the tag text goes. */
  tx: number;
  ty: number;
}

export const STAND_VALVE_MARKS: StandValveMark[] = [
  { tag: 'HV-101', x: 125, y: 270, dir: 'h', tx: 126, ty: 258 },
  { tag: 'PV-201', x: 205, y: 150, dir: 'h', tx: 203, ty: 139 },
  { tag: 'VV-202', x: 232, y: 128, dir: 'v', tx: 232, ty: 103 },
  { tag: 'PV-301', x: 205, y: 390, dir: 'h', tx: 203, ty: 409 },
  { tag: 'VV-302', x: 232, y: 412, dir: 'v', tx: 232, ty: 445 },
  { tag: 'PG-401', x: 723, y: 311, dir: 'h', tx: 714, ty: 300 },
];

const bowtie = (m: StandValveMark) =>
  m.dir === 'h'
    ? `M${m.x - 10},${m.y - 7} L${m.x},${m.y} L${m.x - 10},${m.y + 7} Z M${m.x + 10},${m.y - 7} L${m.x},${m.y} L${m.x + 10},${m.y + 7} Z`
    : `M${m.x - 7},${m.y - 10} L${m.x},${m.y} L${m.x + 7},${m.y - 10} Z M${m.x - 7},${m.y + 10} L${m.x},${m.y} L${m.x + 7},${m.y + 10} Z`;

function standValve(m: StandValveMark): string {
  return `<g class="stand-only svalve" data-valve="${m.tag}"><title>${m.tag}</title><path class="bowtie" d="${bowtie(m)}"/><text class="v-tag" x="${m.tx}" y="${m.ty}" text-anchor="middle">${m.tag}</text></g>`;
}
const sv = (tag: string) => standValve(STAND_VALVE_MARKS.find((m) => m.tag === tag)!);

const label = (x: number, y: number, t: string, cls = 'c-label', anchor = 'middle') => `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${t}</text>`;

export const SCHEMATIC_VIEWBOX = '0 0 1200 660';

/** The whole drawing as SVG markup (without the outer <svg>). */
export function schematicSvg(): string {
  const busX = Math.max(...SENSOR_MARKS.filter((m) => m.bus === 'top').map((m) => m.x));
  const busXb = Math.max(...SENSOR_MARKS.filter((m) => m.bus === 'bottom').map((m) => m.x));
  return `
  <defs>
    <linearGradient id="plume-grad" x1="0" x2="1"><stop offset="0" stop-color="#e24d8b" stop-opacity="0.75"/><stop offset="1" stop-color="#e24d8b" stop-opacity="0.1"/></linearGradient>
    <radialGradient id="glow-grad"><stop offset="0" stop-color="#ffb15e"/><stop offset="1" stop-color="#e76624"/></radialGradient>
    <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="#6f6f6f" stroke-width="1.5"/></pattern>
  </defs>

  <!-- vacuum cell (behind everything inside it) -->
  ${part('cell', `<rect class="cell-wall" x="665" y="60" width="465" height="420" rx="14"/>${label(680, 80, 'VACUUM CELL', 'c-label caps', 'start')}`)}

  <!-- signal harness: every sensor wire runs to the DAQ -->
  <g class="harness">
    <path class="wire bus r-signal" d="M${busX},${BUS_TOP} H20 V${BUS_BOTTOM} H${busXb}"/>
    <path class="flow r-signal" data-rate="signal" d="M${busX},${BUS_TOP} H20 V${BUS_BOTTOM} H380 V540"/>
    ${SENSOR_MARKS.map(wire).join('')}
  </g>

  <!-- helium -->
  ${line('M110,270 H140', 'he', 'he')}
  ${line('M140,270 V150 H160', 'he', 'he-ox')}
  ${line('M140,270 V390 H160', 'he', 'he-fu')}
  ${line('M190,150 H240', 'he', 'he-ox')}
  ${line('M190,390 H240', 'he', 'he-fu')}
  ${part('he', `<rect class="vessel" x="40" y="215" width="70" height="110" rx="30"/>${label(75, 266, 'GHe', 'v-big')}${label(75, 282, 'bottle', 'v-small')}${label(75, 345, 'Helium supply')}${sv('HV-101')}`)}
  ${part('reg-ox', `<rect class="box" x="160" y="135" width="30" height="30" rx="4"/><path class="reg-sym" d="M166,159 L184,141 M184,141 h-7 M184,141 v7"/>${label(175, 124, 'Regulator')}`)}
  ${part('reg-fu', `<rect class="box" x="160" y="375" width="30" height="30" rx="4"/><path class="reg-sym" d="M166,399 L184,381 M184,381 h-7 M184,381 v7"/>${label(175, 422, 'Regulator')}`)}

  <!-- run tanks -->
  <g class="stand-only">${line('M232,150 V110', 'he', 'vent-ox')}${line('M232,390 V430', 'he', 'vent-fu')}</g>
  ${part('reg-ox', sv('PV-201'))}
  ${part('reg-fu', sv('PV-301'))}
  ${part('tank-ox', `${sv('VV-202')}<rect class="vessel tank-ox" x="240" y="100" width="70" height="100" rx="28"/>${label(275, 148, 'OX', 'v-big')}${label(275, 164, 'MON-3', 'v-small')}${label(275, 218, 'Ox run tank')}`)}
  ${part('tank-fu', `${sv('VV-302')}<rect class="vessel tank-fu" x="240" y="340" width="70" height="100" rx="28"/>${label(275, 388, 'FUEL', 'v-big')}${label(275, 404, 'MMH', 'v-small')}${label(275, 330, 'Fuel run tank')}`)}

  <!-- feed lines: tank → filter → flowmeter → feed TC → main valve -->
  ${part('feed-ox', `<rect class="hit" x="315" y="132" width="305" height="36"/>${line('M310,150 H625', 'ox', 'ox')}<path class="filter" d="M360,138 L372,150 L360,162 L348,150 Z M354,144 L366,156"/><rect class="meter" x="428" y="141" width="24" height="18" rx="3"/><path class="meter-sym" d="M432,150 h16 M440,144 v12"/><circle class="tap-dot" cx="540" cy="150" r="3"/>${label(470, 186, 'Ox feed line · filter · flowmeter')}`)}
  ${part('feed-fu', `<rect class="hit" x="315" y="372" width="305" height="36"/>${line('M310,390 H625', 'fu', 'fu')}<path class="filter" d="M360,378 L372,390 L360,402 L348,390 Z M354,384 L366,396"/><rect class="meter" x="428" y="381" width="24" height="18" rx="3"/><path class="meter-sym" d="M432,390 h16 M440,384 v12"/><circle class="tap-dot" cx="540" cy="390" r="3"/>${label(470, 366, 'Fuel feed line · filter · flowmeter')}`)}

  <!-- valve → injector -->
  ${line('M655,150 H760 V240 H770', 'ox', 'ox')}
  ${line('M655,390 H760 V300 H770', 'fu', 'fu')}

  <!-- GN₂ purge into both injector manifolds (drawn when the source reports discretes) -->
  <g class="stand-only">
    ${line('M708,311 H738', 'n2', 'n2')}
    ${line('M738,311 V152', 'n2', 'n2')}
    ${line('M738,311 V388', 'n2', 'n2')}
    ${part('purge', `<rect class="box" x="672" y="300" width="36" height="22" rx="4"/>${label(690, 315, 'GN₂', 'v-small')}${label(690, 340, 'Purge')}${sv('PG-401')}`)}
  </g>

  <!-- electrical -->
  ${line('M95,610 V625 H590 V600', 'power', 'power')}
  ${line('M380,625 V600', 'power', 'power')}
  ${line('M580,560 V285', 'power', 'valve-power')}
  ${line('M1150,625 V560', 'power', 'power')}
  ${line('M590,625 H1150', 'power', 'power')}
  ${line('M460,570 H540', 'signal', 'signal')}
  ${line('M300,570 H275', 'signal', 'signal')}

  ${part('valve', `<path class="mech" d="M600,270 H640 M640,162 V378"/><path class="bowtie" id="valve-ox" d="M625,138 L640,150 L625,162 Z M655,138 L640,150 L655,162 Z"/><path class="bowtie" id="valve-fu" d="M625,378 L640,390 L625,402 Z M655,378 L640,390 L655,402 Z"/><rect class="box" x="560" y="255" width="40" height="30" rx="4"/>${label(580, 274, 'SOL', 'v-small')}${label(580, 246, 'Main valve')}`)}

  ${part('injector', `<rect class="injector" x="770" y="225" width="20" height="90" rx="3"/>${label(764, 334, 'Injector', 'c-label', 'start')}`)}
  ${part('chamber', `<path class="engine" d="M790,230 H880 L905,258 V282 L880,310 H790 Z"/><path class="glow" id="chamber-glow" d="M792,232 H879 L903,259 V281 L879,308 H792 Z"/>${label(840, 274, 'Chamber', 'c-label on-engine')}`)}
  ${part('nozzle', `<path class="engine" d="M905,258 L1000,205 V335 L905,282 Z"/><path class="glow" id="nozzle-glow" d="M907,259 L998,208 V332 L907,281 Z"/>${label(960, 266, 'Throat', 'c-label on-engine')}${label(960, 280, '+ nozzle', 'c-label on-engine')}`)}
  <path class="plume" id="plume" d="M1000,205 L1070,255 V285 L1000,335 Z"/>
  ${line('M1070,270 H1110 V520', 'exhaust', 'exhaust')}
  ${part('stand', `<path class="mech heavy" d="M815,310 V420 H805"/><rect class="box" x="775" y="410" width="30" height="20" rx="3"/>${label(790, 424, 'LC', 'v-small')}<rect class="ground" x="755" y="405" width="20" height="30"/>${label(880, 424, 'Thrust stand', 'c-label', 'start')}`)}
  ${part('pump', `<circle class="box" cx="1110" cy="540" r="20"/><path class="pump-sym" d="M1100,528 L1124,540 L1100,552 Z"/>${label(1110, 582, 'Vacuum pump')}<g class="stand-only svalve pump-state" data-valve="VP-501"><title>VP-501</title><text class="v-tag" x="1110" y="598" text-anchor="middle">VP-501 <tspan class="v-state">—</tspan></text></g>`)}
  ${line('M1130,540 H1185', 'exhaust', 'exhaust')}
  ${label(1188, 528, 'to atm.', 'v-small', 'end')}

  ${part('power', `<rect class="box" x="40" y="560" width="110" height="50" rx="6"/>${label(95, 582, '28 VDC', 'v-big')}${label(95, 598, 'stand power', 'v-small')}`)}
  ${part('gpu', `<rect class="box gpu" x="175" y="540" width="100" height="60" rx="6"/>${label(225, 564, 'GPU viewer', 'v-big')}${label(225, 580, 'WebGPU', 'v-small')}`)}
  ${part('daq', `<rect class="box" x="300" y="540" width="160" height="60" rx="6"/>${label(380, 564, 'DAQ · sequencer', 'v-big')}${label(380, 580, '16 ch · 20 kHz · 16-bit', 'v-small')}`)}
  ${part('driver', `<rect class="box" x="540" y="560" width="100" height="40" rx="6"/>${label(590, 584, 'Valve driver', 'v-big')}`)}

  ${SENSOR_MARKS.map(sensorMarkup).join('')}
  `;
}
