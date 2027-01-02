/**
 * Messages between the Game Master page and its simulation worker.
 *
 * The worker owns the simulator. It streams samples to every HotFire viewer over
 * the public ingest protocol (src/shared/ingest-protocol.ts), exactly as any
 * third-party data source would, and reports its state to the page so the page
 * can show the fault list. Running in a worker keeps the data flowing when the
 * Game Master's window is in the background, where browsers slow page timers down.
 */
import type { FaultTiming } from '../shared/spec/types';
import type { SpecFaultSnapshot } from './sim/spec-sim';
import type { ConsoleCommand, ConsoleSnapshot } from './sim/console';
import type { RecordingFormat, RecordingUnits } from './recording';
import type { LinkStatus } from './server-link';

export type ParamValue = number | string;

export type PageToWorker =
  /** kind: a failure mode id of the spec's (one with symptoms). */
  | { type: 'add'; uid: string; spec: { kind: string; params: Record<string, ParamValue>; timing: FaultTiming } }
  | { type: 'clear'; uid: string }
  | { type: 'clear-all' }
  /** 'auto', a phase id to hold, or (a spec the stand's console drives) 'console'. */
  | { type: 'mode'; mode: string }
  /** One of the spec's presets, by id. */
  | { type: 'inject'; preset: string }
  /** Start the engine (a new stream from t = 0) or stop it (end the stream). It starts off. */
  | { type: 'power'; on: boolean }
  /** Pause or resume a running engine. */
  | { type: 'run'; running: boolean }
  | { type: 'console'; command: ConsoleCommand }
  /** Publish to a relay server as well (ws://…/v1/publish, with ?token=… if it needs one), or stop (null). */
  | { type: 'publish'; url: string | null }
  /** sampleRate: the simulation's, or a whole division of it (every k-th sample is kept). */
  | { type: 'record'; format: RecordingFormat; units: RecordingUnits; seconds: number; sampleRate: number };

export interface SimState {
  type: 'state';
  /** null while the engine is off. */
  streamId: string | null;
  /** The engine is on and streaming (paused or not). */
  on: boolean;
  sampleRate: number;
  t: number;
  phase: string;
  /** "T+3.21 s" or "held 4.0 s". */
  clock: string;
  firing: boolean;
  running: boolean;
  mode: string;
  /** Presets (by id) whose failure is armed or active. */
  armed: string[];
  faults: SpecFaultSnapshot[];
  /** HotFire viewers heard from recently, and how many of them are showing this stream. */
  viewers: number;
  showing: number;
  /** The stand controller, for the operator console tab (a spec with simulation.console). */
  console?: ConsoleSnapshot;
  /** The Game Master pages driving this simulation (a popup console and a full tab share one). */
  pages: number;
  /** The link to a relay server, if the page asked for one. */
  server: LinkStatus | null;
}

export type WorkerToPage =
  | SimState
  | { type: 'recording'; name: string; mime: string; bytes: ArrayBuffer }
  | { type: 'recording-error'; message: string }
  /** The spec's simulation could not start, or its Lua failed while running. */
  | { type: 'sim-error'; message: string };

export const STATE_MS = 200;
