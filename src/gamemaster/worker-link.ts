/**
 * Messages between the Game Master page and its simulation worker.
 *
 * The worker owns the simulator. It streams samples to every HotFire viewer over
 * the public ingest protocol (src/shared/ingest-protocol.ts), exactly as any
 * third-party data source would, and reports its state to the page so the page
 * can show the fault list. Running in a worker keeps the data flowing when the
 * Game Master's window is in the background, where browsers slow page timers down.
 */
import type { FaultSnapshot, FaultSpec } from './sim/faults';
import type { Anomaly, TestMode } from './sim/hotfire';
import type { ConsoleCommand, ConsoleSnapshot } from './sim/console';
import type { RecordingFormat, RecordingUnits } from './recording';

export type PageToWorker =
  | { type: 'add'; uid: string; spec: FaultSpec }
  | { type: 'clear'; uid: string }
  | { type: 'clear-all' }
  | { type: 'mode'; mode: TestMode }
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
  mode: TestMode;
  armed: Anomaly[];
  faults: FaultSnapshot[];
  /** HotFire viewers heard from recently, and how many of them are showing this stream. */
  viewers: number;
  showing: number;
  /** The stand controller, for the operator console tab. */
  console: ConsoleSnapshot;
}

export type WorkerToPage =
  | SimState
  | { type: 'recording'; name: string; mime: string; bytes: ArrayBuffer }
  | { type: 'recording-error'; message: string };

export const STATE_MS = 200;
