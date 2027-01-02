/**
 * HotFire ingest protocol, version 1: how any data source talks to the viewer.
 *
 * The Game Master is one client of this protocol; a DAQ gateway, a replay tool or
 * another team's simulator can be another. The full description, with examples,
 * is in docs/API.md. In short, a source sends:
 *
 *   1. one `stream` message: who it is, the sample rate, the units, and which
 *      channel each column of its data is;
 *   2. any number of `samples` messages;
 *   3. optionally `status` messages (a line of text the viewer shows), `state`
 *      messages (the stand's discretes: firing-control state and valves), and `end`.
 *
 * The same messages travel over every transport HotFire listens on:
 * a same-origin BroadcastChannel, window.postMessage, a WebSocket, or the
 * in-page JavaScript API. Over a WebSocket, a binary frame is a `samples`
 * message whose payload is the frame itself, and a text frame is a JSON
 * message (or plain CSV / NDJSON rows; see docs/API.md).
 *
 * Messages are plain objects, so they survive structured cloning and JSON.
 */
import type { StandStateName } from './stand';

export const PROTOCOL_VERSION = 1;

/** Same-origin pages reach every open viewer on this BroadcastChannel. */
export const INGEST_CHANNEL = 'hotfire-ingest-v1';

/** How often a viewer announces itself, and how long a quiet source stays "live". */
export const VIEWER_HEARTBEAT_MS = 500;
export const SOURCE_TIMEOUT_MS = 2000;

/**
 * The relay server (server/, docs/SERVER.md): sources connect to RELAY_PUBLISH_PATH, viewers to
 * RELAY_LIVE_PATH, both WebSockets carrying these same messages. The relay passes every source's
 * messages on to every viewer, and the viewers' heartbeats back to every source.
 */
export const RELAY_PORT = 8090;
export const RELAY_PUBLISH_PATH = '/v1/publish';
export const RELAY_LIVE_PATH = '/v1/live';

/** What the relay sends a source when it refuses one of its messages. The message is not passed on. */
export interface RelayErrorMessage {
  hotfire: 1;
  type: 'relay-error';
  message: string;
  /** The stream the refused message was for, if it named one. */
  stream?: string;
}

/** Bytes per value of each binary dtype. */
export const DTYPE_BYTES: Record<DType, number> = { float32: 4, float64: 8, int16: 2, uint16: 2, int32: 4, uint32: 4 };

/**
 * What the numbers mean.
 *  - 'eu':     engineering units (psia, g/s, N, °C, g, torr), used as they are.
 *  - 'counts': raw 16-bit ADC counts, converted on the GPU with the stand's calibrations.
 */
export type Units = 'eu' | 'counts';

/** Element type of a binary payload (always little-endian). */
export type DType = 'float32' | 'float64' | 'int16' | 'uint16' | 'int32' | 'uint32';
export const DTYPES: readonly DType[] = ['float32', 'float64', 'int16', 'uint16', 'int32', 'uint32'];

/**
 * Order of values in a binary payload with C channels and N samples.
 *  - 'interleaved': sample-major, c0 c1 … c(C−1) c0 c1 …  (WAV, most DAQ cards)
 *  - 'planar':      channel-major, N values of c0, then N values of c1, …
 */
export type Layout = 'interleaved' | 'planar';

/**
 * 'live': the source sends data as it happens; the viewer shows it as soon as it arrives.
 * 'replay': the source sends faster than real time (a file); the viewer plays it at the sample rate.
 */
export type Pacing = 'live' | 'replay';

