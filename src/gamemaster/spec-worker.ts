/**
 * Game Master worker for an engine spec with a `simulation` section: runs the spec's Lua model
 * (sim/spec-sim.ts) in real time and streams it to HotFire over the public ingest protocol, in
 * engineering units, one column per sensor id. The example biprop has its own worker (worker.ts),
 * with the hand-written simulator and the operator console.
 *
 * The page sends the spec first ({ type: 'init' }); everything else matches worker.ts.
 */
import { INGEST_CHANNEL, SOURCE_TIMEOUT_MS, isProtocolMessage, type SourceMessage, type StreamMessage, type ViewerMessage } from '../shared/ingest-protocol';
import { sequenceSeconds } from '../shared/spec/simulation';
import type { EngineSpec } from '../shared/spec/types';
import { SpecSimulator } from './sim/spec-sim';
import { writeSpecRecording, RECORDING_FORMATS } from './recording';
import { STATE_MS, type PageToWorker, type SimState, type WorkerToPage } from './worker-link';

const TICK_MS = 20;
const MAX_CATCH_UP_S = 1;
const toPage = (m: WorkerToPage, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

let sim: SpecSimulator | null = null;
let spec: EngineSpec | null = null;
const pending: PageToWorker[] = [];

self.onmessage = async (e: MessageEvent<PageToWorker | { type: 'init'; spec: EngineSpec }>) => {
  const m = e.data;
  if (m.type === 'init') {
    spec = m.spec;
    const made = await SpecSimulator.create(m.spec, Date.now() & 0xffff);
    if (!made.sim) {
      toPage({ type: 'sim-error', message: made.errors.join('\n') });
      return;
    }
    sim = made.sim;
    start(sim);
    for (const p of pending.splice(0)) handle(p);
    return;
  }
  if (!sim) pending.push(m);
  else handle(m);
};

function start(s: SpecSimulator) {
  const streamId = `gm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const bc = new BroadcastChannel(INGEST_CHANNEL);
  const post = (m: SourceMessage) => bc.postMessage(m);
  const STREAM: StreamMessage = {
    hotfire: 1,
    type: 'stream',
    id: streamId,
    source: `Game Master · ${s.spec.name}`,
    sampleRate: s.sampleRate,
    units: 'eu',
    channels: s.sensors.map((c) => c.id),
    dtype: 'float32',
    layout: 'planar',
    pacing: 'live',
  };
  const viewers = new Map<string, { seen: number; showing: string | null }>();
  let lastAnnounce = -Infinity;
  const announce = () => {
    lastAnnounce = performance.now();
    post(STREAM);
  };
  bc.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (!isProtocolMessage(m) || m.type !== 'viewer') return;
    const v = m as ViewerMessage;
    viewers.set(v.viewerId, { seen: performance.now(), showing: v.showing });
    if (v.showing !== streamId && performance.now() - lastAnnounce > 1000) announce();
  };
  announce();

  const period = sequenceSeconds(s.spec.simulation!);
  const clock = () => {
    const st = s.status();
    return st.held ? `held ${st.tPhase.toFixed(1)} s` : `T+${(s.t % period).toFixed(2)} s`;
  };

  let last = performance.now();
  let carry = 0;
  let lastStatus = 0;
  setInterval(() => {
    const now = performance.now();
    const dt = Math.min(MAX_CATCH_UP_S, (now - last) / 1000);
    last = now;
    if (!running) return;
    carry += dt * s.sampleRate;
    const n = Math.floor(carry / s.perStep) * s.perStep; // whole model steps
    carry -= n;
    if (n > 0) post({ hotfire: 1, type: 'samples', stream: streamId, data: s.generate(n) });
    for (const err of s.takeErrors()) toPage({ type: 'sim-error', message: err });
    if (now - lastStatus > 100) {
      lastStatus = now;
      post({ hotfire: 1, type: 'status', stream: streamId, text: s.status().name, detail: clock() });
    }
  }, TICK_MS);

  setInterval(() => {
    const now = performance.now();
    for (const [id, v] of viewers) if (now - v.seen > SOURCE_TIMEOUT_MS) viewers.delete(id);
    const st = s.status();
    const state: SimState = {
      type: 'state',
      streamId,
      sampleRate: s.sampleRate,
      t: s.t,
      phase: st.name,
      clock: clock(),
      firing: st.command > 0.5,
      running,
      mode: s.testMode,
      armed: [],
      faults: s.faults,
      viewers: viewers.size,
      showing: [...viewers.values()].filter((v) => v.showing === streamId).length,
    };
    toPage(state);
  }, STATE_MS);
}

let running = true;

function handle(m: PageToWorker) {
  const s = sim!;
  switch (m.type) {
    case 'add':
      s.addFault(m.spec.kind, m.spec.params, m.spec.timing, 'gm', m.uid);
      break;
    case 'clear':
      s.clearFault(m.uid);
      break;
    case 'clear-all':
      s.clearAllFaults();
      break;
    case 'mode':
      s.setMode(m.mode);
      break;
    case 'run':
      running = m.running;
      break;
    case 'record':
      void record(m);
      break;
    default:
      break; // quick anomalies and the operator console are the biprop's
  }
}

/** A fresh run from t = 0 in the current test mode, with the failures that are live now. */
async function record(m: Extract<PageToWorker, { type: 'record' }>) {
  try {
    const s = sim!;
    const n = Math.round((m.seconds * s.sampleRate) / s.perStep) * s.perStep;
    if (!(n > 0) || n * s.sensors.length > 50_000_000) throw new Error('choose a shorter recording');
    const made = await SpecSimulator.create(spec!, Date.now() & 0xffff);
    const rec = made.sim!;
    rec.setMode(s.testMode);
    for (const f of s.faults) if (f.state !== 'ended') rec.addFault(f.kind, f.params, f.timing);
    const values = rec.generate(n);
    rec.close();
    const bytes = writeSpecRecording(values, n, s.sampleRate, m.format, s.sensors.map((c) => c.id));
    const f = RECORDING_FORMATS.find((x) => x.id === m.format)!;
    const name = `${s.spec.id}-${s.testMode}-${s.sampleRate / 1000}khz-${m.seconds}s.${f.ext}`;
    toPage({ type: 'recording', name, mime: f.mime, bytes }, [bytes]);
  } catch (e) {
    toPage({ type: 'recording-error', message: e instanceof Error ? e.message : String(e) });
  }
}
