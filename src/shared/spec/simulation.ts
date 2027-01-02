/**
 * The Game Master's half of an engine spec: the simulation (test sequence and Lua model) and each
 * failure mode's symptoms. Structural checks here; the Lua is compiled by the Game Master's
 * simulator (src/gamemaster/sim/spec-sim.ts), which names the same places in its errors.
 */
import type { ConsoleDef, FaultTiming, FailureModeDef, PhaseDef, PresetDef, SimulationDef, SymptomParam } from './types';
import { ExprError, parse, references, typeOf } from './expr';

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Highest sample rate the Game Master streams, per channel. */
export const MAX_SIM_RATE = 100_000;
export const DEFAULT_MODEL_RATE = 1000;

export const DEFAULT_TIMING: FaultTiming = { start: 'now', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: false };

/** A failure's timing with every field filled in. */
export const timingOf = (m: FailureModeDef): FaultTiming => ({ ...DEFAULT_TIMING, ...m.symptoms?.timing });

/** The sensors a 'channel' knob offers: its own list, or every sensor but the firing command. */
export function channelOptions(p: Extract<SymptomParam, { type: 'channel' }>, sensors: string[], firingCommand?: string): string[] {
  return p.options ?? sensors.filter((s) => s !== firingCommand);
}

/** Every knob at its default. */
export function defaultParams(m: FailureModeDef): Record<string, number | string> {
  return Object.fromEntries((m.symptoms?.params ?? []).map((p) => [p.key, p.default]));
}

/** One-line summary of when a failure starts and stops. */
export function describeTiming(t: FaultTiming): string {
  const start = t.start === 'next-ignition' ? 'next ignition' : t.start === 'firing' ? 'when firing' : 'now';
  const parts = [t.delayS > 0 ? `starts ${start} after ${t.delayS} s` : `starts ${start}`];
  if (t.rampS > 0) parts.push(`ramps in over ${t.rampS} s`);
  if (t.durationS > 0) parts.push(`lasts ${t.durationS} s`);
  if (t.endAtShutdown) parts.push('ends at shutdown');
  if (!t.durationS && !t.endAtShutdown) parts.push('until cleared');
  return parts.join(' · ');
}

/** Length of one pass through the sequence, seconds. */
export const sequenceSeconds = (sim: SimulationDef) => sim.phases.reduce((a, p) => a + p.seconds, 0);

/** What the console's formulas may name: channels (with their redlines), constants, the stand's valve tags, and the firing command. */
export interface ConsoleNames {
  channels: ReadonlyMap<string, { lo?: number; hi?: number }>;
  constants: ReadonlySet<string>;
  tags: readonly string[];
  firing?: string;
}

export function validateSimulation(input: unknown, sensors: Set<string>, err: (where: string, msg: string) => void, names?: ConsoleNames): void {
  if (!isObj(input)) return err('simulation', 'must be an object with sampleRate, phases and model');
  const s = input as Partial<SimulationDef>;
  const modelRate = s.modelRate ?? DEFAULT_MODEL_RATE;
  if (!(isNum(modelRate) && modelRate >= 10 && modelRate <= 10_000)) err('simulation.modelRate', 'must be between 10 and 10,000 steps per second');
  if (!(isNum(s.sampleRate) && s.sampleRate > 0 && s.sampleRate <= MAX_SIM_RATE)) err('simulation.sampleRate', `must be a number of samples per second up to ${MAX_SIM_RATE.toLocaleString('en')}`);
  else if (isNum(modelRate) && !Number.isInteger(s.sampleRate / modelRate)) err('simulation.sampleRate', `must be a whole multiple of the model rate (${modelRate} steps per second)`);
  if (!isStr(s.model) || !s.model.trim()) err('simulation.model', 'needs Lua that defines step()');
  if (!Array.isArray(s.phases) || !s.phases.length) return err('simulation.phases', 'must list at least one phase');
  const ids = new Set<string>();
  s.phases.forEach((ph: Partial<PhaseDef>, i) => {
    const at = `simulation.phases[${i}]${isObj(ph) && isStr(ph.id) ? ` (${ph.id})` : ''}`;
    if (!isObj(ph)) return err(at, 'must be an object');
    if (!isStr(ph.id) || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(ph.id)) err(at, 'needs an id (letters, digits, - and _)');
    else if (ids.has(ph.id) || ph.id === 'auto') err(at, `duplicate phase id "${ph.id}"`);
    else ids.add(ph.id);
    if (!isStr(ph.name) || !ph.name) err(at, 'needs a name');
    if (ph.label !== undefined && !(isStr(ph.label) && ph.label)) err(at, 'label must be text');
    if (!(isNum(ph.seconds) && ph.seconds > 0)) err(at, 'seconds must be a number above 0');
    if (!isNum(ph.command)) err(at, 'command must be a number (0 or 1)');
    if (ph.pulse !== undefined && !(isObj(ph.pulse) && isNum(ph.pulse.on) && isNum(ph.pulse.off) && ph.pulse.on > 0 && ph.pulse.off > 0)) err(at, 'pulse must give on and off times in seconds, both above 0');
    if (ph.hold !== undefined && typeof ph.hold !== 'boolean') err(at, 'hold must be true or false');
  });
  if (s.console !== undefined) validateConsole(s.console, names ?? { channels: new Map([...sensors].map((id) => [id, {}])), constants: new Set(), tags: [] }, err);
}

