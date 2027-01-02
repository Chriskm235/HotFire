/**
 * The built-in example specs, read from their project folders (examples/<name>/, see project.ts) as
 * the build bundles them. Each is the spec as the files give it, not yet checked: the code that
 * uses one runs validateSpec on it, as on any spec.
 */
import { specFromFiles, type ProjectFile } from './project';
import type { EngineSpec } from './types';

const RAW = import.meta.glob('./examples/**/*', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** An example's files, by their path in its folder. */
export function exampleFiles(folder: string): ProjectFile[] {
  const pre = `./examples/${folder}/`;
  return Object.entries(RAW)
    .filter(([p]) => p.startsWith(pre))
    .map(([p, text]) => ({ path: p.slice(pre.length), text }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function read(folder: string): EngineSpec {
  const r = specFromFiles(exampleFiles(folder));
  if (!r.spec || r.errors.length) throw new Error(`the example project ${folder} could not be read: ${r.errors.join('; ')}`);
  return r.spec;
}

/** The example biprop thruster (examples/biprop-100lbf/). */
export const BIPROP_JSON: EngineSpec = read('biprop-100lbf');
/** The example 98 mm solid motor (examples/solid-motor/). */
export const SOLID_JSON: EngineSpec = read('solid-motor');
/** The example 25 kN LOX/LH2 expander-cycle engine (examples/expander-25kn/). */
export const CRYO_JSON: EngineSpec = read('expander-25kn');
