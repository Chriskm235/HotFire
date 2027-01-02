/**
 * Which engine spec runs, in HotFire and in the Game Master (they share this browser's storage). In order:
 *   1. `?engine=<example id>` in the URL: one of the built-in examples (not saved);
 *   2. a spec the user imported or edited, kept in this browser (localStorage);
 *   3. the example biprop thruster.
 * A saved spec that no longer passes the checks is set aside with its problems shown, rather
 * than half-loaded.
 */
import { BIPROP_JSON as bipropJson } from './examples';
import { SOLID_JSON as solidJson } from './examples';
import { CRYO_JSON as cryoJson } from './examples';
import { ChannelSet } from './channel-set';
import type { EngineSpec } from './types';
import { serializeBundle, validateSpec } from './validate';

export interface ExampleSpec {
  spec: EngineSpec;
  /** What it shows off, for the example picker. */
  blurb: string;
}

const example = (json: unknown, blurb: string): ExampleSpec => {
  const c = validateSpec(json);
  if (!c.spec) throw new Error(`built-in example spec is invalid: ${c.errors.join('; ')}`);
  return { spec: c.spec, blurb };
};

export const EXAMPLES: ExampleSpec[] = [
  example(bipropJson, 'The Game Master simulates this stand, faults included. It has the full engine schematic and failure detector.'),
  example(solidJson, 'No propellant flow: the GPU derives the thrust coefficient instead. Its schematic shows the motor on its thrust stand. The Game Master simulates it from this spec, its nine failures included.'),
  example(cryoJson, 'A cryogenic turbopump engine: the cooling jacket warms the hydrogen that drives the turbine, and a bypass valve holds Pc. Chill-down, helium and purge on the stand; fourteen failures, from a warm pump inlet to a cracked jacket.'),
];

const KEY = 'hotfire.engine-spec';

export interface ActiveSpec {
  set: ChannelSet;
  /** Where it came from. */
  origin: 'example' | 'saved' | 'url';
  /** A saved spec that could not be used, and why (the example was loaded instead). */
  problem: string | null;
}

export function loadActiveSpec(): ActiveSpec {
  const want = new URLSearchParams(location.search).get('engine');
  if (want) {
    const ex = EXAMPLES.find((e) => e.spec.id === want);
    if (ex) return { set: new ChannelSet(ex.spec), origin: 'url', problem: null };
  }
  let text: string | null = null;
  try {
    text = localStorage.getItem(KEY);
  } catch {
    // storage blocked (private mode, a sandboxed frame): run the example
  }
  if (text) {
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // fall through to the check, which reports it
    }
    const c = validateSpec(json);
    if (c.spec) return { set: new ChannelSet(c.spec), origin: 'saved', problem: null };
    return { set: new ChannelSet(EXAMPLES[0].spec), origin: 'example', problem: `The saved engine spec could not be used: ${c.errors.slice(0, 3).join('; ')}` };
  }
  return { set: new ChannelSet(EXAMPLES[0].spec), origin: 'example', problem: null };
}

/** Keep `spec` as this browser's engine spec (it takes effect on the next load). */
export function saveSpec(spec: EngineSpec): void {
  localStorage.setItem(KEY, serializeBundle(spec));
}

/** Forget the saved spec: the next load runs the example biprop. */
export function clearSavedSpec(): void {
  localStorage.removeItem(KEY);
}
