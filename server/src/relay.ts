/**
 * The HotFire relay: a WebSocket server between data sources and viewers.
 *
 * Sources (the Game Master, a DAQ bridge, a replay tool) connect to /v1/publish and send HotFire's ingest
 * protocol, version 1 (src/shared/ingest-protocol.ts, docs/API.md): JSON text frames for messages, binary
 * frames for the samples of the connection's current stream. Viewers (HotFire pages) connect to /v1/live and
 * receive the same protocol, so HotFire's existing WebSocket client reads it with no changes. Viewers' heartbeats
 * go back to every source, which is how the Game Master's console knows a DAQ viewer is watching.
 *
 * What the relay adds on the way through:
 *  - it checks every message before passing it on, and answers a source's mistakes with a `relay-error`;
 *  - one source cannot take over another's stream id;
 *  - binary frames are passed on byte for byte. With several sources, a viewer's socket carries all of them, and
 *    a binary frame belongs to the stream announced last on that socket, so before a frame of a different stream
 *    the relay repeats that stream's `stream` message (a repeat is a no-op to HotFire, it only switches the
 *    socket's current stream);
 *  - a viewer that joins mid-run gets each live stream's `stream` message (with `relay.samplesBefore`, the samples
 *    it missed), its stand state so far (merged, as HotFire merges it) and its latest `status`, so it picks the
 *    run up at the next sample;
 *  - a viewer that falls too far behind is disconnected (1013, try again) rather than sent a stream with a hole in
 *    it; HotFire reconnects on its own and picks the run up again;
 *  - /healthz, /metrics (Prometheus) and /v1/streams (the live streams, as JSON) over plain HTTP.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  DTYPES,
  DTYPE_BYTES,
  RELAY_LIVE_PATH,
  RELAY_PUBLISH_PATH,
  type DType,
  type RelayErrorMessage,
  type StreamMessage,
} from '../../src/shared/ingest-protocol.ts';
import { Registry } from './metrics.ts';

export interface RelayOptions {
  /** 0 picks a free port (tests). Default 8090. */
  port?: number;
  host?: string;
  /** Sources must present this (?token=… or Authorization: Bearer …). Null or empty: anyone may publish. */
  publishToken?: string | null;
  /** A viewer with more than this many bytes waiting to be sent is disconnected. Default 16 MiB. */
  maxViewerBuffer?: number;
  /** Largest frame accepted from anyone. Default 16 MiB. */
  maxPayload?: number;
  /** How often peers are pinged; one that has not answered the last ping is dropped. Default 15 s. */
  pingMs?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

interface LiveStream {
  id: string;
  source: string;
  sampleRate: number;
  channels: string[] | null;
  dtype: DType;
  /** The stream message as JSON, for viewers that join later and for switching a socket's current stream. */
  text: string;
  /** Bytes of one sample of every channel (or of one value, if the stream does not list its channels). */
  frameBytes: number;
  publisher: Publisher;
  /** The stand state so far, merged as HotFire merges it; null until the source sends one. */
  stand: { stand?: string | null; valves: Record<string, boolean> } | null;
  /** The latest status message, as JSON. */
  status: string | null;
  startedAt: number;
  /** Samples per channel passed on in binary frames. */
  samples: number;
}

interface Publisher {
  ws: WebSocket;
  remote: string;
  current: LiveStream | null;
  streams: Set<LiveStream>;
  alive: boolean;
}

interface Viewer {
  ws: WebSocket;
  remote: string;
  /** The stream this socket's binary frames belong to, as the viewer sees it. */
  current: string | null;
  viewerId: string | null;
  alive: boolean;
}

export interface Relay {
  readonly server: Server;
  /** ws://host:port, once listening. */
  readonly url: string;
  readonly port: number;
  readonly metrics: Registry;
  /** The live streams, by id. */
  readonly streams: ReadonlyMap<string, Readonly<LiveStream>>;
  counts(): { publishers: number; viewers: number; streams: number };
  close(): Promise<void>;
}

const MIB = 1 << 20;

