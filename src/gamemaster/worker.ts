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
 * Asked to (`publish`), it also sends every message to a relay server over a WebSocket (server-link.ts), for
 * HotFire viewers in other browsers or on other machines; their heartbeats come back the same way.
 *
 * The engine starts off: nothing is streamed until the page sends { type: 'power', on: true }. Each start
 * is a new stream from t = 0; turning it off ends the stream and readies a fresh simulation for the next.
 *
 * The page sends the spec first ({ type: 'init' }); commands that arrive before the simulation is ready wait.
 *
 * It runs as a SharedWorker where the browser has them: every Game Master page of the same spec (the
 * compact console's popup, a full Game Master tab) then drives the one simulation, and a test keeps
 * running while the popup expands into a tab. Each page says 'bye' as it goes; when the last one has,
 * the stream ends. Where there are no SharedWorkers it is an ordinary worker of its one page.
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
import { ServerLink, type LinkStatus } from './server-link';

const TICK_MS = 20;
/** Never generate more than this in one go, e.g. after the machine slept. */
const MAX_CATCH_UP_S = 1;
/** The pages connected to a SharedWorker; empty for an ordinary worker, which has just its own page. */
const ports = new Set<MessagePort>();
const shared = 'SharedWorkerGlobalScope' in self;
/** To one page (a recording, for the page that asked), or to every page. */
const toPage = (m: WorkerToPage, transfer: Transferable[] = [], to?: MessagePort) => {
  if (!shared) (self as unknown as Worker).postMessage(m, transfer);
  else if (to) to.postMessage(m, transfer);
  else for (const port of ports) port.postMessage(m, transfer);
};

let sim: SpecSimulator | null = null;
let stand: StandConsole | null = null;
let spec: EngineSpec | null = null;
/** SHA-256 of the spec as the page sent it, so a recording can be traced to the exact version. */
let specHash: string | null = null;
const sha256Hex = async (text: string) => {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
};
let running = true;
/** The stream while the engine is on; null while it is off, when nothing is sent. */
let streamId: string | null = null;
/** The test mode, kept across a stop so the next start runs the same way. */
let mode = 'auto';
const pending: { m: PageToWorker; from?: MessagePort }[] = [];

/** A fresh simulation from t = 0, in the current test mode. */
async function makeSim(): Promise<boolean> {
  const made = await SpecSimulator.create(spec!, Date.now() & 0xffff);
  if (!made.sim) {
    toPage({ type: 'sim-error', message: made.errors.join('\n') });
    return false;
  }
  sim = made.sim;
  stand = consoleFor(spec!);
  sim.setDriver(stand);
  applyMode(mode);
  return true;
}

type FromPage = PageToWorker | { type: 'init'; spec: EngineSpec } | { type: 'bye' };
async function onPage(m: FromPage, from?: MessagePort) {
  if (m.type === 'bye') {
    if (from) ports.delete(from);
    // the last page has gone: end the stream now rather than let the viewers time it out
    if (!ports.size && streamId) {
      post({ hotfire: 1, type: 'end', stream: streamId, reason: 'Game Master closed' });
      streamId = null;
    }
    if (!ports.size) {
      link?.close();
      link = null;
    }
    return;
  }
  if (m.type === 'init') {
    if (spec) return; // another page of a running SharedWorker: it hears the state like the others
    spec = m.spec;
    specHash = await sha256Hex(JSON.stringify(spec));
    if (!(await makeSim())) return;
    loop();
    drain();
    return;
  }
  if (!sim) pending.push({ m, from });
  else handle(m, from);
}
if (shared) {
  (self as unknown as { onconnect: (e: MessageEvent) => void }).onconnect = (e) => {
    const port = e.ports[0];
    ports.add(port);
    port.onmessage = (ev: MessageEvent<FromPage>) => void onPage(ev.data, port);
  };
} else self.onmessage = (e: MessageEvent<FromPage>) => void onPage(e.data);
const drain = () => {
  while (sim && pending.length) {
    const { m, from } = pending.shift()!;
    handle(m, from);
  }
};

const bc = new BroadcastChannel(INGEST_CHANNEL);
/** Publishing to a relay server as well, if the page asked for it (server-link.ts). */
let link: ServerLink | null = null;
/** Why the last relay URL could not be used, if it could not. */
let linkError: LinkStatus | null = null;
const post = (m: SourceMessage) => {
  bc.postMessage(m);
  link?.send(m);
};
/** Set by loop(): hear a viewer's heartbeat (from this browser or through the relay), and announce the stream again. */
let hearViewer: (v: ViewerMessage) => void = () => {};
let reannounce: () => void = () => {};

function loop() {
  const streamMessage = (s: SpecSimulator, id: string): StreamMessage => ({
    hotfire: 1,
    type: 'stream',
    id,
    source: 'Game Master',
    sampleRate: s.sampleRate,
    units: 'eu',
    channels: s.sensors.map((c) => c.id),
    dtype: 'float32',
    layout: 'planar',
    pacing: 'live',
    // for a recorder: which spec (and exact version) made this run, and which channel is the firing command
    spec: { id: s.spec.id, name: s.spec.name, ...(specHash ? { hash: specHash } : {}) },
    ...(s.spec.roles.firingCommand && s.sensors.some((c) => c.id === s.spec.roles.firingCommand) ? { firing: s.spec.roles.firingCommand } : {}),
  });
  const postState = (st: StandSnapshot) => streamId && post({ hotfire: 1, type: 'state', stream: streamId, stand: st.stand, valves: st.valves });

  // ── viewers ───────────────────────────────────────────────────────────────
  const viewers = new Map<string, { seen: number; showing: string | null }>();
  let lastAnnounce = -Infinity;
  const announce = () => {
    if (!streamId || !sim) return;
    lastAnnounce = performance.now();
    post(streamMessage(sim, streamId));
    if (stand) postState(stand.discretes()); // a viewer joining now learns the stand's state from the next sample
  };
  // A viewer in this browser and the same viewer through the relay send the same id, so it counts once.
  hearViewer = (v: ViewerMessage) => {
    viewers.set(v.viewerId, { seen: performance.now(), showing: v.showing });
    // A viewer that is not showing us has not heard our stream message (or switched away): announce again, at most once a second.
    if (streamId && v.showing !== streamId && performance.now() - lastAnnounce > 1000) announce();
  };
  reannounce = announce;
  bc.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (isProtocolMessage(m) && m.type === 'viewer') hearViewer(m as ViewerMessage);
  };
  onPower = (on) => {
    if (on && !streamId) {
      streamId = `gm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      running = true;
      last = performance.now();
      carry = 0;
      announce();
    } else if (!on && streamId) {
      post({ hotfire: 1, type: 'end', stream: streamId, reason: 'Engine off' });
      streamId = null;
      // the next start is a new run from t = 0; commands wait until it is ready
      const old = sim;
      sim = null;
      void makeSim().then((ok) => {
        if (ok) old?.close();
        else sim = old;
        drain();
      });
    }
  };

  const period = sequenceSeconds(spec!.simulation!);
  const underConsole = () => stand !== null && sim!.testMode === 'console';
  const phaseName = () => {
    if (!streamId) return 'ENGINE OFF';
    if (underConsole()) return `OPERATOR · ${STATE_LABEL[stand!.state]}${stand!.held ? ' · HOLD' : ''}`;
    return sim!.status().name;
  };
  const clock = () => {
    if (!streamId) return '';
    if (underConsole()) return stand!.clock(sim!.t) || 'operator control';
    const st = sim!.status();
    return st.held ? `held ${st.tPhase.toFixed(1)} s` : `T+${(sim!.t % period).toFixed(2)} s`;
  };

  // ── real-time loop ────────────────────────────────────────────────────────
  let lastStatus = 0;
  setInterval(() => {
    const now = performance.now();
    const dt = Math.min(MAX_CATCH_UP_S, (now - last) / 1000);
    last = now;
    const s = sim;
    if (!running || !streamId || !s) return;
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
    const s = sim;
    if (!s) return;
    const now = performance.now();
    for (const [id, v] of viewers) if (now - v.seen > SOURCE_TIMEOUT_MS) viewers.delete(id);
    const showing = streamId ? [...viewers.values()].filter((v) => v.showing === streamId).length : 0;
    if (stand) stand.daqLinked = showing > 0;
    const faults = s.faults;
    const con = stand?.snapshot(s.t);
    const state: SimState = {
      type: 'state',
      streamId,
      on: streamId !== null,
      sampleRate: s.sampleRate,
      t: s.t,
      phase: phaseName(),
      clock: clock(),
      firing: !streamId ? false : underConsole() ? con!.mainValve === 1 : s.status().command > 0.5,
      running,
      mode: s.testMode,
      armed: faults.filter((f) => f.state !== 'ended' && f.source.startsWith(PRESET_SOURCE)).map((f) => f.source.slice(PRESET_SOURCE.length)),
      faults,
      viewers: viewers.size,
      showing,
      console: con,
      pages: shared ? ports.size : 1,
      server: link ? link.status() : linkError,
    };
    toPage(state);
  }, STATE_MS);
}

/** Set by loop(): turn the engine on (a new stream) or off (end it). */
let onPower: (on: boolean) => void = () => {};
let last = performance.now();
let carry = 0;

function applyMode(next: string) {
  const s = sim!;
  if (next === 'console' && stand && s.testMode !== 'console') stand.takeControl(s.t);
  if (next !== 'console') stand?.releaseControl(s.t);
  s.setMode(next);
  mode = next;
}

// ── commands from the page ──────────────────────────────────────────────────
function handle(m: PageToWorker, from?: MessagePort) {
  const s = sim!;
  switch (m.type) {
    case 'power':
      onPower(m.on);
      break;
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
      applyMode(m.mode);
      break;
    case 'inject':
      if (s.spec.simulation!.presets?.some((x) => x.id === m.preset)) s.inject(m.preset);
      break;
    case 'run':
      running = m.running;
      break;
    case 'record':
      void record(m, from);
      break;
    case 'publish':
      link?.close();
      link = null;
      linkError = null;
      if (m.url) {
        try {
          link = new ServerLink(m.url, { onOpen: () => reannounce(), onViewer: (v) => hearViewer(v) });
        } catch (e) {
          linkError = { url: m.url, state: 'closed', error: e instanceof Error ? e.message : String(e), sent: 0 };
        }
      }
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
async function record(m: Extract<PageToWorker, { type: 'record' }>, from?: MessagePort) {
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
    toPage({ type: 'recording', name, mime: f.mime, bytes }, [bytes], from);
  } catch (e) {
    toPage({ type: 'recording-error', message: e instanceof Error ? e.message : String(e) }, [], from);
  }
}