/** The ids a console formula may use: channels, constants, stand valves (tag with '-' as '_') and setpoints. */
export const consoleVar = (tag: string) => tag.replace(/-/g, '_');

function validateConsole(input: unknown, n: ConsoleNames, err: (where: string, msg: string) => void): void {
  const at0 = 'simulation.console';
  if (!isObj(input)) return err(at0, 'must be an object: the stand console\'s main valve, plumbing, permissives, redlines and readouts');
  const c = input as Partial<ConsoleDef>;
  if (!n.firing) err(at0, 'needs roles.firingCommand: the console opens the main valve through it');
  if (!isObj(c.mainValve) || !isStr(c.mainValve.tag) || !c.mainValve.tag || !isStr(c.mainValve.name) || !c.mainValve.name) err(`${at0}.mainValve`, 'needs a tag and a name');
  const valves = new Set<string>();
  if (!Array.isArray(c.valves)) err(`${at0}.valves`, 'must be a list (empty for none)');
  else
    c.valves.forEach((v, i) => {
      const at = `${at0}.valves[${i}]`;
      if (!isObj(v)) return err(at, 'must be an object');
      if (!isStr(v.tag) || !n.tags.includes(v.tag)) err(at, `${JSON.stringify(v.tag)} is not one of the stand's valves (stand.valves: ${n.tags.join(', ') || 'none'})`);
      else if (valves.has(v.tag)) err(at, `${v.tag} is listed twice`);
      else valves.add(v.tag);
      if (typeof v.auto !== 'boolean') err(at, 'auto must be true or false: its position under the automatic sequence');
      for (const k of ['purge', 'closeAtFire'] as const) if (v[k] !== undefined && typeof v[k] !== 'boolean') err(at, `${k} must be true or false`);
    });
  const setpoints = new Set<string>();
  if (c.setpoints !== undefined && !Array.isArray(c.setpoints)) err(`${at0}.setpoints`, 'must be a list');
  else
    (c.setpoints ?? []).forEach((p, i) => {
      const at = `${at0}.setpoints[${i}]${isObj(p) && isStr(p.id) ? ` (${p.id})` : ''}`;
      if (!isObj(p)) return err(at, 'must be an object');
      if (!isStr(p.id) || !/^[A-Za-z][A-Za-z0-9_]*$/.test(p.id)) err(at, 'needs an id that is a name in formulas (letters, digits and _)');
      else if (setpoints.has(p.id) || n.channels.has(p.id) || n.constants.has(p.id)) err(at, `"${p.id}" is already a name`);
      else setpoints.add(p.id);
      if (!isStr(p.label) || !p.label) err(at, 'needs a label');
      if (!isStr(p.unit)) err(at, 'unit must be text');
      if (!(isNum(p.min) && isNum(p.max) && p.min < p.max)) err(at, 'min and max must be numbers, min below max');
      else if (!(isNum(p.value) && p.value >= p.min && p.value <= p.max)) err(at, 'value must be a number from min to max');
      if (p.step !== undefined && !(isNum(p.step) && p.step > 0)) err(at, 'step must be a number above 0');
    });
  const known = new Set<string>([...n.channels.keys(), ...n.constants, ...n.tags.map(consoleVar), ...setpoints]);
  const formula = (at: string, key: string, src: unknown, want: 'number' | 'boolean') => {
    if (!isStr(src)) return err(at, `${key} must be a formula (text)`);
    try {
      const ast = parse(src);
      if (typeOf(ast) !== want) err(at, `${key} must give ${want === 'number' ? 'a number' : 'true or false (a comparison)'}`);
      for (const r of references(ast)) if (!known.has(r)) err(at, `${key} uses "${r}", which is not a channel, a constant, a stand valve or a setpoint`);
    } catch (e) {
      if (e instanceof ExprError) err(at, `${key} "${src}": ${e.message}`);
      else throw e;
    }
  };
  const template = (at: string, key: string, src: unknown) => {
    if (src === undefined) return;
    if (!isStr(src)) return err(at, `${key} must be text`);
    for (const m of src.matchAll(/\{([^}]*)\}/g)) if (!n.channels.has(m[1]) && !setpoints.has(m[1])) err(at, `${key}: {${m[1]}} is not a channel or a setpoint`);
  };
  const pids = new Set<string>(['key', 'area', 'daq']);
  if (!Array.isArray(c.permissives)) err(`${at0}.permissives`, 'must be a list (empty for none)');
  else
    c.permissives.forEach((p, i) => {
      const at = `${at0}.permissives[${i}]${isObj(p) && isStr(p.id) ? ` (${p.id})` : ''}`;
      if (!isObj(p)) return err(at, 'must be an object');
      if (!isStr(p.id) || !p.id) err(at, 'needs an id');
      else if (pids.has(p.id)) err(at, `duplicate id "${p.id}" (key, area and daq are the console's own)`);
      else pids.add(p.id);
      if (!isStr(p.label) || !p.label) err(at, 'needs a label');
      formula(at, 'ok', p.ok, 'boolean');
      template(at, 'detail', p.detail);
      template(at, 'failing', p.failing);
    });
  const rids = new Set<string>();
  if (!Array.isArray(c.redlines)) err(`${at0}.redlines`, 'must be a list');
  else
    c.redlines.forEach((r, i) => {
      const at = `${at0}.redlines[${i}]`;
      if (!isObj(r)) return err(at, 'must be an object');
      const ch = isStr(r.channel) ? n.channels.get(r.channel) : undefined;
      if (!ch) err(at, `channel ${JSON.stringify(r.channel)} is not a sensor or derived channel`);
      if (r.kind !== 'hi' && r.kind !== 'lo') err(at, 'kind must be hi or lo');
      else if (ch && r.limit === undefined && !isNum(ch[r.kind])) err(at, `${r.channel} has no ${r.kind} redline of its own: give a limit`);
      if (r.limit !== undefined && !isNum(r.limit)) err(at, 'limit must be a number');
      if (!(isNum(r.persistMs) && r.persistMs >= 0)) err(at, 'persistMs must be a number of milliseconds');
      if (!isStr(r.label) || !r.label) err(at, 'needs a label');
      const id = isStr(r.id) ? r.id : `${String(r.channel)}-${String(r.kind)}`.toLowerCase();
      if (rids.has(id)) err(at, `duplicate redline id "${id}"`);
      rids.add(id);
    });
  if (!Array.isArray(c.readouts)) err(`${at0}.readouts`, 'must be a list of channel ids');
  else c.readouts.forEach((r, i) => !(isStr(r) && n.channels.has(r)) && err(`${at0}.readouts[${i}]`, `${JSON.stringify(r)} is not a sensor or derived channel`));
  if (c.rms !== undefined && !(Array.isArray(c.rms) && c.rms.every((r) => isStr(r) && n.channels.has(r)))) err(`${at0}.rms`, 'must be a list of channel ids');
  for (const k of ['steadyAfter', 'purgeSeconds'] as const) if (c[k] !== undefined && !(isNum(c[k]) && (c[k] as number) >= 0)) err(`${at0}.${k}`, 'must be a number of seconds');
  const q = c.sequence;
  if (q !== undefined) {
    if (!isObj(q)) err(`${at0}.sequence`, 'must be an object');
    else {
      if (q.pulse !== undefined && typeof q.pulse !== 'boolean') err(`${at0}.sequence`, 'pulse must be true or false');
      for (const k of ['burnS', 'maxBurnS', 'countdownS'] as const) if (q[k] !== undefined && !(isNum(q[k]) && (q[k] as number) > 0)) err(`${at0}.sequence`, `${k} must be a number of seconds above 0`);
      if (isNum(q.burnS) && isNum(q.maxBurnS) && q.burnS > q.maxBurnS) err(`${at0}.sequence`, 'burnS must not be longer than maxBurnS');
    }
  }
}