export async function startRelay(opts: RelayOptions = {}): Promise<Relay> {
  const maxViewerBuffer = opts.maxViewerBuffer ?? 16 * MIB;
  const token = opts.publishToken || null;
  const log = opts.log ?? (() => {});
  const publishers = new Set<Publisher>();
  const viewers = new Set<Viewer>();
  const streams = new Map<string, LiveStream>();

  // ── metrics ───────────────────────────────────────────────────────────────
  const metrics = new Registry();
  const framesIn = metrics.counter('hotfire_relay_frames_in_total', 'Frames received from sources, by kind (text or binary).');
  const bytesIn = metrics.counter('hotfire_relay_bytes_in_total', 'Bytes received from sources.');
  const samplesIn = metrics.counter('hotfire_relay_samples_in_total', 'Samples per channel received in binary frames.');
  const framesOut = metrics.counter('hotfire_relay_frames_out_total', 'Frames sent to viewers.');
  const bytesOut = metrics.counter('hotfire_relay_bytes_out_total', 'Bytes sent to viewers.');
  const rejected = metrics.counter('hotfire_relay_rejected_total', 'Source messages refused, by reason.');
  const slow = metrics.counter('hotfire_relay_slow_viewer_disconnects_total', 'Viewers disconnected for falling too far behind.');
  const refused = metrics.counter('hotfire_relay_refused_connections_total', 'Connections refused, by reason.');
  metrics.gauge('hotfire_relay_publishers', 'Sources connected.', () => publishers.size);
  metrics.gauge('hotfire_relay_viewers', 'Viewers connected.', () => viewers.size);
  metrics.gauge('hotfire_relay_live_streams', 'Streams announced and not yet ended.', () => streams.size);
  metrics.gauge('hotfire_relay_viewer_buffer_max_bytes', 'Most bytes waiting to be sent to any one viewer.', () =>
    Math.max(0, ...[...viewers].map((v) => v.ws.bufferedAmount)),
  );

  // ── sending to viewers ────────────────────────────────────────────────────
  const sendText = (v: Viewer, text: string) => {
    if (v.ws.readyState !== WebSocket.OPEN) return;
    v.ws.send(text);
    framesOut.inc();
    bytesOut.inc(Buffer.byteLength(text));
  };
  /** Make `s` the current stream of the viewer's socket, if it is not already. */
  const select = (v: Viewer, s: LiveStream) => {
    if (v.current === s.id) return;
    sendText(v, s.text);
    v.current = s.id;
  };
  const tooSlow = (v: Viewer) => {
    if (v.ws.bufferedAmount <= maxViewerBuffer) return false;
    slow.inc();
    log('warn', 'viewer too slow, disconnected', { remote: v.remote, buffered: v.ws.bufferedAmount });
    v.ws.close(1013, 'viewer too slow: reconnect');
    viewers.delete(v);
    return true;
  };
  const toViewers = (text: string, s: LiveStream | null) => {
    for (const v of viewers) {
      if (tooSlow(v)) continue;
      if (s) select(v, s);
      sendText(v, text);
    }
  };
  const binaryToViewers = (data: Buffer, s: LiveStream) => {
    for (const v of viewers) {
      if (v.ws.readyState !== WebSocket.OPEN || tooSlow(v)) continue;
      select(v, s);
      v.ws.send(data, { binary: true });
      framesOut.inc();
      bytesOut.inc(data.byteLength);
    }
  };
  /** What a viewer joining now needs to pick up every live stream at its next sample. */
  const catchUp = (v: Viewer) => {
    const live = [...streams.values()].sort((a, b) => a.startedAt - b.startedAt);
    for (const s of live) {
      // the one place a stream message says how far the stream has got: a recorder places what follows by it
      sendText(v, JSON.stringify({ ...JSON.parse(s.text), relay: { samplesBefore: s.samples } }));
      v.current = s.id;
      if (s.stand) sendText(v, JSON.stringify({ hotfire: 1, type: 'state', stream: s.id, ...s.stand }));
      if (s.status) sendText(v, s.status);
    }
  };

  // ── sources ───────────────────────────────────────────────────────────────
  const refuse = (p: Publisher, reason: string, message: string, stream?: string) => {
    rejected.inc(1, { reason });
    const m: RelayErrorMessage = { hotfire: 1, type: 'relay-error', message, ...(stream ? { stream } : {}) };
    if (p.ws.readyState === WebSocket.OPEN) p.ws.send(JSON.stringify(m));
  };
  const endStream = (s: LiveStream, reason: string, send = true) => {
    streams.delete(s.id);
    s.publisher.streams.delete(s);
    if (s.publisher.current === s) s.publisher.current = null;
    if (send) toViewers(JSON.stringify({ hotfire: 1, type: 'end', stream: s.id, reason }), null);
  };

  const onStream = (p: Publisher, m: StreamMessage) => {
    if (typeof m.id !== 'string' || m.id === '' || m.id.length > 200) return refuse(p, 'bad-stream', 'a stream needs an id: a string of 1 to 200 characters');
    const known = streams.get(m.id);
    if (known && known.publisher !== p) return refuse(p, 'stream-taken', `stream "${m.id}" belongs to another source`, m.id);
    if (known) {
      p.current = known; // a re-announcement: the viewers have it already
      return;
    }
    const rate = Number(m.sampleRate);
    if (!Number.isFinite(rate) || rate < 1 || rate > 1_000_000) return refuse(p, 'bad-stream', `sampleRate must be between 1 and 1,000,000 Hz, got ${m.sampleRate}`, m.id);
    const dtype = (m.dtype ?? 'float32') as DType;
    if (!DTYPES.includes(dtype)) return refuse(p, 'bad-stream', `dtype must be one of ${DTYPES.join(', ')}, got "${m.dtype}"`, m.id);
    if (m.channels !== undefined && (!Array.isArray(m.channels) || !m.channels.every((c) => typeof c === 'string'))) {
      return refuse(p, 'bad-stream', 'channels must be an array of channel tags', m.id);
    }
    const channels = m.channels?.length ? m.channels : null;
    const s: LiveStream = {
      id: m.id,
      source: String(m.source ?? 'Unnamed source'),
      sampleRate: rate,
      channels,
      dtype,
      text: JSON.stringify(m),
      frameBytes: DTYPE_BYTES[dtype] * (channels?.length ?? 1),
      publisher: p,
      stand: null,
      status: null,
      startedAt: Date.now(),
      samples: 0,
    };
    streams.set(s.id, s);
    p.streams.add(s);
    p.current = s;
    log('info', 'stream started', { stream: s.id, source: s.source, sampleRate: rate, channels: channels?.length ?? null, remote: p.remote });
    for (const v of viewers) {
      if (tooSlow(v)) continue;
      sendText(v, s.text);
      v.current = s.id;
    }
  };

  const onText = (p: Publisher, text: string) => {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(text);
    } catch {
      return refuse(p, 'not-json', 'text frames must be JSON protocol messages (docs/API.md)');
    }
    if (typeof m !== 'object' || m === null || Array.isArray(m) || m.hotfire !== 1 || typeof m.type !== 'string') {
      return refuse(p, 'not-protocol', 'not a HotFire protocol message: expected an object with "hotfire": 1 and a "type"');
    }
    if (m.type === 'viewer') return; // a source has no business sending these; nothing to pass on
    if (m.type === 'stream') return onStream(p, m as unknown as StreamMessage);
    if (!['samples', 'status', 'state', 'end'].includes(m.type)) return refuse(p, 'bad-type', `unknown message type "${m.type}"`);
    // Messages may leave out `stream`, meaning the connection's current one: name it, since a viewer's socket
    // may have another stream current.
    const id = typeof m.stream === 'string' ? m.stream : p.current?.id;
    if (!id) return refuse(p, 'no-stream', `a "${m.type}" message before any "stream" message`);
    const s = streams.get(id);
    if (!s) return refuse(p, 'unknown-stream', `"${m.type}" for stream "${id}", which is not live; send its "stream" message first`, id);
    if (s.publisher !== p) return refuse(p, 'stream-taken', `stream "${id}" belongs to another source`, id);
    const out = m.stream === id ? text : JSON.stringify({ ...m, stream: id });
    switch (m.type) {
      case 'samples': {
        if ('data' in m) return refuse(p, 'binary-in-json', 'send binary samples as binary frames, not in JSON', id);
        const n = Array.isArray(m.rows)
          ? m.rows.length
          : Array.isArray(m.records)
            ? m.records.length
            : m.columns && typeof m.columns === 'object'
              ? Math.max(0, ...Object.values(m.columns as Record<string, { length?: number }>).map((c) => c?.length ?? 0))
              : 0;
        s.samples += n;
        samplesIn.inc(n);
        break;
      }
      case 'status':
        s.status = out;
        break;
      case 'state': {
        const next = { ...(s.stand ?? { valves: {} }) };
        if ('stand' in m) next.stand = m.stand as string | null;
        if (m.valves && typeof m.valves === 'object' && !Array.isArray(m.valves)) next.valves = { ...next.valves, ...(m.valves as Record<string, boolean>) };
        s.stand = next;
        break;
      }
      case 'end':
        log('info', 'stream ended', { stream: id, reason: m.reason ?? null, samples: s.samples });
        toViewers(out, null);
        endStream(s, '', false);
        return;
    }
    toViewers(out, s);
  };

  const onBinary = (p: Publisher, data: Buffer) => {
    const s = p.current;
    if (!s) return refuse(p, 'no-stream', 'a binary frame before any "stream" message');
    if (data.byteLength % s.frameBytes !== 0) {
      return refuse(
        p,
        'bad-frame',
        `a binary frame of ${data.byteLength} bytes is not a whole number of samples (${s.frameBytes} bytes each: ${s.channels?.length ?? 1} × ${s.dtype})`,
        s.id,
      );
    }
    const n = data.byteLength / s.frameBytes;
    s.samples += n;
    samplesIn.inc(n);
    binaryToViewers(data, s);
  };

  // ── connections ───────────────────────────────────────────────────────────
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxPayload ?? 16 * MIB, perMessageDeflate: false });

  const addPublisher = (ws: WebSocket, remote: string) => {
    const p: Publisher = { ws, remote, current: null, streams: new Set(), alive: true };
    publishers.add(p);
    log('info', 'source connected', { remote });
    ws.on('pong', () => (p.alive = true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = toBuffer(data);
      framesIn.inc(1, { kind: isBinary ? 'binary' : 'text' });
      bytesIn.inc(buf.byteLength);
      if (isBinary) onBinary(p, buf);
      else onText(p, buf.toString('utf8'));
    });
    ws.on('close', () => {
      publishers.delete(p);
      for (const s of [...p.streams]) endStream(s, 'source disconnected');
      log('info', 'source disconnected', { remote });
    });
    ws.on('error', (e) => log('warn', 'source socket error', { remote, error: e.message }));
  };

  const addViewer = (ws: WebSocket, remote: string) => {
    const v: Viewer = { ws, remote, current: null, viewerId: null, alive: true };
    viewers.add(v);
    catchUp(v);
    ws.on('pong', () => (v.alive = true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return; // viewers only watch
      let m: { hotfire?: unknown; type?: unknown; viewerId?: unknown };
      try {
        m = JSON.parse(toBuffer(data).toString('utf8'));
      } catch {
        return;
      }
      if (m?.hotfire !== 1 || m.type !== 'viewer' || typeof m.viewerId !== 'string') return;
      v.viewerId = m.viewerId;
      const text = JSON.stringify(m);
      for (const p of publishers) if (p.ws.readyState === WebSocket.OPEN) p.ws.send(text);
    });
    ws.on('close', () => viewers.delete(v));
    ws.on('error', () => viewers.delete(v));
  };

  const authorised = (req: IncomingMessage, url: URL) => {
    if (!token) return true;
    const given = url.searchParams.get('token') ?? /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const reject = (socket: Duplex, status: string, reason: string) => {
    refused.inc(1, { reason });
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  // ── HTTP ──────────────────────────────────────────────────────────────────
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://relay').pathname;
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'GET only' });
    if (path === '/healthz') return json(res, 200, { status: 'ok', ...counts() });
    if (path === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
      return res.end(metrics.render());
    }
    if (path === '/v1/streams') {
      return json(
        res,
        200,
        [...streams.values()].map((s) => ({
          id: s.id,
          source: s.source,
          sampleRate: s.sampleRate,
          channels: s.channels,
          dtype: s.dtype,
          startedAt: new Date(s.startedAt).toISOString(),
          samples: s.samples,
        })),
      );
    }
    json(res, 404, { error: `no such path: ${path}`, paths: ['/healthz', '/metrics', '/v1/streams', `${RELAY_PUBLISH_PATH} (WebSocket)`, `${RELAY_LIVE_PATH} (WebSocket)`] });
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://relay');
    const remote = `${req.socket.remoteAddress ?? '?'}:${req.socket.remotePort ?? '?'}`;
    if (url.pathname === RELAY_PUBLISH_PATH) {
      if (!authorised(req, url)) {
        log('warn', 'source refused: bad or missing token', { remote });
        return reject(socket, '401 Unauthorized', 'token');
      }
      return wss.handleUpgrade(req, socket, head, (ws) => addPublisher(ws, remote));
    }
    if (url.pathname === RELAY_LIVE_PATH) return wss.handleUpgrade(req, socket, head, (ws) => addViewer(ws, remote));
    reject(socket, '404 Not Found', 'path');
  });

  // dead peers: ping, and drop any that did not answer the last one
  const pinger = setInterval(() => {
    for (const peer of [...publishers, ...viewers]) {
      if (!peer.alive) {
        peer.ws.terminate();
        continue;
      }
      peer.alive = false;
      peer.ws.ping();
    }
  }, opts.pingMs ?? 15_000);
  pinger.unref();

  const counts = () => ({ publishers: publishers.size, viewers: viewers.size, streams: streams.size });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8090, opts.host ?? '0.0.0.0', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const host = opts.host && opts.host !== '0.0.0.0' ? opts.host : 'localhost';
  log('info', 'relay listening', { port, publish: RELAY_PUBLISH_PATH, live: RELAY_LIVE_PATH, token: token ? 'required' : 'none' });

  return {
    server,
    url: `ws://${host}:${port}`,
    port,
    metrics,
    streams,
    counts,
    async close() {
      clearInterval(pinger);
      for (const peer of [...publishers, ...viewers]) peer.ws.close(1001, 'relay shutting down');
      await new Promise<void>((resolve) => {
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

const toBuffer = (d: RawData): Buffer => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d));
