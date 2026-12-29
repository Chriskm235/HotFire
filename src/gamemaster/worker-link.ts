/**
 * Messages between the Game Master page and its simulation worker.
 *
 * The worker owns the simulator. It streams samples to every HotFire viewer over
 * the public ingest protocol (src/shared/ingest-protocol.ts), exactly as any
 * third-party data source would, and reports its state to the page so the page
 * can show the fault list. Running in a worker keeps the data flowing when the
 * Game Master's window is in the background, where browsers slow page timers down.
 */
import type { FaultSnapshot, FaultTiming, ParamValue } from './sim/faults';
import type { Anomaly } from './sim/hotfire';
import type { ConsoleCommand, ConsoleSnapshot } from './sim/console';
import type { RecordingFormat, RecordingUnits } from './recording';

export type PageToWorker =
  /** kind: a fault of the biprop's library, or a failure mode id of the spec's. */
  | { type: 'add'; uid: string; spec: { kind: string; params: Record<string, ParamValue>; timing: FaultTiming } }
  | { type: 'clear'; uid: string }
  | { type: 'clear-all' }
  /** 'auto', a phase id to hold, or (the biprop) 'console'. */
  | { type: 'mode'; mode: string }
  | { type: 'inject'; anomaly: Anomaly }
  | { type: 'run'; running: boolean }
  | { type: 'console'; command: ConsoleCommand }
  | { type: 'record'; format: RecordingFormat; units: RecordingUnits; seconds: number; sampleRate: number };

export interface SimState {
  type: 'state';
  streamId: string;
  sampleRate: number;
  t: number;
  phase: string;
  /** "T+3.21 s" or "held 4.0 s". */
  clock: string;
  firing: boolean;
  running: boolean;
  mode: string;
  armed: Anomaly[];
  faults: Array<Omit<FaultSnapshot, 'kind'> & { kind: string }>;
  /** HotFire viewers heard from recently, and how many of them are showing this stream. */
  viewers: number;
  showing: number;
  /** The stand controller, for the operator console tab (the biprop only). */
  console?: ConsoleSnapshot;
}

export type WorkerToPage =
  | SimState
  | { type: 'recording'; name: string; mime: string; bytes: ArrayBuffer }
  | { type: 'recording-error'; message: string }
  /** The spec's simulation could not start, or its Lua failed while running. */
  | { type: 'sim-error'; message: string };

export const STATE_MS = 200;