/** One-click presets: each names a failure mode with symptoms, and only that mode's knobs. */
export function validatePresets(input: unknown, modes: unknown[], err: (where: string, msg: string) => void): void {
  if (input === undefined) return;
  if (!Array.isArray(input)) return err('simulation.presets', 'must be a list');
  const ids = new Set<string>();
  input.forEach((q: Partial<PresetDef>, i) => {
    const at = `simulation.presets[${i}]${isObj(q) && isStr(q.id) ? ` (${q.id})` : ''}`;
    if (!isObj(q)) return err(at, 'must be an object');
    if (!isStr(q.id) || !q.id) err(at, 'needs an id');
    else if (ids.has(q.id)) err(at, `duplicate preset id "${q.id}"`);
    else ids.add(q.id);
    if (!isStr(q.label) || !q.label) err(at, 'needs a label');
    if (q.title !== undefined && !isStr(q.title)) err(at, 'title must be text');
    const m = modes.find((x) => isObj(x) && x.id === q.mode) as Record<string, unknown> | undefined;
    if (!m || !isObj(m.symptoms)) return err(at, `mode ${JSON.stringify(q.mode)} is not a failure mode with symptoms`);
    const keys = new Set(((m.symptoms as { params?: unknown[] }).params ?? []).map((p) => (isObj(p) ? p.key : '')));
    if (q.params !== undefined) {
      if (!isObj(q.params)) err(at, 'params must be an object of knob values');
      else for (const k of Object.keys(q.params)) if (!keys.has(k)) err(at, `mode ${q.mode} has no knob "${k}"`);
    }
    if (q.timing !== undefined && !isObj(q.timing)) err(at, 'timing must be an object');
  });
}

