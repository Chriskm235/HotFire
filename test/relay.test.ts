/**
 * The relay server (server/src/relay.ts), tested with the real pieces on both sides: the Game Master's
 * simulator and its ServerLink publishing, the relay in between, and HotFire's own WebSocketSource and
 * SourceHub receiving. Node's built-in WebSocket stands in for the browser's; the raw `ws` client is used where
 * a test needs to misbehave on purpose.
 */
import { afterEach, describe, expect, it } from 'vitest';
import WS from 'ws';
import { startRelay, type Relay, type RelayOptions } from '../server/src/relay.ts';
import { RELAY_LIVE_PATH, RELAY_PUBLISH_PATH, type StreamMessage, type ViewerMessage } from '../src/shared/ingest-protocol';
import { ChannelSet } from '../src/shared/spec/channel-set';
import { CRYO_JSON } from '../src/shared/spec/examples';
import type { StandSnapshot } from '../src/shared/stand';
import { SourceHub } from '../src/hotfire/ingest/hub';
import { WebSocketSource } from '../src/hotfire/ingest/transports';
import { SpecSimulator } from '../src/gamemaster/sim/spec-sim';
import { blockMessages } from '../src/gamemaster/stream-chunks';
import { ServerLink } from '../src/gamemaster/server-link';

const relays: Relay[] = [];
const closers: Array<() => void> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) c();
  for (const r of relays.splice(0)) await r.close();
});

async function relay(opts: RelayOptions = {}) {
  const r = await startRelay({ port: 0, host: '127.0.0.1', pingMs: 60_000, ...opts });
  relays.push(r);
  return r;
}

async function until(what: string, cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A HotFire viewer: its hub, on the cryo engine's channels, reading the relay through its own WebSocket client. */
function viewer(r: Relay, id = `viewer-${Math.random().toString(36).slice(2, 7)}`) {
  const hub = new SourceHub(undefined, new ChannelSet(CRYO_JSON));
  const errors: string[] = [];
  hub.on((e) => e.type === 'error' && errors.push(e.message));
  const ws = new WebSocketSource(hub, r.url + RELAY_LIVE_PATH, {}, { viewerId: id, paused: () => false });
  closers.push(() => ws.close());
  return { hub, ws, errors, id };
}

/** Everything a hub has queued: per channel, the values, and the stand marks with their sample offsets. */
function drain(hub: SourceHub) {
  const n = hub.queue.queued;
  const out = new Float32Array(hub.set.numRaw * Math.max(1, n));
  const got = hub.queue.take(n, out);
  return { count: got.count, marks: got.marks, ch: (c: number) => out.subarray(c * got.count, (c + 1) * got.count) };
}

/**
 * Send `frames` frames the way a live source does: never more than `window` frames ahead of the slowest
 * viewer (`delivered`, in frames). A burst of many seconds at once is what the relay's slow-viewer cut is for.
 */
async function pace(frames: number, send: () => void, delivered: () => number, window = 100) {
  for (let i = 0; i < frames; i++) {
    if (i % Math.min(25, window) === 0) await until('the viewers to keep up', () => delivered() >= i - window, 30_000);
    send();
  }
}

/** A raw protocol client, for sources that need to do odd things. */
async function rawClient(url: string) {
  const ws = new WS(url);
  const text: string[] = [];
  ws.on('message', (d, isBinary) => !isBinary && text.push(d.toString()));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  closers.push(() => ws.terminate());
  return { ws, text, errors: () => text.map((t) => JSON.parse(t)).filter((m) => m.type === 'relay-error').map((m) => m.message as string) };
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
  ...extra,
});

