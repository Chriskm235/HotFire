/**
 * Recording and replay (server/src/recorder.ts, server/src/api.ts), tested end to end with the real pieces:
 * the Game Master's simulator publishing through the relay, the recorder writing blocks and rows, the REST API
 * reading them back, and HotFire's own WebSocketSource and SourceHub taking the replay.
 *
 * Storage is PGlite in memory and a folder in a temp dir. Set HOTFIRE_TEST_DATABASE_URL (postgres://…) and/or
 * HOTFIRE_TEST_S3_ENDPOINT (with HOTFIRE_TEST_S3_BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY) to run the same
 * tests on PostgreSQL and S3-compatible storage (CI does, with postgres and MinIO containers).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WS from 'ws';
import { startRelay, type Relay } from '../server/src/relay.ts';
import { startRecorder, type Recorder } from '../server/src/recorder.ts';
import { startApi, type Api } from '../server/src/api.ts';
import { OPENAPI } from '../server/src/openapi.ts';
import { openDb, type Db } from '../server/src/store/db.ts';
import { folderStore, s3Store, type BlobStore } from '../server/src/store/blobs.ts';
import { RELAY_LIVE_PATH, RELAY_PUBLISH_PATH, type StreamMessage } from '../src/shared/ingest-protocol';
import { ChannelSet } from '../src/shared/spec/channel-set';
import { CRYO_JSON } from '../src/shared/spec/examples';
import type { StandSnapshot } from '../src/shared/stand';
import { SourceHub } from '../src/hotfire/ingest/hub';
import { WebSocketSource } from '../src/hotfire/ingest/transports';
import { SpecSimulator } from '../src/gamemaster/sim/spec-sim';
import { blockMessages } from '../src/gamemaster/stream-chunks';
import { ServerLink } from '../src/gamemaster/server-link';

const env = process.env;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(what: string, cond: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** One storage for a test: a database and a block store, shared by the recorders and APIs it starts. */
async function storage(): Promise<{ db: Db; blobs: BlobStore }> {
  const db = await openDb({ url: env.HOTFIRE_TEST_DATABASE_URL || null });
  // a shared PostgreSQL starts each test empty, like PGlite in memory does
  if (db.kind === 'postgres') await db.exec('truncate runs cascade');
  cleanups.push(() => db.close());
  let blobs: BlobStore;
  if (env.HOTFIRE_TEST_S3_ENDPOINT) {
    blobs = await s3Store({
      endpoint: env.HOTFIRE_TEST_S3_ENDPOINT,
      region: env.HOTFIRE_TEST_S3_REGION || 'us-east-1',
      bucket: env.HOTFIRE_TEST_S3_BUCKET || 'hotfire-test',
      accessKeyId: env.HOTFIRE_TEST_S3_ACCESS_KEY_ID || 'minioadmin',
      secretAccessKey: env.HOTFIRE_TEST_S3_SECRET_ACCESS_KEY || 'minioadmin',
    });
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'hotfire-runs-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    blobs = folderStore(dir);
  }
  return { db, blobs };
}

async function backend(opts: { blockSeconds?: number; graceMs?: number } = {}) {
  const { db, blobs } = await storage();
  const relay = await startRelay({ port: 0, host: '127.0.0.1', pingMs: 60_000 });
  cleanups.push(() => relay.close());
  const recorders: Recorder[] = [];
  const recorder = async () => {
    const r = await startRecorder({ relayUrl: relay.url, db, blobs, blockSeconds: opts.blockSeconds ?? 0.25, graceMs: opts.graceMs ?? 300 });
    recorders.push(r);
    cleanups.push(() => r.close());
    await until('the recorder to connect', () => r.connected);
    return r;
  };
  const api = await startApi({ port: 0, host: '127.0.0.1', db, blobs, relayUrl: relay.url, replayLeadS: 1000 });
  cleanups.push(() => api.close());
  return { db, blobs, relay, api, recorder, recorders };
}

const get = async (api: Api, path: string) => {
  const res = await fetch(api.url + path);
  return { status: res.status, body: (await res.json()) as any };
};

/** A raw publisher. */
async function publisher(relay: Relay) {
  const ws = new WS(relay.url + RELAY_PUBLISH_PATH);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  cleanups.push(() => ws.terminate());
  const sent = () => new Promise<void>((r) => (ws.bufferedAmount === 0 ? r() : setTimeout(() => void sent().then(r), 5)));
  return { ws, send: (m: unknown) => ws.send(m instanceof Float32Array ? m : JSON.stringify(m)), sent };
}

