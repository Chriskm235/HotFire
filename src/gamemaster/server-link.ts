/**
 * The Game Master's link to a relay server (server/, docs/SERVER.md): the same ingest-protocol messages it
 * puts on its BroadcastChannel, sent over a WebSocket to the relay's /v1/publish, which passes them to every
 * HotFire viewer connected to it. Samples go as binary frames (the stream's float32 planar block, byte for
 * byte), everything else as JSON text. The relay sends the viewers' heartbeats back, so the Game Master counts
 * a viewer on the server exactly as it counts one in this browser.
 *
 * It reconnects with back-off, like HotFire's own WebSocket client, and on every (re)connect calls `onOpen` so
 * the worker announces its stream again. If the relay cannot keep up and more than MAX_BUFFER bytes wait to be
 * sent, the link drops the connection and reconnects rather than leave a hole in the stream: the viewers see the
 * stream end and start again.
 */
import { isProtocolMessage, type RelayErrorMessage, type SourceMessage, type ViewerMessage } from '../shared/ingest-protocol';

export const MAX_BUFFER = 8 << 20;

/** One protocol message as a WebSocket frame: binary samples as their bytes, anything else as JSON text. */
export function toFrame(m: SourceMessage): string | Uint8Array<ArrayBuffer> {
  if (m.type === 'samples' && 'data' in m && m.data !== undefined) {
    const d = m.data;
    return d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength);
  }
  return JSON.stringify(m);
}

export interface LinkStatus {
  url: string;
  state: 'connecting' | 'open' | 'closed';
  /** The last problem: the relay refused a message, could not be reached, or fell behind. */
  error: string | null;
  /** Frames sent since the link was made. */
  sent: number;
}

export interface LinkHandlers {
  /** Connected (or reconnected): send the stream message, and the stand state, again. */
  onOpen: () => void;
  /** A viewer's heartbeat, passed on by the relay. */
  onViewer: (v: ViewerMessage) => void;
}

export class ServerLink {
  private ws: WebSocket | null = null;
  private retryMs = 500;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly handlers: LinkHandlers;
  readonly url: string;
  state: LinkStatus['state'] = 'connecting';
  error: string | null = null;
  sent = 0;

  constructor(url: string, handlers: LinkHandlers) {
    if (!/^wss?:\/\//i.test(url)) throw new Error(`a relay URL starts with ws:// or wss://, got "${url}"`);
    this.url = url;
    this.handlers = handlers;
    this.connect();
  }

  private connect() {
    this.state = 'connecting';
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.state = 'closed';
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.state = 'open';
      this.retryMs = 500;
      this.error = null;
      this.handlers.onOpen();
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      let m: unknown;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (isProtocolMessage(m) && m.type === 'viewer') this.handlers.onViewer(m as ViewerMessage);
      else if ((m as RelayErrorMessage)?.type === 'relay-error') this.error = `the relay refused a message: ${(m as RelayErrorMessage).message}`;
    };
    ws.onclose = (e) => {
      this.state = 'closed';
      if (e.code === 1008 || e.code === 1013 || e.reason) this.error ??= e.reason || `closed (${e.code})`;
      if (!this.stopped) {
        this.timer = setTimeout(() => this.connect(), this.retryMs);
        this.retryMs = Math.min(10_000, this.retryMs * 2);
      }
    };
    ws.onerror = () => {
      // a refused upgrade (a wrong token is 401) looks the same as an unreachable server from a browser
      if (this.state === 'connecting') this.error = `cannot reach ${this.url.replace(/([?&]token=)[^&]*/, '$1…')} (is it running, and is the token right?)`;
    };
  }

  /** Send one message if connected; while not, messages are dropped (the stream is announced again on connect). */
  send(m: SourceMessage): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFER) {
      this.error = 'the relay fell behind; reconnecting';
      ws.close();
      return;
    }
    ws.send(toFrame(m));
    this.sent++;
  }

  status(): LinkStatus {
    return { url: this.url.replace(/([?&]token=)[^&]*/, '$1…'), state: this.state, error: this.error, sent: this.sent };
  }

  close(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close(1000, 'publishing stopped');
  }
}
