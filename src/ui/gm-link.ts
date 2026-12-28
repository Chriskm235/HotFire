/**
 * Messages between the Game Master page and the viewer.
 *
 * Both pages are served from the same origin, so they talk over a
 * BroadcastChannel: no server is needed, which keeps the site static and
 * runnable from GitHub Pages. The viewer owns the simulator; the Game Master
 * only sends commands and renders the fault list the viewer reports back.
 */
import type { FaultSnapshot, FaultSpec } from '../sim/faults';
import type { TestMode } from '../sim/hotfire';

export const GM_CHANNEL = 'hotfire-game-master-v1';

export type GmToViewer =
  | { type: 'hello' }
  | { type: 'add'; uid: string; spec: FaultSpec }
  | { type: 'clear'; uid: string }
  | { type: 'clear-all' }
  | { type: 'mode'; mode: TestMode };

export interface ViewerState {
  type: 'state';
  viewerId: string;
  t: number;
  phase: string;
  firing: boolean;
  paused: boolean;
  mode: TestMode;
  faults: FaultSnapshot[];
}

export type ViewerToGm = ViewerState | { type: 'bye'; viewerId: string };

/** How often each side announces itself, and how long silence means the other page is gone. */
export const HEARTBEAT_MS = 250;
export const TIMEOUT_MS = 1500;
