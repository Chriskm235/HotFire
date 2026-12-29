/**
 * Game Master simulation worker: runs an engine spec's simulation (sim/spec-sim.ts: its Lua model and
 * failure symptoms) in real time and streams it to HotFire through the public ingest protocol.
 *
 * To HotFire this is just another data source. It announces a stream (the spec's sample rate, one
 * float32 column per sensor id, engineering units, planar) on the same-origin BroadcastChannel, then
 * sends a `samples` message every 20 ms and a `status` line with the test phase. For a spec the stand's
 * operator console can drive (`simulation.console`) it also sends a `state` message whenever the stand's
 * discretes change (the console's arm state and valves), placed at the exact sample they change on.
 * Nothing here reaches into HotFire, and HotFire has no simulator code.
 *
 * The page sends the spec first ({ type: 'init' }); commands that arrive before the simulation is ready wait.
 */
import { INGEST_CHANNEL, SOURCE_TIMEOUT_MS, isProtocolMessage, type SourceMessage, type StreamMessage, type ViewerMessage } from '../shared/ingest-protocol';
import { sequenceSeconds } from '../shared/spec/simulation';
import type { EngineSpec } from '../shared/spec/types';
import type { StandSnapshot } from '../shared/stand';
import { PRESET_SOURCE, SpecSimulator } from './sim/spec-sim';
import { STATE_LABEL, consoleFor, type StandConsole } from './sim/console';
import { writeRecording, RECORDING_FORMATS } from './recording';
import { blockMessages } from './stream-chunks';
import { STATE_MS, type PageToWorker, type SimState, type WorkerToPage } from './worker-link';

const TICK_MS = 20;
/** Never generate more than this in one go, e.g. after the machine slept. */
const MAX_CATCH_UP_S = 1;
const toPage = (m: WorkerToPage, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

let sim: SpecSimulator | null = null;
let stand: StandConsole | null = null;
let spec: EngineSpec | null = null;
let running = true;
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
    stand = consoleFor(m.spec);
    sim.setDriver(stand);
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
    source: 'Game Master',
    sampleRate: s.sampleRate,
    units: 'eu',
    channels: s.sensors.map((c) => c.id),
    dtype: 'float32',
    layout: 'planar',
    pacing: 'live',
  };
  const postState = (st: StandSnapshot) => post({ hotfire: 1, type: 'state', stream: streamId, stand: st.stand, valves: st.valves });

  // ── viewers ───────────────────────────────────────────────────────────────
  const viewers = new Map<string, { seen: number; showing: string | null }>();
  let lastAnnounce = -Infinity;
  const announce = () => {
    lastAnnounce = performance.now();
    post(STREAM);
    if (stand) postState(stand.discretes()); // a viewer joining now learns the stand's state from the next sample
  };
  bc.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (!isProtocolMessage(m) || m.type !== 'viewer') return;
    const v = m as ViewerMessage;
    viewers.set(v.viewerId, { seen: performance.now(), showing: v.showing });
    // A viewer that is not showing us has not heard our stream message (or switched away): announce again, at most once a second.
    if (v.showing !== streamId && performance.now() - lastAnnounce > 1000) announce();
  };
  announce();

  const period = sequenceSeconds(s.spec.simulation!);
  const underConsole = () => stand !== null && s.testMode === 'console';
  const phaseName = () => {
    if (underConsole()) return `OPERATOR · ${STATE_LABEL[stand!.state]}${stand!.held ? ' · HOLD' : ''}`;
    return s.status().name;
  };
  const clock = () => {
    if (underConsole()) return stand!.clock(s.t) || 'operator control';
    const st = s.status();
    return st.held ? `held ${st.tPhase.toFixed(1)} s` : `T+${(s.t % period).toFixed(2)} s`;
  };

  // ── real-time loop ────────────────────────────────────────────────────────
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
    if (n > 0) {
      const t0 = s.t;
      const values = s.generate(n);
      // split at each change of the stand's discretes, so each state message lands on its sample
      for (const m of blockMessages(streamId, values, s.sensors.length, n, t0, s.sampleRate, stand?.takeChanges() ?? [])) post(m);
    }
    for (const err of s.takeErrors()) toPage({ type: 'sim-error', message: err });
    if (now - lastStatus > 100) {
      lastStatus = now;
      post({ hotfire: 1, type: 'status', stream: streamId, text: phaseName(), detail: clock() });
    }
  }, TICK_MS);

  // ── state for the page ────────────────────────────────────────────────────
  setInterval(() => {
    const now = performance.now();
    for (const [id, v] of viewers) if (now - v.seen > SOURCE_TIMEOUT_MS) viewers.delete(id);
    const showing = [...viewers.values()].filter((v) => v.showing === streamId).length;
    if (stand) stand.daqLinked = showing > 0;
    const faults = s.faults;
    const con = stand?.snapshot(s.t);
    const state: SimState = {
      type: 'state',
      streamId,
      sampleRate: s.sampleRate,
      t: s.t,
      phase: phaseName(),
      clock: clock(),
      firing: underConsole() ? con!.mainValve === 1 : s.status().command > 0.5,
      running,
      mode: s.testMode,
      armed: faults.filter((f) => f.state !== 'ended' && f.source.startsWith(PRESET_SOURCE)).map((f) => f.source.slice(PRESET_SOURCE.length)),
      faults,
      viewers: viewers.size,
      showing,
      console: con,
    };
    toPage(state);
  }, STATE_MS);
}

