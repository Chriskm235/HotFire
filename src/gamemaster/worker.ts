/**
 * Game Master simulation worker: runs the stand simulator in real time and
 * streams its data to HotFire through the public ingest protocol.
 *
 * To HotFire this is just another data source. It announces a stream (20 kHz,
 * 16 channels of uint16 ADC counts, planar) on the same-origin BroadcastChannel,
 * then sends a `samples` message every 20 ms, a `status` line with the test
 * phase, and a `state` message whenever the stand's discretes change (the
 * console's arm state and valves), placed at the exact sample they change on. Nothing here reaches into HotFire, and HotFire has no simulator code.
 */
import { NUM_RAW } from '../shared/channels';
import {
  INGEST_CHANNEL,
  SOURCE_TIMEOUT_MS,
  isProtocolMessage,
  type SourceMessage,
  type StreamMessage,
  type ViewerMessage,
} from '../shared/ingest-protocol';
import { CHANNELS } from '../shared/channels';
import type { StandSnapshot } from '../shared/stand';
import { HotFireSimulator, SEQUENCE_PERIOD_S, type TestMode } from './sim/hotfire';
import type { FaultSpec } from './sim/faults';
import { writeRecording, RECORDING_FORMATS } from './recording';
import { blockMessages } from './stream-chunks';
import { STATE_MS, type PageToWorker, type SimState, type WorkerToPage } from './worker-link';

const RATE = 20_000;
const TICK_MS = 20;
/** Never generate more than this in one go, e.g. after the machine slept. */
const MAX_CATCH_UP_S = 1;

const sim = new HotFireSimulator(RATE, Date.now() & 0xffff);
const streamId = `gm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const bc = new BroadcastChannel(INGEST_CHANNEL);
const post = (m: SourceMessage) => bc.postMessage(m);
const toPage = (m: WorkerToPage, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

const STREAM: StreamMessage = {
  hotfire: 1,
  type: 'stream',
  id: streamId,
  source: 'Game Master',
  sampleRate: RATE,
  units: 'counts',
  channels: CHANNELS.slice(0, NUM_RAW).map((c) => c.tag),
  dtype: 'uint16',
  layout: 'planar',
  pacing: 'live',
};

// ── viewers ─────────────────────────────────────────────────────────────────
const viewers = new Map<string, { seen: number; showing: string | null }>();
let lastAnnounce = -Infinity;
bc.onmessage = (e: MessageEvent) => {
  const m = e.data;
  if (!isProtocolMessage(m) || m.type !== 'viewer') return;
  const v = m as ViewerMessage;
  viewers.set(v.viewerId, { seen: performance.now(), showing: v.showing });
  // A viewer that is not showing us has not heard our stream message (or switched away): announce again, at most once a second.
  if (v.showing !== streamId && performance.now() - lastAnnounce > 1000) announce();
};
function announce() {
  lastAnnounce = performance.now();
  post(STREAM);
  postState(sim.stand.discretes()); // a viewer joining now learns the stand's state from the next sample
}
const postState = (st: StandSnapshot) => post({ hotfire: 1, type: 'state', stream: streamId, stand: st.stand, valves: st.valves });

announce();

// ── real-time loop ──────────────────────────────────────────────────────────
let running = true;
let last = performance.now();
let carry = 0;
let lastStatus = 0;

setInterval(() => {
  const now = performance.now();
  const dt = Math.min(MAX_CATCH_UP_S, (now - last) / 1000);
  last = now;
  if (!running) return;
  carry += dt * RATE;
  const n = Math.floor(carry);
  carry -= n;
  if (n > 0) {
    const t0 = sim.t;
    const counts = sim.generate(n); // channel-major uint32 holding 16-bit counts
    // split at each change of the stand's discretes, so each state message lands on its sample
    for (const m of blockMessages(streamId, counts, n, t0, RATE, sim.stand.takeChanges())) post(m);
  }
  if (now - lastStatus > 100) {
    lastStatus = now;
    const st = sim.status();
    post({ hotfire: 1, type: 'status', stream: streamId, text: st.name, detail: clock() });
  }
}, TICK_MS);

function clock(): string {
  const st = sim.status();
  if (sim.testMode === 'console') return sim.stand.clock(sim.t) || 'operator control';
  return st.held ? `held ${st.tPhase.toFixed(1)} s` : `T+${(sim.t % SEQUENCE_PERIOD_S).toFixed(2)} s`;
}

// ── state for the page ──────────────────────────────────────────────────────
setInterval(() => {
  const now = performance.now();
  for (const [id, v] of viewers) if (now - v.seen > SOURCE_TIMEOUT_MS) viewers.delete(id);
  const st = sim.status();
  const showing = [...viewers.values()].filter((v) => v.showing === streamId).length;
  sim.stand.daqLinked = showing > 0;
  const state: SimState = {
    type: 'state',
    streamId,
    sampleRate: RATE,
    t: sim.t,
    phase: st.name,
    clock: clock(),
    firing: sim.firing,
    running,
    mode: sim.testMode,
    armed: sim.armed,
    faults: sim.faults,
    viewers: viewers.size,
    showing,
    console: sim.stand.snapshot(sim.t),
  };
  toPage(state);
}, STATE_MS);

// ── commands from the page ──────────────────────────────────────────────────
self.onmessage = (e: MessageEvent<PageToWorker>) => {
  const m = e.data;
  switch (m.type) {
    case 'add':
      sim.addFault(m.spec as FaultSpec, 'gm', m.uid);
      break;
    case 'clear':
      sim.clearFault(m.uid);
      break;
    case 'clear-all':
      sim.clearAllFaults();
      break;
    case 'mode':
      sim.setMode(m.mode as TestMode);
      break;
    case 'inject':
      sim.inject(m.anomaly);
      break;
    case 'run':
      running = m.running;
      last = performance.now();
      if (!running) post({ hotfire: 1, type: 'status', stream: streamId, text: 'Simulation paused', detail: clock() });
      break;
    case 'record':
      record(m);
      break;
    case 'console':
      sim.console(m.command);
      break;
  }
};

/**
 * A recording is a separate simulation from t = 0, in the current test mode and
 * with the faults that are live now, so the download does not disturb the run in progress.
 */
function record(m: Extract<PageToWorker, { type: 'record' }>) {
  try {
    const n = Math.round(m.seconds * m.sampleRate);
    if (!(n > 0) || n > 50_000_000 / NUM_RAW) throw new Error('choose a shorter recording or a lower sample rate');
    const rec = new HotFireSimulator(m.sampleRate, Date.now() & 0xffff);
    // the console's stand sits idle until an operator fires it, so record the automatic sequence instead
    const mode = sim.testMode === 'console' ? 'auto' : sim.testMode;
    rec.setMode(mode);
    for (const f of sim.faults) if (f.state !== 'ended') rec.addFault({ kind: f.kind, params: f.params, timing: f.timing }, 'gm');
    const counts = rec.generate(n);
    const bytes = writeRecording(counts, n, m.sampleRate, m.format, m.units);
    const f = RECORDING_FORMATS.find((x) => x.id === m.format)!;
    const name = `hotfire-${mode}-${m.sampleRate / 1000}khz-${m.seconds}s-${m.units}.${f.ext}`;
    toPage({ type: 'recording', name, mime: f.mime, bytes }, [bytes]);
  } catch (e) {
    toPage({ type: 'recording-error', message: e instanceof Error ? e.message : String(e) });
  }
}
