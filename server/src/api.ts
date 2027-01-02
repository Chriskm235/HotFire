/**
 * The REST API for recorded runs (docs/SERVER.md, and /v1/openapi.json for the machine-readable version):
 *
 *   GET /v1/runs                         runs, newest first, a page at a time
 *   GET /v1/runs/{id}                    one run: channels, spec, firings, gaps
 *   GET /v1/runs/{id}/events             its stand changes and status lines
 *   GET /v1/runs/{id}/samples            samples of some channels over a time range; long ranges as min/max pairs
 *   WS  /v1/runs/{id}/replay             the run again, as the ingest protocol, for HotFire's WebSocket client
 *
 * Every block read is checked against the SHA-256 the recorder stored; one that fails is never served, and the
 * request fails naming it. Times are seconds from the stream's first sample; sample numbers count from there too.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import type { DType, StreamMessage } from '../../src/shared/ingest-protocol.ts';
import type { Db } from './store/db.ts';
import type { BlobStore } from './store/blobs.ts';
import { channelOf, minMax, sha256, sliceBlock } from './store/samples.ts';
import { Registry } from './metrics.ts';
import { OPENAPI } from './openapi.ts';

export interface ApiOptions {
  port?: number;
  host?: string;
  db: Db;
  blobs: BlobStore;
  /** The relay's ws:// URL, reported at /v1/info so a viewer can find the live feed. */
  relayUrl?: string | null;
  /** How far ahead of real time a replay may send. Default 5 s. */
  replayLeadS?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export interface Api {
  readonly server: Server;
  readonly url: string;
  readonly port: number;
  readonly metrics: Registry;
  close(): Promise<void>;
}