// ── commands from the page ──────────────────────────────────────────────────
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
      if (m.mode === 'console' && stand && s.testMode !== 'console') stand.takeControl(s.t);
      if (m.mode !== 'console') stand?.releaseControl(s.t);
      s.setMode(m.mode);
      break;
    case 'inject':
      if (s.spec.simulation!.presets?.some((x) => x.id === m.preset)) s.inject(m.preset);
      break;
    case 'run':
      running = m.running;
      break;
    case 'record':
      void record(m);
      break;
    case 'console':
      stand?.command(m.command, s.t);
      break;
  }
}

/**
 * A recording is a separate simulation from t = 0, in the current test mode and with the failures
 * that are live now, so the download does not disturb the run in progress.
 */
async function record(m: Extract<PageToWorker, { type: 'record' }>) {
  try {
    const s = sim!;
    const k = s.sampleRate / m.sampleRate;
    if (!(Number.isInteger(k) && k >= 1)) throw new Error(`the rate must divide ${s.sampleRate} samples per second`);
    const n = Math.round((m.seconds * s.sampleRate) / s.perStep) * s.perStep;
    if (!(n > 0) || (n / k) * s.sensors.length > 50_000_000) throw new Error('choose a shorter recording or a lower rate');
    const made = await SpecSimulator.create(spec!, Date.now() & 0xffff);
    const rec = made.sim!;
    // the console's stand sits idle until an operator fires it, so record the automatic sequence instead
    const mode = s.testMode === 'console' ? 'auto' : s.testMode;
    rec.setMode(mode);
    for (const f of s.faults) if (f.state !== 'ended') rec.addFault(f.kind, f.params, f.timing);
    const full = rec.generate(n);
    rec.close();
    const kept = Math.floor(n / k);
    const values = k === 1 ? full : new Float32Array(s.sensors.length * kept);
    if (k > 1) for (let c = 0; c < s.sensors.length; c++) for (let i = 0; i < kept; i++) values[c * kept + i] = full[c * n + i * k];
    const bytes = writeRecording(values, kept, m.sampleRate, m.format, m.units, s.sensors);
    const f = RECORDING_FORMATS.find((x) => x.id === m.format)!;
    const name = `${s.spec.id}-${mode}-${m.sampleRate / 1000}khz-${m.seconds}s-${m.units}.${f.ext}`;
    toPage({ type: 'recording', name, mime: f.mime, bytes }, [bytes]);
  } catch (e) {
    toPage({ type: 'recording-error', message: e instanceof Error ? e.message : String(e) });
  }
}