export interface StreamMessage {
  hotfire: 1;
  type: 'stream';
  /** Unique per stream. A repeated `stream` with the same id is a no-op, so sources may re-announce freely. */
  id: string;
  /** Shown in the viewer, e.g. "Game Master" or "Stand 3 DAQ". */
  source: string;
  /** Samples per second, per channel. */
  sampleRate: number;
  /** Default 'eu'. */
  units?: Units;
  /**
   * Channel tag of each column, in data order (e.g. ["PC", "PINJ-OX", …]). Default: the stand's 16 raw
   * channels in their standard order. Unknown names and the GPU-derived channels (O/F, ISP, C*) are ignored.
   */
  channels?: string[];
  /** For binary payloads. Default 'float32'. */
  dtype?: DType;
  /** For binary payloads. Default 'interleaved'. */
  layout?: Layout;
  /** Default 'live'. */
  pacing?: Pacing;
  /**
   * The engine spec the data comes from, if the source knows it. HotFire does not need it; a recorder keeps it
   * with the run, so a recording can be traced to the spec (and its exact version, by hash) that made it.
   */
  spec?: StreamSpec;
  /** The channel (one of `channels`) that is the firing command, 0/1. A recorder lists a run's firings from it. */
  firing?: string;
  /**
   * Set by a relay, only on the `stream` message it sends a viewer that joins while the stream is live: how many
   * samples per channel of the stream went by before this viewer joined. A recorder uses it to place the samples
   * that follow, and to size the gap if it was away.
   */
  relay?: { samplesBefore: number };
}

export interface StreamSpec {
  id: string;
  name?: string;
  /** SHA-256 (hex) of the spec as the source loaded it. */
  hash?: string;
}

/** Numbers in one of four shapes; use whichever is natural for the sender. */
export type SamplesPayload =
  /** Binary, described by the stream's dtype / layout / channels. */
  | { data: ArrayBuffer | ArrayBufferView }
  /** One array per channel tag: { PC: [125.1, 125.0, …], "PINJ-OX": […] }. */
  | { columns: Record<string, ArrayLike<number>> }
  /** One array per sample, in the stream's channel order. */
  | { rows: ArrayLike<number>[] }
  /** One object per sample: [{ PC: 125.1, "PINJ-OX": 163.0 }, …]. A `t` key is ignored. */
  | { records: Record<string, number>[] };

export type SamplesMessage = { hotfire: 1; type: 'samples'; stream: string } & SamplesPayload;

export interface StatusMessage {
  hotfire: 1;
  type: 'status';
  stream: string;
  /** Short state, e.g. "STEADY-STATE BURN". */
  text: string;
  /** Secondary text, e.g. "T+3.21 s". */
  detail?: string;
}

/**
 * The stand's discretes (src/shared/stand.ts): its firing-control state and which
 * valves are open. Optional; send one whenever something changes. Each field sent
 * replaces what the viewer knew; fields left out keep their last value, and
 * `valves` may name only the valves that changed.
 *
 * A state message takes effect at the next sample the source sends, so send it
 * between the `samples` message that ends before the change and the one that
 * starts at it. HotFire keeps the history, so its timeline shows the state at
 * any moment of the run.
 */
export interface StateMessage {
  hotfire: 1;
  type: 'state';
  stream: string;
  /** Firing-control state; null if the source has none. */
  stand?: StandStateName | null;
  /** Open (true) or closed (false), by tag, e.g. { "HV-101": true, "VV-202": false }. Unknown tags are ignored. */
  valves?: Record<string, boolean>;
}

export interface EndMessage {
  hotfire: 1;
  type: 'end';
  stream: string;
  reason?: string;
}

export type SourceMessage = StreamMessage | SamplesMessage | StatusMessage | StateMessage | EndMessage;

/** What a viewer broadcasts so sources know someone is listening (and can re-announce their stream). */
export interface ViewerMessage {
  hotfire: 1;
  type: 'viewer';
  viewerId: string;
  /** Id of the stream the viewer is showing, if any. */
  showing: string | null;
  paused: boolean;
}

export const isProtocolMessage = (m: unknown): m is SourceMessage | ViewerMessage =>
  typeof m === 'object' && m !== null && (m as { hotfire?: unknown }).hotfire === PROTOCOL_VERSION && typeof (m as { type?: unknown }).type === 'string';
