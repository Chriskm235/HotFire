/**
 * The ways data reaches HotFire. Each one only moves messages; decoding is the
 * adapter's and hub's job, so every transport accepts every format.
 *
 *   BroadcastChannel  same-origin pages (the Game Master), protocol messages
 *   postMessage       any page that opened or embeds the viewer, any format
 *   WebSocket         a DAQ gateway or relay; JSON / CSV / NDJSON text frames, binary frames
 *   File or URL       a recording: CSV, TSV, JSON, NDJSON, WAV or raw binary, replayed in real time
 */
import {
  INGEST_CHANNEL,
  VIEWER_HEARTBEAT_MS,
  isProtocolMessage,
  type SourceMessage,
  type ViewerMessage,
} from '../../shared/ingest-protocol';
import { Adapter, type StreamDefaults } from './adapter';
import { DecodeError, parseWav } from './decoders';
import type { SourceHub } from './hub';

export interface ViewerInfo {
  viewerId: string;
  paused: () => boolean;
}

/**
 * Listen on the same-origin BroadcastChannel, and announce this viewer there and to
 * any page that opened or embeds it, so sources can (re-)send their stream message.
 */
export function listenLocal(hub: SourceHub, viewer: ViewerInfo): () => void {
  const bc = new BroadcastChannel(INGEST_CHANNEL);
  bc.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (isProtocolMessage(m) && m.type !== 'viewer') hub.handle(m as SourceMessage, 'BroadcastChannel');
  };

  // window.postMessage: one adapter per sending origin, so loose formats work too
  const adapters = new Map<string, Adapter>();
  const onMessage = (e: MessageEvent) => {
    if (e.source === window) return;
    const m = e.data;
    if (isProtocolMessage(m) && m.type === 'viewer') return;
    const origin = e.origin || 'unknown origin';
    let a = adapters.get(origin);
    if (!a) adapters.set(origin, (a = new Adapter(hub, `postMessage from ${origin}`, { source: origin }, 'pm')));
    a.receive(m);
  };
  addEventListener('message', onMessage);

  const announce = () => {
    const m: ViewerMessage = { hotfire: 1, type: 'viewer', viewerId: viewer.viewerId, showing: hub.active?.meta.id ?? null, paused: viewer.paused() };
    bc.postMessage(m);
    // The heartbeat carries no data, so any origin may see it.
    if (window.opener && window.opener !== window) (window.opener as Window).postMessage(m, '*');
    if (window.parent !== window) window.parent.postMessage(m, '*');
  };
  announce();
  const timer = setInterval(announce, VIEWER_HEARTBEAT_MS);
  return () => {
    clearInterval(timer);
    removeEventListener('message', onMessage);
    bc.close();
  };
}

/**
 * A WebSocket client that reconnects with back-off until closed. Given `viewer`, it also sends the viewer
 * heartbeat up the socket every VIEWER_HEARTBEAT_MS, as a JSON text frame, so the far end (a relay server, and
 * through it the source) knows this viewer is there and which stream it shows. A source that does not want it
 * can ignore text frames it receives.
 *
 * A replay from a HotFire server (…/v1/runs/{id}/replay) plays once: when it ends, the socket is not reopened.
 */