export const MAX_POINTS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RunRow {
  id: string;
  stream_id: string;
  source: string;
  sample_rate: number;
  channels: string[];
  dtype: DType;
  units: string;
  spec_id: string | null;
  spec_name: string | null;
  spec_hash: string | null;
  firing_channel: string | null;
  started_at: Date | string;
  ended_at: Date | string | null;
  end_reason: string | null;
  state: string;
  first_sample: number;
  end_sample: number;
  recorded: number;
  gap_count?: number;
  firing_count?: number;
}
interface BlockRow {
  first_sample: number;
  count: number;
  sha256: string;
  key: string;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export async function startApi(opts: ApiOptions): Promise<Api> {
  const { db, blobs } = opts;
  const log = opts.log ?? (() => {});
  const lead = opts.replayLeadS ?? 5;

  const metrics = new Registry();
  const mRequests = metrics.counter('hotfire_api_requests_total', 'HTTP requests, by route and status.');
  const mChecksum = metrics.counter('hotfire_api_checksum_failures_total', 'Stored blocks that failed their SHA-256 check.');
  const mBlocks = metrics.counter('hotfire_api_blocks_read_total', 'Blocks read from the block store.');
  let replays = 0;
  metrics.gauge('hotfire_api_replays', 'Replays being sent now.', () => replays);

  // ── reading ───────────────────────────────────────────────────────────────
  const cache = new Map<string, Uint8Array>();
  /** A block, checked against its SHA-256 (kept verified in a small cache). */
  const block = async (b: BlockRow): Promise<Uint8Array> => {
    const hit = cache.get(b.key);
    if (hit) return hit;
    const bytes = await blobs.get(b.key);
    mBlocks.inc();
    if (sha256(bytes) !== b.sha256) {
      mChecksum.inc();
      log('error', 'api: a stored block failed its checksum', { key: b.key });
      throw new HttpError(500, `the stored block at sample ${b.first_sample} failed its SHA-256 check; it is not served`);
    }
    cache.set(b.key, bytes);
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
    return bytes;
  };

  const runRow = async (id: string): Promise<RunRow> => {
    if (!UUID.test(id)) throw new HttpError(400, `"${id}" is not a run id (a UUID)`);
    const [r] = await db.query<RunRow>(
      `select r.*, (select count(*)::int from gaps g where g.run_id = r.id) as gap_count,
              (select count(*)::int from firings f where f.run_id = r.id) as firing_count
         from runs r where r.id = $1`,
      [id],
    );
    if (!r) throw new HttpError(404, `no run ${id}`);
    return r;
  };

  const summary = (r: RunRow) => ({
    id: r.id,
    stream: r.stream_id,
    source: r.source,
    spec: r.spec_id ? { id: r.spec_id, name: r.spec_name, hash: r.spec_hash } : null,
    sampleRate: r.sample_rate,
    channels: r.channels,
    dtype: r.dtype,
    units: r.units,
    firingChannel: r.firing_channel,
    startedAt: iso(r.started_at),
    endedAt: iso(r.ended_at),
    state: r.state,
    endReason: r.end_reason,
    firstSample: r.first_sample,
    endSample: r.end_sample,
    durationS: r.end_sample / r.sample_rate,
    recorded: r.recorded,
    gaps: r.gap_count ?? 0,
    firings: r.firing_count ?? 0,
    complete: r.state === 'ended' && (r.gap_count ?? 0) === 0,
  });

  // ── routes ────────────────────────────────────────────────────────────────
  const listRuns = async (q: URLSearchParams) => {
    const limit = intParam(q, 'limit', 50, 1, 200);
    const where: string[] = [];
    const params: unknown[] = [];
    const before = q.get('before');
    if (before) {
      let c: { t: string; id: string };
      try {
        c = JSON.parse(Buffer.from(before, 'base64url').toString('utf8'));
        if (typeof c.t !== 'string' || !UUID.test(c.id)) throw new Error();
      } catch {
        throw new HttpError(400, '"before" is not a cursor this API gave (use "next" from the previous page)');
      }
      params.push(c.t, c.id);
      where.push(`(r.started_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    if (q.get('source')) {
      params.push(`%${q.get('source')}%`);
      where.push(`r.source ilike $${params.length}`);
    }
    if (q.get('spec')) {
      params.push(q.get('spec'));
      where.push(`r.spec_id = $${params.length}`);
    }
    params.push(limit + 1);
    const rows = await db.query<RunRow>(
      `select r.*, (select count(*)::int from gaps g where g.run_id = r.id) as gap_count,
              (select count(*)::int from firings f where f.run_id = r.id) as firing_count
         from runs r ${where.length ? `where ${where.join(' and ')}` : ''}
        order by r.started_at desc, r.id desc limit $${params.length}`,
      params,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next = rows.length > limit && last ? Buffer.from(JSON.stringify({ t: iso(last.started_at), id: last.id })).toString('base64url') : null;
    return { runs: page.map(summary), next };
  };

  const getRun = async (id: string) => {
    const r = await runRow(id);
    const s = (n: number) => n / r.sample_rate;
    const gaps = await db.query<{ from_sample: number; to_sample: number; reason: string }>('select from_sample, to_sample, reason from gaps where run_id = $1 order by from_sample', [id]);
    const firings = await db.query<{ from_sample: number; to_sample: number; how: string }>('select from_sample, to_sample, how from firings where run_id = $1 order by from_sample, how', [id]);
    const [ev] = await db.query<{ n: number }>('select count(*)::int as n from events where run_id = $1', [id]);
    const [bl] = await db.query<{ n: number; bytes: number }>('select count(*)::int as n, coalesce(sum(bytes), 0)::float8 as bytes from blocks where run_id = $1', [id]);
    return {
      ...summary(r),
      gaps: gaps.map((g) => ({ fromSample: g.from_sample, toSample: g.to_sample, fromS: s(g.from_sample), toS: s(g.to_sample), reason: g.reason })),
      firings: firings.map((f) => ({ fromSample: f.from_sample, toSample: f.to_sample, fromS: s(f.from_sample), toS: s(f.to_sample), how: f.how })),
      events: ev.n,
      blocks: bl.n,
      bytes: bl.bytes,
    };
  };

  const getEvents = async (id: string, q: URLSearchParams) => {
    const r = await runRow(id);
    const kind = q.get('kind');
    if (kind && kind !== 'state' && kind !== 'status') throw new HttpError(400, `kind must be "state" or "status", got "${kind}"`);
    const rows = await db.query<{ sample: number; kind: string; data: Record<string, unknown> }>(
      `select sample, kind, data from events where run_id = $1 ${kind ? 'and kind = $2' : ''} order by seq`,
      kind ? [id, kind] : [id],
    );
    return { events: rows.map((e) => ({ sample: e.sample, t: e.sample / r.sample_rate, kind: e.kind, ...e.data })) };
  };

  const getSamples = async (id: string, q: URLSearchParams) => {
    const r = await runRow(id);
    const want = (q.get('channels') ?? '').split(',').map((c) => c.trim()).filter(Boolean);
    if (!want.length) throw new HttpError(400, `name the channels: ?channels=${r.channels.slice(0, 2).join(',')}…`);
    const unknown = want.filter((c) => !r.channels.includes(c));
    if (unknown.length) throw new HttpError(400, `no channel ${unknown.map((c) => `"${c}"`).join(', ')} in this run; it has ${r.channels.join(', ')}`);
    const fromS = numParam(q, 'from', r.first_sample / r.sample_rate);
    const toS = numParam(q, 'to', r.end_sample / r.sample_rate);
    const points = intParam(q, 'points', 1000, 2, MAX_POINTS);
    const from = Math.max(r.first_sample, Math.round(fromS * r.sample_rate));
    const to = Math.min(r.end_sample, Math.round(toS * r.sample_rate));
    if (!(to > from)) throw new HttpError(400, `the range is empty: the run has samples ${r.first_sample / r.sample_rate} s to ${r.end_sample / r.sample_rate} s`);
    const blocks = await db.query<BlockRow>(
      'select first_sample, count, sha256, key from blocks where run_id = $1 and first_sample < $3 and first_sample + count > $2 order by first_sample',
      [id, from, to],
    );
    const parts = new Map<string, Array<{ first: number; values: Float64Array }>>(want.map((c) => [c, []]));
    for (const b of blocks) {
      const bytes = await block(b);
      for (const c of want) parts.get(c)!.push({ first: b.first_sample, values: channelOf(bytes, b.count, r.channels.indexOf(c), r.dtype) });
    }
    const n = to - from;
    const out: Record<string, unknown> = {};
    if (n <= points) {
      for (const c of want) {
        const v: Array<number | null> = new Array(n).fill(null);
        for (const p of parts.get(c)!) for (let i = 0; i < p.values.length; i++) if (p.first + i >= from && p.first + i < to) v[p.first + i - from] = p.values[i];
        out[c] = { values: v };
      }
      return { run: id, mode: 'raw', from: from / r.sample_rate, to: to / r.sample_rate, fromSample: from, toSample: to, step: 1 / r.sample_rate, channels: out };
    }
    for (const c of want) out[c] = minMax(parts.get(c)!, from, to, points);
    return { run: id, mode: 'minmax', from: from / r.sample_rate, to: to / r.sample_rate, fromSample: from, toSample: to, buckets: points, step: n / points / r.sample_rate, channels: out };
  };

  // ── replay ────────────────────────────────────────────────────────────────
  const replay = async (ws: WebSocket, id: string, q: URLSearchParams) => {
    replays++;
    let open = true;
    ws.on('close', () => (open = false));
    const send = (m: unknown) => open && ws.send(JSON.stringify(m));
    let sid: string | null = null;
    try {
      const r = await runRow(id);
      const start = Math.max(r.first_sample, Math.round(numParam(q, 'from', 0) * r.sample_rate));
      sid = `replay-${id.slice(0, 8)}-${randomUUID().slice(0, 4)}`;
      const stream: StreamMessage = {
        hotfire: 1,
        type: 'stream',
        id: sid,
        source: `${r.source} · recorded ${iso(r.started_at)!.slice(0, 16).replace('T', ' ')} UTC`,
        sampleRate: r.sample_rate,
        units: r.units === 'counts' ? 'counts' : 'eu',
        channels: r.channels,
        dtype: r.dtype,
        layout: 'planar',
        pacing: 'replay',
        ...(r.spec_id ? { spec: { id: r.spec_id, ...(r.spec_name ? { name: r.spec_name } : {}), ...(r.spec_hash ? { hash: r.spec_hash } : {}) } } : {}),
        ...(r.firing_channel ? { firing: r.firing_channel } : {}),
      };
      send(stream);
      const events = await db.query<{ sample: number; kind: string; data: Record<string, unknown> }>('select sample, kind, data from events where run_id = $1 order by seq', [id]);
      const asMessage = (e: (typeof events)[number]) => ({ hotfire: 1, type: e.kind, stream: sid, ...e.data });
      // the state and status as they were at the start
      let k = 0;
      let state: (typeof events)[number] | null = null;
      let status: (typeof events)[number] | null = null;
      while (k < events.length && events[k].sample <= start) {
        if (events[k].kind === 'state') state = events[k];
        else status = events[k];
        k++;
      }
      if (state) send(asMessage(state));
      if (status) send(asMessage(status));
      const blocks = await db.query<BlockRow>('select first_sample, count, sha256, key from blocks where run_id = $1 and first_sample + count > $2 order by first_sample', [id, start]);
      const t0 = performance.now();
      let sent = 0;
      let pos = start;
      for (const b of blocks) {
        if (!open) return;
        // never more than `lead` seconds ahead of real time, nor a backlog of 8 MiB on the socket
        while (open && (sent > ((performance.now() - t0) / 1000 + lead) * r.sample_rate || ws.bufferedAmount > 8 << 20)) await new Promise((res) => setTimeout(res, 20));
        if (b.first_sample > pos) send({ hotfire: 1, type: 'status', stream: sid, text: 'NOT RECORDED', detail: `${((b.first_sample - pos) / r.sample_rate).toFixed(2)} s missing here` });
        let bytes = await block(b);
        let first = b.first_sample;
        let count = b.count;
        if (first < start) {
          bytes = sliceBlock(bytes, r.channels.length, count, start - first, count, r.dtype);
          count -= start - first;
          first = start;
        }
        // split at the events inside the block, so each lands on its sample
        let a = 0;
        while (k < events.length && events[k].sample < first + count) {
          const at = Math.max(a, events[k].sample - first);
          if (at > a) ws.send(sliceBlock(bytes, r.channels.length, count, a, at, r.dtype));
          send(asMessage(events[k]));
          a = at;
          k++;
        }
        if (a < count && open) ws.send(a === 0 ? bytes : sliceBlock(bytes, r.channels.length, count, a, count, r.dtype));
        sent += count;
        pos = first + count;
      }
      for (; k < events.length; k++) send(asMessage(events[k]));
      send({ hotfire: 1, type: 'end', stream: sid, reason: r.state === 'ended' ? 'end of the recording' : 'end of what is recorded so far' });
      if (open) ws.close(1000, 'end of the recording');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log('warn', 'api: replay failed', { run: id, error: message });
      // on the replay's own stream, so the viewer shows it; before there is one, the close reason says it
      if (sid) send({ hotfire: 1, type: 'status', stream: sid, text: 'REPLAY FAILED', detail: message });
      if (open) ws.close(e instanceof HttpError && e.status < 500 ? 1008 : 1011, message.slice(0, 120));
    } finally {
      replays--;
    }
  };

  // ── HTTP ──────────────────────────────────────────────────────────────────
  const reply = (res: ServerResponse, status: number, body: unknown, route: string) => {
    mRequests.inc(1, { route, status: String(status) });
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const routes: Array<[string, RegExp, (m: RegExpExecArray, q: URLSearchParams) => Promise<unknown> | unknown]> = [
    ['/v1/runs', /^\/v1\/runs\/?$/, (_m, q) => listRuns(q)],
    ['/v1/runs/{id}', /^\/v1\/runs\/([^/]+)\/?$/, (m) => getRun(m[1])],
    ['/v1/runs/{id}/events', /^\/v1\/runs\/([^/]+)\/events$/, (m, q) => getEvents(m[1], q)],
    ['/v1/runs/{id}/samples', /^\/v1\/runs\/([^/]+)\/samples$/, (m, q) => getSamples(m[1], q)],
    ['/v1/info', /^\/v1\/info$/, () => ({ api: 'HotFire telemetry backend', relay: opts.relayUrl ?? null, live: opts.relayUrl ? `${opts.relayUrl}/v1/live` : null, storage: { db: db.kind, blocks: blobs.kind } })],
    ['/v1/openapi.json', /^\/v1\/openapi\.json$/, () => OPENAPI],
    ['/healthz', /^\/healthz$/, async () => (await db.query('select 1'), { status: 'ok', db: db.kind, blocks: blobs.kind })],
  ];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://api');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' });
      return res.end();
    }
    if (url.pathname === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
      return res.end(metrics.render());
    }
    for (const [route, re, fn] of routes) {
      const m = re.exec(url.pathname);
      if (!m) continue;
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, { error: 'GET only' }, route);
      try {
        return reply(res, 200, await fn(m, url.searchParams), route);
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500 && !(e instanceof HttpError)) log('error', 'api: request failed', { path: url.pathname, error: String(e) });
        return reply(res, status, { error: e instanceof Error ? e.message : String(e) }, route);
      }
    }
    reply(res, 404, { error: `no such path: ${url.pathname}`, see: '/v1/openapi.json' }, 'unknown');
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://api');
    const m = /^\/v1\/runs\/([^/]+)\/replay$/.exec(url.pathname);
    if (!m) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => void replay(ws, m[1], url.searchParams));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8091, opts.host ?? '0.0.0.0', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const host = opts.host && opts.host !== '0.0.0.0' ? opts.host : 'localhost';
  log('info', 'api listening', { port, db: db.kind, blocks: blobs.kind });
  return {
    server,
    url: `http://${host}:${port}`,
    port,
    metrics,
    async close() {
      for (const c of wss.clients) c.close(1001, 'api shutting down');
      await new Promise<void>((resolve) => {
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function numParam(q: URLSearchParams, name: string, def: number): number {
  const v = q.get(name);
  if (v === null || v === '') return def;
  const x = Number(v);
  if (!Number.isFinite(x)) throw new HttpError(400, `${name} must be a number of seconds, got "${v}"`);
  return x;
}

function intParam(q: URLSearchParams, name: string, def: number, lo: number, hi: number): number {
  const v = q.get(name);
  if (v === null || v === '') return def;
  const x = Number(v);
  if (!Number.isInteger(x) || x < lo || x > hi) throw new HttpError(400, `${name} must be a whole number from ${lo} to ${hi}, got "${v}"`);
  return x;
}