const stream = (id: string, channels: string[], extra: Partial<StreamMessage> = {}): StreamMessage => ({
  hotfire: 1,
  type: 'stream',
  id,
  source: `test ${id}`,
  sampleRate: 1000,
  units: 'eu',
  channels,
  dtype: 'float32',
  layout: 'planar',
  pacing: 'live',
  ...extra,
});

/** n samples of a ramp on two channels, starting at sample `from`: A = s, B = -s. */
const ramp = (from: number, n: number) => {
  const f = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) {
    f[i] = from + i;
    f[n + i] = -(from + i);
  }
  return f;
};

/** A HotFire viewer on the cryo engine, replaying a run. */
function replayInto(api: Api, id: string, query = '') {
  const hub = new SourceHub(undefined, new ChannelSet(CRYO_JSON));
  const errors: string[] = [];
  hub.on((e) => e.type === 'error' && errors.push(e.message));
  const url = `${api.url.replace(/^http/, 'ws')}/v1/runs/${id}/replay${query}`;
  const ws = new WebSocketSource(hub, url, {}, { viewerId: 'replay-test', paused: () => false });
  cleanups.push(() => ws.close());
  return { hub, ws, errors };
}

function drain(hub: SourceHub) {
  const n = hub.queue.queued;
  const out = new Float32Array(hub.set.numRaw * Math.max(1, n));
  const got = hub.queue.take(n, out);
  return { count: got.count, marks: got.marks, ch: (c: number) => out.subarray(c * got.count, (c + 1) * got.count) };
}

const runOf = async (api: Api, source: string) => {
  const { body } = await get(api, `/v1/runs?source=${encodeURIComponent(source)}`);
  return body.runs[0] as any;
};
const ended = (api: Api, source: string) => async () => (await runOf(api, source))?.state === 'ended';