export const isReplayUrl = (url: string) => /\/v1\/runs\/[^/?#]+\/replay(?:[?#]|$)/.test(url);

export class WebSocketSource {
  private ws: WebSocket | null = null;
  private adapter: Adapter | null = null;
  private retryMs = 500;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  state: 'connecting' | 'open' | 'closed' = 'connecting';
  /** Reopened when it closes (a live feed), or played once (a replay). */
  readonly reconnect: boolean;

  constructor(
    private readonly hub: SourceHub,
    readonly url: string,
    private readonly defaults: StreamDefaults = {},
    private readonly viewer?: ViewerInfo,
    opts: { reconnect?: boolean } = {},
  ) {
    if (!/^wss?:\/\//i.test(url)) throw new DecodeError(`a WebSocket URL starts with ws:// or wss://, got "${url}"`);
    this.reconnect = opts.reconnect ?? !isReplayUrl(url);
    this.connect();
  }

  private heartbeat(ws: WebSocket) {
    if (!this.viewer || ws.readyState !== WebSocket.OPEN) return;
    const m: ViewerMessage = { hotfire: 1, type: 'viewer', viewerId: this.viewer.viewerId, showing: this.hub.active?.meta.id ?? null, paused: this.viewer.paused() };
    ws.send(JSON.stringify(m));
  }

  private connect() {
    this.state = 'connecting';
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const adapter = new Adapter(this.hub, `WebSocket ${this.url}`, { source: this.url, ...this.defaults }, 'ws');
    this.adapter = adapter;
    ws.onopen = () => {
      this.state = 'open';
      this.retryMs = 500;
      this.heartbeat(ws);
      if (this.viewer) this.beat = setInterval(() => this.heartbeat(ws), VIEWER_HEARTBEAT_MS);
    };
    ws.onmessage = (e) => adapter.receive(e.data);
    ws.onclose = (e) => {
      // a replay the server could not play says why in its close reason
      if (!this.reconnect && e.code !== 1000 && e.reason) this.hub.error(e.reason, `WebSocket ${this.url}`);
      if (this.beat) clearInterval(this.beat);
      this.beat = null;
      adapter.finish('connection closed');
      this.state = 'closed';
      if (!this.stopped && this.reconnect) {
        this.timer = setTimeout(() => this.connect(), this.retryMs);
        this.retryMs = Math.min(10_000, this.retryMs * 2);
      }
    };
    ws.onerror = () => this.hub.error(`cannot reach ${this.url}`, `WebSocket ${this.url}`);
  }

  close(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.beat) clearInterval(this.beat);
    this.ws?.close();
    this.adapter?.finish('disconnected');
  }
}

const BINARY_EXT = /\.(bin|raw|dat|f32|f64|i16|u16|i32|u32)$/i;

/**
 * Load a recording and replay it at its sample rate. The format is found from the
 * content (a RIFF header is WAV; text starting with '{' or '[' is JSON / NDJSON;
 * other text is CSV / TSV) or, for raw binary, from the file extension plus
 * `defaults` (dtype, layout, channels, sampleRate).
 */
export async function loadRecording(hub: SourceHub, input: Blob | string, defaults: StreamDefaults = {}): Promise<void> {
  const name = typeof input === 'string' ? input : (input as File).name || 'recording';
  const transport = typeof input === 'string' ? `URL ${input}` : `file ${name}`;
  let bytes: ArrayBuffer;
  try {
    if (typeof input === 'string') {
      const res = await fetch(input);
      if (!res.ok) throw new DecodeError(`${res.status} ${res.statusText}`);
      bytes = await res.arrayBuffer();
    } else bytes = await input.arrayBuffer();
  } catch (e) {
    hub.error(`cannot read ${name}: ${e instanceof Error ? e.message : e}`, transport);
    return;
  }
  const source = defaults.source ?? name.split(/[\\/]/).pop()!;
  const adapter = new Adapter(hub, transport, { pacing: 'replay', ...defaults, source }, 'file');
  const head = new Uint8Array(bytes, 0, Math.min(12, bytes.byteLength));
  const ascii = String.fromCharCode(...head);
  try {
    if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WAVE') {
      const wav = parseWav(bytes);
      adapter.stream = null;
      const id = `file-wav-${Date.now().toString(36)}`;
      hub.handle({ hotfire: 1, type: 'stream', pacing: 'replay', ...defaults, id, source, sampleRate: defaults.sampleRate ?? wav.sampleRate }, transport);
      hub.pushTable(id, wav.table, transport);
      hub.handle({ hotfire: 1, type: 'end', stream: id, reason: 'end of file' }, transport);
      return;
    }
    if (BINARY_EXT.test(name) || defaults.dtype) {
      adapter.receive(bytes);
    } else {
      adapter.receive(new TextDecoder().decode(bytes));
    }
    adapter.finish('end of file');
  } catch (e) {
    hub.error(e instanceof Error ? e.message : String(e), transport);
  }
}
