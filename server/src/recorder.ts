/**
 * The recorder: keeps every stream the relay carries as a run, so it can be listed, read and replayed later.
 *
 * It connects to the relay's /v1/live like any viewer (it sends no heartbeat, so sources do not count it as one)
 * and reads the same protocol. Samples are kept in one-second blocks, channel-major in the stream's own dtype, in
 * the block store, each with its SHA-256 in the database; the run, its stand changes, its status lines, its
 * firings and any gaps go in the database (store/db.ts has the schema).
 *
 * Sample numbers are the stream's own, from its first sample, whether the recorder saw it or not. A stream the
 * recorder joins late starts with a gap; so does one it loses (the relay restarts, or the recorder does) and
 * picks up again: the relay's catch-up says exactly how many samples went by (`relay.samplesBefore`), so the gap
 * is measured, never guessed, and a run is marked complete only if it has none. A stream that ends while the
 * recorder is away is ended, with that reason, once the recorder is back and the relay no longer has it.
 *
 * Messages are handled strictly in order, one after another; writing blocks runs behind, in order per run.
 */
import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import {
  DTYPES,
  DTYPE_BYTES,
  RELAY_LIVE_PATH,
  type DType,
  type Layout,
  type StreamMessage,
} from '../../src/shared/ingest-protocol.ts';
import type { Db } from './store/db.ts';
import type { BlobStore } from './store/blobs.ts';
import { readValue, sha256, writeValue } from './store/samples.ts';
import { Registry } from './metrics.ts';