describe('relay server', () => {
  it('Game Master → relay → HotFire: the cryogenic engine arrives bit for bit, each stand change on its sample, and the viewer’s heartbeat gets back', async () => {
    const r = await relay();
    const v = viewer(r);
    await until('the viewer to connect', () => r.counts().viewers === 1);

    const made = await SpecSimulator.create(CRYO_JSON, 11);
    const sim = made.sim!;
    const id = 'gm-relay-test';
    const heard: ViewerMessage[] = [];
    const announce = () => link.send({ hotfire: 1, type: 'stream', id, source: 'Game Master', sampleRate: sim.sampleRate, units: 'eu', channels: sim.sensors.map((s) => s.id), dtype: 'float32', layout: 'planar', pacing: 'live' });
    const link = new ServerLink(r.url + RELAY_PUBLISH_PATH, { onOpen: announce, onViewer: (m) => heard.push(m) });
    closers.push(() => link.close());
    await until('the Game Master to hear the viewer through the relay', () => heard.some((m) => m.viewerId === v.id));
    await until('the viewer to show the stream', () => v.hub.active?.meta.id === id);

    // 2 s in 20 ms blocks, as the worker sends them, with two stand changes inside blocks
    const C = sim.sensors.length;
    const block = Math.round(sim.sampleRate * 0.02);
    const blocks: Float32Array[] = [];
    const changes: Array<{ t: number; state: StandSnapshot }> = [
      { t: 0.5013, state: { stand: 'armed', valves: { 'HV-101': true } } },
      { t: 1.2207, state: { stand: 'firing', valves: { 'BV-210': false, 'BV-310': false } } },
    ];
    for (let b = 0; b < 100; b++) {
      const t0 = sim.t;
      const values = sim.generate(block);
      blocks.push(values);
      const inside = changes.filter((c) => c.t >= t0 && c.t < t0 + block / sim.sampleRate);
      for (const m of blockMessages(id, values, C, block, t0, sim.sampleRate, inside)) link.send(m);
    }
    sim.close();
    const total = blocks.length * block;
    await until('every sample to arrive', () => v.hub.active!.received === total);

    expect(v.errors).toEqual([]);
    const got = drain(v.hub);
    expect(got.count).toBe(total);
    let mismatched = 0;
    for (let c = 0; c < C; c++) {
      const want = new Float32Array(total);
      blocks.forEach((vals, b) => want.set(vals.subarray(c * block, (c + 1) * block), b * block));
      if (Buffer.compare(Buffer.from(want.buffer), Buffer.from(got.ch(c).slice().buffer)) !== 0) mismatched++;
    }
    expect(mismatched, 'channels whose bytes differ').toBe(0);
    expect(got.marks.map((m) => [m.offset, m.state.stand])).toEqual([
      [Math.round(0.5013 * sim.sampleRate), 'armed'],
      [Math.round(1.2207 * sim.sampleRate), 'firing'],
    ]);
    // merged as HotFire merges it: the second change keeps HV-101 open
    expect(got.marks[1].state.valves).toMatchObject({ 'HV-101': true, 'BV-210': false, 'BV-310': false });
    expect(r.metrics.render()).toMatch(new RegExp(`hotfire_relay_samples_in_total ${total}\\b`));
  }, 60_000);

  it('A viewer that joins mid-run gets the stream, the stand state so far and the status, then every sample from its next one', async () => {
    const r = await relay();
    const p = await rawClient(r.url + RELAY_PUBLISH_PATH);
    p.ws.send(JSON.stringify(stream('s1', ['PC', 'N_TP'])));
    p.ws.send(JSON.stringify({ hotfire: 1, type: 'state', stream: 's1', stand: 'armed', valves: { 'HV-101': true } }));
    p.ws.send(JSON.stringify({ hotfire: 1, type: 'state', stream: 's1', valves: { 'PV-201': true } }));
    p.ws.send(JSON.stringify({ hotfire: 1, type: 'status', stream: 's1', text: 'CHILL-DOWN', detail: 'T+3.00 s' }));
    p.ws.send(new Float32Array([1, 2, 3, 10, 20, 30])); // 3 samples nobody sees
    await until('the relay to take the early samples', () => r.streams.get('s1')?.samples === 3);

    const v = viewer(r);
    await until('the late viewer to show s1', () => v.hub.active?.meta.id === 's1');
    p.ws.send(new Float32Array([4, 5, 40, 50]));
    await until('the next samples', () => v.hub.active!.received === 2);
    const s = v.hub.active!;
    expect(s.status).toEqual({ text: 'CHILL-DOWN', detail: 'T+3.00 s' });
    const got = drain(v.hub);
    expect(Array.from(got.ch(0))).toEqual([4, 5]);
    expect(got.marks[0]).toMatchObject({ offset: 0, state: { stand: 'armed', valves: { 'HV-101': true, 'PV-201': true } } });
  });

  it('Two sources share one viewer socket: each binary frame is counted to its own stream', async () => {
    const r = await relay();
    const v = viewer(r);
    await until('the viewer', () => r.counts().viewers === 1);
    const a = await rawClient(r.url + RELAY_PUBLISH_PATH);
    const b = await rawClient(r.url + RELAY_PUBLISH_PATH);
    a.ws.send(JSON.stringify(stream('A', ['PC'])));
    b.ws.send(JSON.stringify(stream('B', ['PC', 'N_TP'])));
    await until('both streams', () => v.hub.streams.has('A') && v.hub.streams.has('B'));
    for (let i = 0; i < 50; i++) {
      a.ws.send(new Float32Array([i, i, i])); // 3 samples of A
      b.ws.send(new Float32Array([i, -i])); // 1 sample of B (2 channels)
    }
    await until('all of it', () => v.hub.streams.get('A')!.received === 150 && v.hub.streams.get('B')!.received === 50);
    expect(v.errors).toEqual([]);
  });

  it('Refuses what it cannot pass on safely, and says why', async () => {
    const r = await relay({ publishToken: 's3cret' });
    // no token, a wrong token: refused at the handshake
    for (const q of ['', '?token=nope']) {
      const ws = new WS(r.url + RELAY_PUBLISH_PATH + q);
      const status = await new Promise<number>((resolve) => ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)));
      expect(status, `publish${q || ' (no token)'}`).toBe(401);
    }
    const p = await rawClient(r.url + RELAY_PUBLISH_PATH + '?token=s3cret');
    const q = await rawClient(r.url + RELAY_PUBLISH_PATH + '?token=s3cret');
    p.ws.send(new Float32Array([1, 2])); // before any stream
    p.ws.send('PC,N_TP\n1,2\n'); // not JSON
    p.ws.send(JSON.stringify({ type: 'stream' })); // no hotfire: 1
    p.ws.send(JSON.stringify(stream('x', ['PC', 'N_TP'], { sampleRate: 0 })));
    p.ws.send(JSON.stringify(stream('mine', ['PC', 'N_TP'])));
    p.ws.send(new Uint8Array(12)); // 1.5 samples of 2 float32 channels
    q.ws.send(JSON.stringify(stream('mine', ['PC'])));
    q.ws.send(JSON.stringify({ hotfire: 1, type: 'status', stream: 'mine', text: 'hijack' }));
    await until('the refusals', () => p.errors().length === 5 && q.errors().length === 2);
    expect(p.errors()).toEqual([
      'a binary frame before any "stream" message',
      'text frames must be JSON protocol messages (docs/API.md)',
      'not a HotFire protocol message: expected an object with "hotfire": 1 and a "type"',
      'sampleRate must be between 1 and 1,000,000 Hz, got 0',
      'a binary frame of 12 bytes is not a whole number of samples (8 bytes each: 2 × float32)',
    ]);
    expect(q.errors()).toEqual(['stream "mine" belongs to another source', 'stream "mine" belongs to another source']);
    // viewers only watch: what they send, other than heartbeats, goes nowhere
    const w = await rawClient(r.url + RELAY_LIVE_PATH);
    w.ws.send(JSON.stringify({ hotfire: 1, type: 'status', stream: 'mine', text: 'from a viewer' }));
    w.ws.send(new Float32Array([9, 9]));
    await new Promise((res) => setTimeout(res, 100));
    expect(p.text.some((t) => t.includes('from a viewer'))).toBe(false);
    expect(r.streams.get('mine')!.samples).toBe(0);
    expect(r.metrics.render()).toMatch(/hotfire_relay_refused_connections_total\{reason="token"\} 2/);
  });

  it('When a source disconnects, its viewers see its streams end', async () => {
    const r = await relay();
    const v = viewer(r);
    const p = await rawClient(r.url + RELAY_PUBLISH_PATH);
    p.ws.send(JSON.stringify(stream('gone', ['PC'])));
    await until('the stream', () => v.hub.active?.meta.id === 'gone');
    p.ws.close();
    await until('the end', () => v.hub.active?.ended !== null);
    expect(v.hub.active!.ended).toBe('source disconnected');
    expect(r.counts()).toEqual({ publishers: 0, viewers: 1, streams: 0 });
  });

  it('A viewer that stops reading is disconnected, not left to hold data in memory; the others keep up', async () => {
    const r = await relay({ maxViewerBuffer: 4 << 20 });
    const stuck = await rawClient(r.url + RELAY_LIVE_PATH);
    (stuck.ws as unknown as { _socket: { pause(): void } })._socket.pause();
    const fine = viewer(r);
    await until('both viewers', () => r.counts().viewers === 2);
    const p = await rawClient(r.url + RELAY_PUBLISH_PATH);
    p.ws.send(JSON.stringify(stream('big', ['PC', 'N_TP'], { sampleRate: 100_000 })));
    const frame = new Float32Array(2 * 50_000); // 400 kB
    await pace(150, () => p.ws.send(frame), () => (fine.hub.streams.get('big')?.received ?? 0) / 50_000, 2); // 60 MB
    await until('the fine viewer to get it all', () => fine.hub.streams.get('big')?.received === 150 * 50_000, 30_000);
    expect(r.metrics.render()).toMatch(/hotfire_relay_slow_viewer_disconnects_total 1\b/);
    expect(r.counts().viewers).toBe(1);
  }, 40_000);

  it('Throughput: 30 s of the cryogenic engine (26 channels at 10 kHz) to 4 viewers, far faster than real time', async () => {
    const r = await relay();
    const C = CRYO_JSON.sensors.length;
    const rate = 10_000;
    const vs = [viewer(r), viewer(r), viewer(r), viewer(r)];
    await until('4 viewers', () => r.counts().viewers === 4);
    const p = await rawClient(r.url + RELAY_PUBLISH_PATH);
    p.ws.send(JSON.stringify(stream('fast', CRYO_JSON.sensors.map((s) => s.id), { sampleRate: rate })));
    const per = rate / 50; // 20 ms blocks
    const frame = new Float32Array(C * per).map((_, i) => Math.sin(i));
    const frames = 30 * 50;
    const t0 = performance.now();
    await pace(frames, () => p.ws.send(frame), () => Math.min(...vs.map((v) => v.hub.streams.get('fast')?.received ?? 0)) / per);
    await until('every viewer to have all 30 s', () => vs.every((v) => v.hub.streams.get('fast')?.received === frames * per), 60_000);
    const s = (performance.now() - t0) / 1000;
    const mb = (frames * frame.byteLength) / 1e6;
    console.log(`relay: ${mb.toFixed(1)} MB to each of 4 viewers in ${s.toFixed(2)} s: ${(30 / s).toFixed(0)}× real time, ${((mb * 4) / s).toFixed(0)} MB/s out`);
    expect(30 / s).toBeGreaterThan(10);
  }, 90_000);

  it('/healthz, /v1/streams and /metrics answer over plain HTTP; anything else is a 404 that lists the paths', async () => {
    const r = await relay();
    const base = r.url.replace('ws://', 'http://');
    const p = await rawClient(r.url + RELAY_PUBLISH_PATH);
    p.ws.send(JSON.stringify(stream('h', ['PC', 'N_TP'])));
    p.ws.send(new Float32Array([1, 2, 3, 4]));
    await until('the samples', () => r.streams.get('h')?.samples === 2);
    expect(await (await fetch(base + '/healthz')).json()).toEqual({ status: 'ok', publishers: 1, viewers: 0, streams: 1 });
    const list = await (await fetch(base + '/v1/streams')).json();
    expect(list).toMatchObject([{ id: 'h', sampleRate: 1000, channels: ['PC', 'N_TP'], dtype: 'float32', samples: 2 }]);
    const metrics = await (await fetch(base + '/metrics')).text();
    expect(metrics).toMatch(/hotfire_relay_frames_in_total\{kind="binary"\} 1\b/);
    expect(metrics).toMatch(/hotfire_relay_publishers 1\b/);
    const missing = await fetch(base + '/nope');
    expect(missing.status).toBe(404);
    expect((await missing.json()).paths).toContain('/v1/live (WebSocket)');
  });
});