/** The symptoms of each failure mode (called with the library's modes). */
export function validateSymptoms(modes: unknown[], sensors: Set<string>, err: (where: string, msg: string) => void): void {
  modes.forEach((m, i) => {
    if (!isObj(m) || m.symptoms === undefined) return;
    const at = `failures.modes[${i}] (${String(m.id)}).symptoms`;
    const s = m.symptoms;
    if (!isObj(s)) return err(at, 'must be an object');
    if (!isStr(s.clues) || !s.clues) err(at, 'needs clues: what an operator should be able to spot');
    if (s.physics !== undefined && !isStr(s.physics)) err(at, 'physics must be a Lua function body');
    if (s.sensors !== undefined && !isStr(s.sensors)) err(at, 'sensors must be a Lua function body');
    if (!isStr(s.physics) && !isStr(s.sensors)) err(at, 'needs a physics or a sensors script (or both)');
    if (s.timing !== undefined) {
      if (!isObj(s.timing)) err(`${at}.timing`, 'must be an object');
      else {
        const t = s.timing;
        if (t.start !== undefined && !['now', 'next-ignition', 'firing'].includes(t.start as string)) err(`${at}.timing`, 'start must be now, next-ignition or firing');
        for (const k of ['delayS', 'rampS', 'durationS'] as const) if (t[k] !== undefined && !(isNum(t[k]) && t[k] >= 0)) err(`${at}.timing`, `${k} must be a number of seconds ≥ 0`);
        if (t.endAtShutdown !== undefined && typeof t.endAtShutdown !== 'boolean') err(`${at}.timing`, 'endAtShutdown must be true or false');
      }
    }
    if (s.params === undefined) return;
    if (!Array.isArray(s.params)) return err(at, 'params must be a list');
    const keys = new Set<string>();
    s.params.forEach((p: unknown, j) => {
      const pat = `${at}.params[${j}]${isObj(p) && isStr(p.key) ? ` (${p.key})` : ''}`;
      if (!isObj(p)) return err(pat, 'must be an object');
      if (!isStr(p.key) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.key)) err(pat, 'needs a key (a Lua name: p.<key> in the scripts)');
      else if (keys.has(p.key)) err(pat, `duplicate key "${p.key}"`);
      else keys.add(p.key);
      if (!isStr(p.label) || !p.label) err(pat, 'needs a label');
      if (p.type === 'number') {
        if (![p.min, p.max, p.step, p.default].every(isNum)) err(pat, 'a number needs min, max, step and default');
        else if (!((p.min as number) <= (p.default as number) && (p.default as number) <= (p.max as number))) err(pat, 'default must be between min and max');
        if (!isStr(p.unit)) err(pat, 'a number needs a unit ("" for none)');
      } else if (p.type === 'choice') {
        const opts = Array.isArray(p.options) ? p.options : [];
        if (!opts.length || !opts.every((o: unknown) => isObj(o) && isStr(o.value) && isStr(o.label))) err(pat, 'a choice needs options, each with a value and a label');
        else if (!opts.some((o: { value: string }) => o.value === p.default)) err(pat, 'default must be one of the options');
      } else if (p.type === 'channel') {
        const opts = p.options;
        if (opts !== undefined && !(Array.isArray(opts) && opts.length && opts.every(isStr))) err(pat, 'options must list sensor ids');
        for (const c of [...(Array.isArray(opts) ? opts : []), p.default]) if (!(isStr(c) && sensors.has(c))) err(pat, `${JSON.stringify(c)} is not a sensor id`);
        if (Array.isArray(opts) && isStr(p.default) && !opts.includes(p.default)) err(pat, 'default must be one of the options');
      } else err(pat, 'type must be number, choice or channel');
    });
  });
}