export interface RecorderOptions {
  /** The relay, ws://host:port. */
  relayUrl: string;
  db: Db;
  blobs: BlobStore;
  /** Seconds per stored block. Default 1. */
  blockSeconds?: number;
  /** After (re)connecting, how long to wait for the relay's catch-up before ending runs it no longer has. Default 3 s. */
  graceMs?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export interface Recorder {
  readonly metrics: Registry;
  readonly connected: boolean;
  /** Everything received so far is written (tests). */
  idle(): Promise<void>;
  /** Drop the connection now; it reconnects as if the network had blinked (tests). */
  drop(): void;
  close(): Promise<void>;
}

interface Live {
  runId: string;
  streamId: string;
  channels: string[];
  C: number;
  dtype: DType;
  B: number;
  layout: Layout;
  rate: number;
  firingIdx: number;
  /** The next sample's number. */
  pos: number;
  blockStart: number;
  blockFill: number;
  blockN: number;
  block: Uint8Array;
  recorded: number;
  commandFrom: number | null;
  stateFrom: number | null;
  stand: { stand?: string | null; valves: Record<string, boolean> } | null;
  lastStatus: string | null;
  seq: number;
  /** Writes for this run, in order. */
  q: Promise<void>;
  /** Heard on the current connection (a run not heard after the grace period has ended without us). */
  heard: boolean;
}

const blockKey = (runId: string, first: number) => `runs/${runId}/${String(first).padStart(12, '0')}.bin`;

export async function startRecorder(opts: RecorderOptions): Promise<Recorder> {
  const { db, blobs } = opts;
  const log = opts.log ?? (() => {});
  const blockSeconds = opts.blockSeconds ?? 1;
  const graceMs = opts.graceMs ?? 3000;
  const live = new Map<string, Live>();

  const metrics = new Registry();
  const mBlocks = metrics.counter('hotfire_recorder_blocks_written_total', 'Sample blocks written to the block store.');
  const mBytes = metrics.counter('hotfire_recorder_bytes_written_total', 'Bytes of samples written.');
  const mSamples = metrics.counter('hotfire_recorder_samples_total', 'Samples per channel recorded.');
  const mGaps = metrics.counter('hotfire_recorder_gap_samples_total', 'Samples per channel the recorder missed, by reason.');
  const mErrors = metrics.counter('hotfire_recorder_write_errors_total', 'Block or database writes that failed.');
  const mRuns = metrics.counter('hotfire_recorder_runs_total', 'Runs started or picked up again, by how.');
  metrics.gauge('hotfire_recorder_live_runs', 'Runs being recorded now.', () => live.size);
  let connected = false;
  metrics.gauge('hotfire_recorder_connected', '1 while connected to the relay.', () => (connected ? 1 : 0));

  const write = (r: Live, what: string, fn: () => Promise<unknown>) => {
    r.q = r.q.then(fn).then(
      () => {},
      (e) => {
        mErrors.inc();
        log('error', `recorder: ${what} failed`, { run: r.runId, error: e instanceof Error ? e.message : String(e) });
      },
    );
  };

  // ── blocks ────────────────────────────────────────────────────────────────
  const flush = (r: Live) => {
    const n = r.blockFill;
    if (n === 0) return;
    const bytes = new Uint8Array(r.C * n * r.B);
    for (let c = 0; c < r.C; c++) bytes.set(r.block.subarray(c * r.blockN * r.B, (c * r.blockN + n) * r.B), c * n * r.B);
    const first = r.blockStart;
    const key = blockKey(r.runId, first);
    const hash = sha256(bytes);
    r.recorded += n;
    const recorded = r.recorded;
    r.blockStart += n;
    r.blockFill = 0;
    write(r, 'writing a block', async () => {
      await blobs.put(key, bytes);
      await db.query('insert into blocks (run_id, first_sample, count, bytes, sha256, key) values ($1, $2, $3, $4, $5, $6)', [r.runId, first, n, bytes.byteLength, hash, key]);
      await db.query('update runs set end_sample = greatest(end_sample, $2), recorded = $3 where id = $1', [r.runId, first + n, recorded]);
      mBlocks.inc();
      mBytes.inc(bytes.byteLength);
    });
  };

  /** Take n samples in from `src` (the stream's layout and dtype), channel by channel into the block. */
  const take = (r: Live, src: Uint8Array, n: number) => {
    const sv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    let i = 0;
    while (i < n) {
      const k = Math.min(n - i, r.blockN - r.blockFill);
      for (let c = 0; c < r.C; c++) {
        const dst = (c * r.blockN + r.blockFill) * r.B;
        if (r.layout === 'planar') r.block.set(src.subarray((c * n + i) * r.B, (c * n + i + k) * r.B), dst);
        else for (let j = 0; j < k; j++) r.block.set(src.subarray(((i + j) * r.C + c) * r.B, ((i + j) * r.C + c + 1) * r.B), dst + j * r.B);
      }
      if (r.firingIdx >= 0) {
        for (let j = 0; j < k; j++) {
          const off = r.layout === 'planar' ? (r.firingIdx * n + i + j) * r.B : ((i + j) * r.C + r.firingIdx) * r.B;
          const on = readValue(sv, off, r.dtype) > 0.5;
          const s = r.pos + j;
          if (on && r.commandFrom === null) r.commandFrom = s;
          else if (!on && r.commandFrom !== null) {
            firing(r, 'command', r.commandFrom, s);
            r.commandFrom = null;
          }
        }
      }
      r.blockFill += k;
      r.pos += k;
      i += k;
      if (r.blockFill === r.blockN) flush(r);
    }
    mSamples.inc(n);
  };

  const firing = (r: Live, how: 'command' | 'state', from: number, to: number) =>
    write(r, 'recording a firing', () => db.query('insert into firings (run_id, from_sample, to_sample, how) values ($1, $2, $3, $4) on conflict do nothing', [r.runId, from, to, how]));

  const gap = (r: Live, to: number, reason: string) => {
    if (to <= r.pos) return;
    flush(r);
    const from = r.pos;
    r.pos = to;
    r.blockStart = to;
    mGaps.inc(to - from, { reason });
    log('warn', 'recorder: gap', { run: r.runId, stream: r.streamId, from, to, reason });
    write(r, 'recording a gap', async () => {
      await db.query('insert into gaps (run_id, from_sample, to_sample, reason) values ($1, $2, $3, $4) on conflict do nothing', [r.runId, from, to, reason]);
      await db.query('update runs set end_sample = greatest(end_sample, $2) where id = $1', [r.runId, to]);
    });
  };

  const event = (r: Live, kind: 'state' | 'status', data: unknown) => {
    const seq = r.seq++;
    const sample = r.pos;
    write(r, 'recording an event', () => db.query('insert into events (run_id, seq, sample, kind, data) values ($1, $2, $3, $4, $5)', [r.runId, seq, sample, kind, JSON.stringify(data)]));
  };

  /** The run is over, or the recorder is letting go of it for now ('interrupted'). */
  const release = (r: Live, state: 'ended' | 'interrupted', reason: string | null) => {
    flush(r);
    if (state === 'ended') {
      if (r.commandFrom !== null) firing(r, 'command', r.commandFrom, r.pos);
      if (r.stateFrom !== null) firing(r, 'state', r.stateFrom, r.pos);
      live.delete(r.streamId);
    }
    const end = r.pos;
    write(r, `marking the run ${state}`, () =>
      db.query(`update runs set state = $2, end_sample = greatest(end_sample, $3), ended_at = ${state === 'ended' ? 'now()' : 'null'}, end_reason = $4 where id = $1`, [r.runId, state, end, reason]),
    );
    if (state === 'ended') log('info', 'recorder: run ended', { run: r.runId, stream: r.streamId, samples: end, reason });
  };

  // ── streams ───────────────────────────────────────────────────────────────
  const makeLive = (m: StreamMessage, runId: string, pos: number): Live | string => {
    const channels = Array.isArray(m.channels) ? m.channels.map(String) : [];
    if (!channels.length) return 'a stream with no channel list cannot be recorded';
    const dtype = (m.dtype ?? 'float32') as DType;
    if (!DTYPES.includes(dtype)) return `dtype ${m.dtype}`;
    const B = DTYPE_BYTES[dtype];
    const blockN = Math.max(1, Math.round(Number(m.sampleRate) * blockSeconds));
    const block = new Uint8Array(channels.length * blockN * B);
    return {
      runId,
      streamId: m.id,
      channels,
      C: channels.length,
      dtype,
      B,
      layout: m.layout ?? 'interleaved',
      rate: Number(m.sampleRate),
      firingIdx: m.firing ? channels.indexOf(m.firing) : -1,
      pos,
      blockStart: pos,
      blockFill: 0,
      blockN,
      block,
      recorded: 0,
      commandFrom: null,
      stateFrom: null,
      stand: null,
      lastStatus: null,
      seq: 0,
      q: Promise.resolve(),
      heard: true,
    };
  };

  const onStream = async (m: StreamMessage) => {
    const before = Math.max(0, Math.floor(Number(m.relay?.samplesBefore ?? 0)));
    const known = live.get(m.id);
    if (known) {
      if (!known.heard) {
        known.heard = true;
        gap(known, before, 'the recorder was disconnected');
        write(known, 'resuming the run', () => db.query(`update runs set state = 'recording' where id = $1`, [known.runId]));
        mRuns.inc(1, { how: 'resumed' });
        log('info', 'recorder: picked the run up again', { run: known.runId, stream: m.id, at: before });
      }
      return known;
    }
    // a run this recorder (or one before it) let go of: pick it up where it stopped, if it is the same stream
    const [prev] = await db.query<{ id: string; end_sample: number; recorded: number; channels: string[]; dtype: string; sample_rate: number; seq: number | null; state_data: Live['stand'] | null; status_data: { text: string } | null }>(
      `select r.id, r.end_sample, r.recorded, r.channels, r.dtype, r.sample_rate,
              (select max(seq) from events e where e.run_id = r.id) as seq,
              (select data from events e where e.run_id = r.id and e.kind = 'state' order by seq desc limit 1) as state_data,
              (select data from events e where e.run_id = r.id and e.kind = 'status' order by seq desc limit 1) as status_data
         from runs r where r.stream_id = $1 and r.state <> 'ended' order by r.started_at desc limit 1`,
      [m.id],
    );
    const same = prev && JSON.stringify(prev.channels) === JSON.stringify(m.channels) && prev.dtype === (m.dtype ?? 'float32') && prev.sample_rate === Number(m.sampleRate);
    if (prev && same) {
      const r = makeLive(m, prev.id, prev.end_sample);
      if (typeof r === 'string') return null;
      r.recorded = prev.recorded;
      r.seq = (prev.seq ?? -1) + 1;
      r.stand = prev.state_data;
      r.lastStatus = prev.status_data?.text ?? null;
      r.stateFrom = prev.state_data?.stand === 'firing' ? prev.end_sample : null;
      live.set(m.id, r);
      gap(r, before, 'the recorder was disconnected');
      write(r, 'resuming the run', () => db.query(`update runs set state = 'recording' where id = $1`, [r.runId]));
      mRuns.inc(1, { how: 'resumed' });
      log('info', 'recorder: picked a run up again', { run: r.runId, stream: m.id, at: before });
      return r;
    }
    const r = makeLive(m, randomUUID(), 0);
    if (typeof r === 'string') {
      log('warn', `recorder: not recording stream "${m.id}": ${r}`);
      return null;
    }
    live.set(m.id, r);
    const spec = m.spec && typeof m.spec === 'object' ? m.spec : null;
    write(r, 'starting the run', () =>
      db.query(
        `insert into runs (id, stream_id, source, sample_rate, channels, dtype, units, spec_id, spec_name, spec_hash, firing_channel, started_at, state, first_sample, end_sample)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), 'recording', $12, $12)`,
        [r.runId, m.id, String(m.source ?? 'Unnamed source'), r.rate, JSON.stringify(r.channels), r.dtype, m.units ?? 'eu', spec?.id ?? null, spec?.name ?? null, spec?.hash ?? null, r.firingIdx >= 0 ? m.firing : null, before],
      ),
    );
    if (before > 0) gap(r, before, 'before the recorder joined');
    mRuns.inc(1, { how: 'new' });
    log('info', 'recorder: run started', { run: r.runId, stream: m.id, source: m.source, channels: r.C, sampleRate: r.rate });
    return r;
  };

  /** JSON samples (rows, columns or records): encoded in the stream's dtype and layout, then taken like a binary frame. */
  const jsonSamples = (r: Live, m: Record<string, unknown>) => {
    let n = 0;
    let get: (c: number, i: number) => number;
    if (Array.isArray(m.rows)) {
      const rows = m.rows as ArrayLike<number>[];
      n = rows.length;
      get = (c, i) => Number(rows[i]?.[c]);
    } else if (Array.isArray(m.records)) {
      const recs = m.records as Record<string, number>[];
      n = recs.length;
      get = (c, i) => Number(recs[i]?.[r.channels[c]]);
    } else if (m.columns && typeof m.columns === 'object') {
      const cols = m.columns as Record<string, ArrayLike<number>>;
      n = Math.max(0, ...Object.values(cols).map((a) => a?.length ?? 0));
      get = (c, i) => Number(cols[r.channels[c]]?.[i]);
    } else return;
    if (!n) return;
    const buf = new Uint8Array(r.C * n * r.B);
    const v = new DataView(buf.buffer);
    for (let c = 0; c < r.C; c++) for (let i = 0; i < n; i++) writeValue(v, (r.layout === 'planar' ? c * n + i : i * r.C + c) * r.B, r.dtype, get(c, i));
    take(r, buf, n);
  };

  // ── the connection ────────────────────────────────────────────────────────
  let ws: WebSocket | null = null;
  let current: Live | null = null;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  let retryMs = 500;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let grace: ReturnType<typeof setTimeout> | null = null;

  const handle = async (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      const r = current;
      if (!r) return;
      const per = r.C * r.B;
      if (data.byteLength % per !== 0) return log('warn', 'recorder: a frame that is not a whole number of samples', { stream: r.streamId, bytes: data.byteLength });
      return take(r, data, data.byteLength / per);
    }
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (m?.hotfire !== 1) return;
    if (m.type === 'stream') {
      current = await onStream(m as unknown as StreamMessage);
      return;
    }
    const r = typeof m.stream === 'string' ? live.get(m.stream) : current;
    if (!r) return;
    switch (m.type) {
      case 'samples':
        return jsonSamples(r, m);
      case 'state': {
        const next = { ...(r.stand ?? { valves: {} }) };
        if ('stand' in m) next.stand = m.stand as string | null;
        if (m.valves && typeof m.valves === 'object') next.valves = { ...next.valves, ...(m.valves as Record<string, boolean>) };
        r.stand = next;
        event(r, 'state', next);
        const firingNow = next.stand === 'firing';
        if (firingNow && r.stateFrom === null) r.stateFrom = r.pos;
        else if (!firingNow && r.stateFrom !== null) {
          firing(r, 'state', r.stateFrom, r.pos);
          r.stateFrom = null;
        }
        return;
      }
      case 'status': {
        const text = String(m.text ?? '');
        if (text === r.lastStatus) return; // the phase is what matters; the clock in `detail` moves every message
        r.lastStatus = text;
        event(r, 'status', { text, detail: m.detail === undefined ? null : String(m.detail) });
        return;
      }
      case 'end':
        release(r, 'ended', typeof m.reason === 'string' ? m.reason : 'ended');
        if (current === r) current = null;
        return;
    }
  };