describe('recording and replay', () => {
  it('Game Master → relay → recorder → API → HotFire: a recorded run replays bit for bit, each stand change on its sample, with its firing found', async () => {
    const b = await backend();
    const rec = await b.recorder();
    const made = await SpecSimulator.create(CRYO_JSON, 7);
    const sim = made.sim!;
    const id = 'gm-record-test';
    const firing = CRYO_JSON.roles.firingCommand && sim.sensors.some((s) => s.id === CRYO_JSON.roles.firingCommand) ? CRYO_JSON.roles.firingCommand : undefined;
    const link = new ServerLink(b.relay.url + RELAY_PUBLISH_PATH, {
      onOpen: () =>
        link.send({
          hotfire: 1,
          type: 'stream',
          id,
          source: 'Game Master',
          sampleRate: sim.sampleRate,
          units: 'eu',
          channels: sim.sensors.map((s) => s.id),
          dtype: 'float32',
          layout: 'planar',
          pacing: 'live',
          spec: { id: CRYO_JSON.id, name: CRYO_JSON.name, hash: 'test' },
          ...(firing ? { firing } : {}),
        }),
      onViewer: () => {},
    });
    cleanups.push(() => link.close());
    await until('the recorder to hear the stream', async () => (await runOf(b.api, 'Game Master')) !== undefined);

    const C = sim.sensors.length;
    const block = Math.round(sim.sampleRate * 0.02);
    const blocks: Float32Array[] = [];
    const changes: Array<{ t: number; state: StandSnapshot }> = [
      { t: 0.5013, state: { stand: 'armed', valves: { 'HV-101': true } } },
      { t: 1.2207, state: { stand: 'firing', valves: { 'BV-210': false } } },
      { t: 1.7501, state: { stand: 'safe', valves: {} } },
    ];
    for (let k = 0; k < 100; k++) {
      const t0 = sim.t;
      const values = sim.generate(block);
      blocks.push(values);
      const inside = changes.filter((c) => c.t >= t0 && c.t < t0 + block / sim.sampleRate);
      for (const m of blockMessages(id, values, C, block, t0, sim.sampleRate, inside)) link.send(m);
    }
    sim.close();
    const total = blocks.length * block;
    await until('the relay to take every sample', () => b.relay.streams.get(id)?.samples === total);
    link.send({ hotfire: 1, type: 'end', stream: id, reason: 'test over' });
    await until('the run to end', ended(b.api, 'Game Master'));
    await rec.idle();

    const run = (await get(b.api, `/v1/runs/${(await runOf(b.api, 'Game Master')).id}`)).body;
    expect(run).toMatchObject({ state: 'ended', endReason: 'test over', complete: true, endSample: total, recorded: total, spec: { id: CRYO_JSON.id } });
    expect(run.gaps).toEqual([]);
    expect(run.blocks).toBe(Math.ceil(total / Math.round(sim.sampleRate * 0.25)));
    const rate = sim.sampleRate;
    expect(run.firings.filter((f: any) => f.how === 'state').map((f: any) => [f.fromSample, f.toSample])).toEqual([[Math.round(1.2207 * rate), Math.round(1.7501 * rate)]]);

    const v = replayInto(b.api, run.id);
    await until('the replay to end', () => v.hub.active?.ended != null && v.hub.active.received === total);
    expect(v.errors).toEqual([]);
    expect(v.hub.active!.meta.pacing).toBe('replay');
    const got = drain(v.hub);
    expect(got.count).toBe(total);
    let mismatched = 0;
    for (let c = 0; c < C; c++) {
      const want = new Float32Array(total);
      blocks.forEach((vals, k) => want.set(vals.subarray(c * block, (c + 1) * block), k * block));
      if (Buffer.compare(Buffer.from(want.buffer), Buffer.from(got.ch(c).slice().buffer)) !== 0) mismatched++;
    }
    expect(mismatched, 'channels whose bytes differ').toBe(0);
    expect(got.marks.map((m) => [m.offset, m.state.stand])).toEqual(changes.map((c) => [Math.round(c.t * rate), c.state.stand]));
    expect(got.marks[1].state.valves).toMatchObject({ 'HV-101': true, 'BV-210': false });

    // from 1.5 s: the stand state at that moment first, then the rest
    const late = replayInto(b.api, run.id, '?from=1.5');
    await until('the late replay to end', () => late.hub.active?.ended != null);
    const part = drain(late.hub);
    expect(part.count).toBe(total - Math.round(1.5 * rate));
    expect(part.marks.map((m) => [m.offset, m.state.stand])).toEqual([
      [0, 'firing'],
      [Math.round(1.7501 * rate) - Math.round(1.5 * rate), 'safe'],
    ]);
    expect(rec.metrics.render()).toMatch(new RegExp(`hotfire_recorder_samples_total ${total}\\b`));
  }, 60_000);

  it('The samples API gives raw values, and min/max buckets that match a float64 reference, spike included', async () => {
    const b = await backend();
    await b.recorder();
    const p = await publisher(b.relay);
    p.send(stream('wave', ['PC', 'N_TP']));
    const n = 3000;
    const values = new Float32Array(2 * n);
    for (let i = 0; i < n; i++) {
      values[i] = Math.sin(i / 50) * 10;
      values[n + i] = i * 0.5;
    }
    values[2345] = 999; // one sample spike on PC
    for (let a = 0; a < n; a += 100) {
      const f = new Float32Array(200);
      f.set(values.subarray(a, a + 100), 0);
      f.set(values.subarray(n + a, n + a + 100), 100);
      p.send(f);
    }
    p.send({ hotfire: 1, type: 'end', stream: 'wave' });
    await until('the run to end', ended(b.api, 'test wave'));
    const run = await runOf(b.api, 'test wave');

    const raw = (await get(b.api, `/v1/runs/${run.id}/samples?channels=PC,N_TP&from=1&to=1.05`)).body;
    expect(raw).toMatchObject({ mode: 'raw', fromSample: 1000, toSample: 1050 });
    expect(raw.channels.PC.values).toEqual(Array.from(values.subarray(1000, 1050)));
    expect(raw.channels.N_TP.values).toEqual(Array.from(values.subarray(n + 1000, n + 1050)));

    const points = 97; // does not divide 3000, so buckets differ in size
    const mm = (await get(b.api, `/v1/runs/${run.id}/samples?channels=PC&points=${points}`)).body;
    expect(mm.mode).toBe('minmax');
    const min = new Array(points).fill(Infinity);
    const max = new Array(points).fill(-Infinity);
    for (let s = 0; s < n; s++) {
      const i = Math.floor((s * points) / n);
      min[i] = Math.min(min[i], values[s]);
      max[i] = Math.max(max[i], values[s]);
    }
    expect(mm.channels.PC.min).toEqual(min);
    expect(mm.channels.PC.max).toEqual(max);
    expect(Math.max(...mm.channels.PC.max)).toBe(999);
  }, 30_000);

  it('A block that fails its checksum is never served: the samples API names it, and a replay stops there with the reason', async () => {
    const b = await backend();
    await b.recorder();
    const p = await publisher(b.relay);
    p.send(stream('tamper', ['PC', 'N_TP']));
    for (let s = 0; s < 1000; s += 100) p.send(ramp(s, 100));
    p.send({ hotfire: 1, type: 'end', stream: 'tamper' });
    await until('the run to end', ended(b.api, 'test tamper'));
    const run = await runOf(b.api, 'test tamper');
    const [blk] = await b.db.query<{ key: string; first_sample: number }>('select key, first_sample from blocks where run_id = $1 and first_sample = 500', [run.id]);
    const bytes = (await b.blobs.get(blk.key))!;
    bytes[7] ^= 0x01; // one bit
    await b.blobs.put(blk.key, bytes);

    const bad = await get(b.api, `/v1/runs/${run.id}/samples?channels=PC`);
    expect(bad.status).toBe(500);
    expect(bad.body.error).toBe('the stored block at sample 500 failed its SHA-256 check; it is not served');
    // the blocks before it still are
    expect((await get(b.api, `/v1/runs/${run.id}/samples?channels=PC&to=0.5`)).status).toBe(200);

    const v = replayInto(b.api, run.id);
    await until('the replay to stop', () => v.ws.state === 'closed');
    expect(v.hub.active!.received).toBe(500);
    expect(v.hub.active!.status).toMatchObject({ text: 'REPLAY FAILED' });
    expect(v.errors.some((e) => /SHA-256/.test(e))).toBe(true);
  }, 30_000);

  it('Gaps are kept exactly: a late join, a dropped connection, and a replay that says where the data is missing', async () => {
    const b = await backend();
    const p = await publisher(b.relay);
    p.send(stream('gappy', ['PC', 'N_TP']));
    p.send(ramp(0, 300)); // before any recorder
    await until('the relay to take them', () => b.relay.streams.get('gappy')?.samples === 300);
    const rec = await b.recorder();
    await until('the run to start', async () => (await runOf(b.api, 'test gappy')) !== undefined);
    p.send(ramp(300, 700));
    await until('the recorder to take them', () => /hotfire_recorder_samples_total 700\b/.test(rec.metrics.render()));
    rec.drop();
    p.send(ramp(1000, 500)); // while it is away
    await until('the relay to take them', () => b.relay.streams.get('gappy')?.samples === 1500);
    await until('the recorder to reconnect', () => rec.connected);
    await until('the recorder to pick the run up', async () => (await runOf(b.api, 'test gappy')).state === 'recording');
    p.send(ramp(1500, 500));
    p.send({ hotfire: 1, type: 'end', stream: 'gappy' });
    await until('the run to end', ended(b.api, 'test gappy'));

    const run = (await get(b.api, `/v1/runs/${(await runOf(b.api, 'test gappy')).id}`)).body;
    expect(run.gaps.map((g: any) => [g.fromSample, g.toSample, g.reason])).toEqual([
      [0, 300, 'before the recorder joined'],
      [1000, 1500, 'the recorder was disconnected'],
    ]);
    expect(run).toMatchObject({ complete: false, recorded: 1200, endSample: 2000 });
    const raw = (await get(b.api, `/v1/runs/${run.id}/samples?channels=PC&from=0.99&to=1.51`)).body;
    expect(raw.channels.PC.values.slice(0, 10)).toEqual([990, 991, 992, 993, 994, 995, 996, 997, 998, 999]);
    expect(raw.channels.PC.values.slice(10, 510).every((x: unknown) => x === null)).toBe(true);
    expect(raw.channels.PC.values.slice(510)).toEqual([1500, 1501, 1502, 1503, 1504, 1505, 1506, 1507, 1508, 1509]);

    const v = replayInto(b.api, run.id);
    await until('the replay to end', () => v.hub.active?.ended != null);
    expect(v.hub.active!.received).toBe(1200);
    expect(v.hub.active!.status).toMatchObject({ text: 'NOT RECORDED', detail: '0.50 s missing here' });
  }, 30_000);

  it('A recorder that restarts picks the same run up where it stopped; a run that ends while no recorder is there is closed', async () => {
    const b = await backend();
    const p = await publisher(b.relay);
    p.send(stream('restart', ['PC', 'N_TP']));
    let rec = await b.recorder();
    await until('the run to start', async () => (await runOf(b.api, 'test restart')) !== undefined);
    p.send(ramp(0, 1000));
    await until('the recorder to take them', () => /hotfire_recorder_samples_total 1000\b/.test(rec.metrics.render()));
    await rec.close();
    expect((await runOf(b.api, 'test restart')).state).toBe('interrupted');
    p.send(ramp(1000, 250));
    await until('the relay to take them', () => b.relay.streams.get('restart')?.samples === 1250);
    rec = await b.recorder();
    await until('the new recorder to pick the run up', async () => (await runOf(b.api, 'test restart')).state === 'recording');
    p.send(ramp(1250, 750));
    p.send({ hotfire: 1, type: 'end', stream: 'restart' });
    await until('the run to end', ended(b.api, 'test restart'));
    const { body } = await get(b.api, '/v1/runs?source=restart');
    expect(body.runs).toHaveLength(1);
    const run = (await get(b.api, `/v1/runs/${body.runs[0].id}`)).body;
    expect(run.gaps.map((g: any) => [g.fromSample, g.toSample])).toEqual([[1000, 1250]]);
    expect(run).toMatchObject({ recorded: 1750, endSample: 2000 });

    // a second stream: the recorder stops, the stream ends, a recorder comes back
    p.send(stream('away', ['PC', 'N_TP']));
    await until('the run to start', async () => (await runOf(b.api, 'test away')) !== undefined);
    p.send(ramp(0, 400));
    await until('the recorder to take them', () => /hotfire_recorder_samples_total 1150\b/.test(rec.metrics.render()));
    await rec.close();
    p.send({ hotfire: 1, type: 'end', stream: 'away' });
    await until('the relay to drop the stream', () => !b.relay.streams.has('away'));
    await b.recorder();
    await until('the run to be closed', ended(b.api, 'test away'));
    expect(await runOf(b.api, 'test away')).toMatchObject({ endReason: 'ended while the recorder was away', endSample: 400 });
  }, 30_000);

  it('Lists runs newest first a page at a time, filters them, and answers bad requests with what is wrong', async () => {
    const b = await backend();
    await b.recorder();
    const p = await publisher(b.relay);
    for (const id of ['page-a', 'page-b', 'page-c']) {
      p.send(stream(id, ['PC', 'N_TP']));
      p.send(ramp(0, 10));
      p.send({ hotfire: 1, type: 'end', stream: id });
      await until(`run ${id}`, ended(b.api, `test ${id}`));
    }
    const one = (await get(b.api, '/v1/runs?source=page-&limit=2')).body;
    expect(one.runs.map((r: any) => r.source)).toEqual(['test page-c', 'test page-b']);
    const two = (await get(b.api, `/v1/runs?source=page-&limit=2&before=${one.next}`)).body;
    expect(two.runs.map((r: any) => r.source)).toEqual(['test page-a']);
    expect(two.next).toBeNull();
    const run = one.runs[0];

    const cases: Array<[string, number, RegExp]> = [
      ['/v1/runs?limit=0', 400, /limit must be a whole number from 1 to 200, got "0"/],
      ['/v1/runs?before=nonsense', 400, /not a cursor/],
      ['/v1/runs/not-a-uuid', 400, /uuid/i],
      ['/v1/runs/00000000-0000-4000-8000-000000000000', 404, /no run/i],
      [`/v1/runs/${run.id}/samples`, 400, /name the channels/],
      [`/v1/runs/${run.id}/samples?channels=PC,NOPE`, 400, /no channel "NOPE" in this run; it has PC, N_TP/],
      [`/v1/runs/${run.id}/samples?channels=PC&from=5&to=6`, 400, /the range is empty/],
      [`/v1/runs/${run.id}/samples?channels=PC&points=1`, 400, /points must be/],
      [`/v1/runs/${run.id}/events?kind=nope`, 400, /kind must be "state" or "status"/],
      ['/v2/anything', 404, /no such path/],
    ];
    for (const [path, status, msg] of cases) {
      const r = await get(b.api, path);
      expect(r.status, path).toBe(status);
      expect(r.body.error, path).toMatch(msg);
    }
    // a replay of a run that is not there closes with the reason
    const v = replayInto(b.api, '00000000-0000-4000-8000-000000000000');
    await until('the refusal', () => v.ws.state === 'closed');
    expect(v.errors.some((e) => /no run/i.test(e))).toBe(true);
    expect(v.ws.reconnect).toBe(false);
  }, 30_000);

  it('The OpenAPI document describes every route the API serves, and the relay’s live feed is what /v1/info points to', async () => {
    const b = await backend();
    const src = readFileSync(new URL('../server/src/api.ts', import.meta.url), 'utf8');
    const served = [...src.matchAll(/\['(\/[^']+)', \/\^/g)].map((m) => m[1]);
    served.push('/v1/runs/{id}/replay', '/metrics');
    expect(served.length).toBeGreaterThan(6);
    const doc = (await get(b.api, '/v1/openapi.json')).body;
    expect(doc).toEqual(JSON.parse(JSON.stringify(OPENAPI)));
    expect(Object.keys(doc.paths).sort()).toEqual([...new Set(served)].sort());
    const info = (await get(b.api, '/v1/info')).body;
    expect(info.live).toBe(b.relay.url + RELAY_LIVE_PATH);
    expect((await get(b.api, '/healthz')).body).toMatchObject({ status: 'ok' });
  });
});