  const endUnheard = async () => {
    for (const r of [...live.values()]) if (!r.heard) release(r, 'ended', 'ended while the recorder was away');
    // runs a recorder before this one let go of, and the relay does not have now
    const open = await db.query<{ id: string; stream_id: string }>(`select id, stream_id from runs where state <> 'ended'`);
    for (const o of open) {
      if (live.has(o.stream_id)) continue;
      await db.query(`update runs set state = 'ended', ended_at = now(), end_reason = 'ended while the recorder was away' where id = $1`, [o.id]);
      log('info', 'recorder: run ended while away', { run: o.id, stream: o.stream_id });
    }
  };

  const connect = () => {
    const sock = new WebSocket(opts.relayUrl.replace(/\/+$/, '') + RELAY_LIVE_PATH, { perMessageDeflate: false });
    ws = sock;
    sock.on('open', () => {
      connected = true;
      retryMs = 500;
      log('info', 'recorder: connected to the relay', { url: opts.relayUrl });
      grace = setTimeout(() => (chain = chain.then(endUnheard).catch((e) => log('error', 'recorder: ending runs failed', { error: String(e) }))), graceMs);
    });
    sock.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      chain = chain.then(() => handle(buf, isBinary)).catch((e) => log('error', 'recorder: a message failed', { error: e instanceof Error ? e.message : String(e) }));
    });
    sock.on('close', () => {
      if (ws !== sock) return;
      connected = false;
      if (grace) clearTimeout(grace);
      chain = chain.then(() => {
        current = null;
        for (const r of live.values()) {
          if (!r.heard) continue;
          r.heard = false;
          release(r, 'interrupted', 'the recorder lost the relay');
        }
      });
      if (!stopped) {
        log('warn', 'recorder: lost the relay; reconnecting', { inMs: retryMs });
        retry = setTimeout(connect, retryMs);
        retryMs = Math.min(5000, retryMs * 2);
      }
    });
    sock.on('error', (e) => log('warn', 'recorder: relay socket error', { error: e.message }));
  };

  // runs left 'recording' by a recorder that stopped without saying so
  await db.query(`update runs set state = 'interrupted' where state = 'recording'`);
  connect();

  const idle = async () => {
    let before: Promise<void>;
    do {
      before = chain;
      await before;
      await Promise.all([...live.values()].map((r) => r.q));
    } while (before !== chain);
  };

  return {
    metrics,
    get connected() {
      return connected;
    },
    idle,
    drop() {
      ws?.terminate();
    },
    async close() {
      stopped = true;
      if (retry) clearTimeout(retry);
      if (grace) clearTimeout(grace);
      const sock = ws;
      ws = null;
      sock?.terminate();
      connected = false;
      await chain;
      for (const r of live.values()) release(r, 'interrupted', 'the recorder stopped');
      await idle();
    },
  };
}
