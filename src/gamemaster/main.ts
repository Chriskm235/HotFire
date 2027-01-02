/**
 * Game Master: generates simulated hot-fire data for testing HotFire.
 *
 * The simulator runs in a worker that streams to every open HotFire viewer through the
 * public ingest protocol, like any other data source. It simulates the engine spec HotFire
 * runs (the same one, from this browser's storage or ?engine=) from the spec's `simulation`
 * section: its Lua model and its failures' symptom scripts. A spec without one gets the
 * example biprop instead. A spec the stand's controller can drive (`simulation.console`)
 * also gets the "Operator console" tab (console-ui.ts). This page controls it: test mode,
 * the failure library, the spec's one-click presets, recordings to download. It renders
 * the state the worker reports back.
 *
 * The engine starts off: nothing streams until Start (or ?start). gamemaster.html#mini shows the
 * compact operator console instead (mini-console.ts), the tab HotFire opens to start a test.
 */
import { BIPROP } from '../shared/channels';
import { loadActiveSpec } from '../shared/spec/active-spec';
import { channelOptions, describeTiming, sequenceSeconds, timingOf } from '../shared/spec/simulation';
import { FAILURE_CATEGORIES, type FaultTiming } from '../shared/spec/types';
import { INGEST_CHANNEL, RELAY_PORT, RELAY_PUBLISH_PATH } from '../shared/ingest-protocol';
import { CONSOLE_WINDOW, GM_WINDOW, VIEWER_WINDOW } from '../shared/windows';
import { RECORDING_FORMATS, type RecordingFormat, type RecordingUnits } from './recording';
import { STATE_MS, type PageToWorker, type ParamValue, type SimState, type WorkerToPage } from './worker-link';
import { initConsole } from './console-ui';
import { initMini } from './mini-console';
import { help, installHelp } from '../shared/help';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ── which engine: the spec HotFire runs, if it can be simulated ─────────────
const activeSpec = loadActiveSpec();
const spec = activeSpec.set.spec.simulation ? activeSpec.set.spec : BIPROP.spec;
const sim0 = spec.simulation!;
/** The stand's operator console can drive this engine. */
const hasConsole = !!sim0.console;

/** A knob on a failure card. */
type ParamDef =
  | { key: string; label: string; type: 'number'; min: number; max: number; step: number; unit: string; default: number }
  | { key: string; label: string; type: 'choice'; options: Array<{ value: string; label: string }>; default: string };

/** A failure this page offers: one of the spec's failure modes that has symptoms. */
interface Entry {
  kind: string;
  category: string;
  name: string;
  summary: string;
  clues: string;
  params: ParamDef[];
  timing: FaultTiming;
}
type Snapshot = SimState['faults'][number];
const sensorLabel = (id: string) => {
  const c = spec.sensors.find((x) => x.id === id);
  return c ? `${c.tag} · ${c.name}` : id;
};
const CATALOGUE: Entry[] = (spec.failures?.modes ?? [])
  .filter((m) => m.symptoms)
  .map((m) => ({
    kind: m.id,
    category: m.category ?? 'Other',
    name: m.name,
    summary: m.summary,
    clues: m.symptoms!.clues,
    // a sensor knob is a choice of the sensors it offers
    params: (m.symptoms!.params ?? []).map((p): ParamDef =>
      p.type === 'channel'
        ? { key: p.key, label: p.label, type: 'choice', default: p.default, options: channelOptions(p, spec.sensors.map((x) => x.id), spec.roles.firingCommand).map((id) => ({ value: id, label: sensorLabel(id) })) }
        : p,
    ),
    timing: timingOf(m),
  }));
const CATS: readonly string[] = FAILURE_CATEGORIES.filter((c) => CATALOGUE.some((e) => e.category === c));
const BY_KIND = new Map(CATALOGUE.map((e) => [e.kind, e]));
/** Test modes: hold any phase the sequence allows. */
const HOLDS = sim0.phases.filter((p) => p.hold !== false).map((p) => ({ id: p.id, label: p.label ?? p.name }));

/** One-line summary of a fault's settings, e.g. "TC-WALL · Full scale (thermocouple burn-out)". */
function describeParams(f: Snapshot): string {
  const def = BY_KIND.get(f.kind);
  if (!def) return '';
  return def.params
    .map((p) => {
      const v = f.params[p.key] ?? p.default;
      if (p.type === 'choice') {
        const o = p.options.find((q) => q.value === String(v));
        // a sensor is named by its tag
        return p.key === 'channel' ? (o?.label.split(' · ')[0] ?? String(v)) : (o?.label ?? String(v));
      }
      return `${p.label.toLowerCase()} ${v} ${p.unit}`;
    })
    .join(' · ');
}

/** A short hash of the spec, so the pages of one spec share a simulation and a changed spec gets its own. */
const specHash = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};
// Every Game Master page of this spec (the console's popup, a full tab) drives one SharedWorker, so the
// popup can expand into a tab without stopping the test; where there are none, each page has its own.
const sharedWorker =
  typeof SharedWorker !== 'undefined'
    ? new SharedWorker(new URL('./worker.ts', import.meta.url), { type: 'module', name: `game-master · ${spec.id} · ${specHash(JSON.stringify(spec))}` })
    : null;
const ownWorker = sharedWorker ? null : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'game-master-simulator' });
const worker: MessagePort | Worker = sharedWorker ? sharedWorker.port : ownWorker!;
worker.postMessage({ type: 'init', spec });
const send = (m: PageToWorker) => worker.postMessage(m);
const newUid = () => `gm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// ── simulator state, as the worker reports it ───────────────────────────────
let sim: SimState | null = null;
worker.onmessage = (e: MessageEvent<WorkerToPage>) => {
  const m = e.data;
  if (m.type === 'state') {
    sim = m;
    consoleOnFirstState();
    publishOnFirstState();
    closeWhenTakenOver();
    renderStatus();
    renderServer();
    renderFaults();
    operatorConsole.render(m);
    mini.render(m);
  } else if (m.type === 'recording') {
    const url = URL.createObjectURL(new Blob([m.bytes], { type: m.mime }));
    const a = Object.assign(document.createElement('a'), { href: url, download: m.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    recordBtn.disabled = false;
    $('gm-rec-msg').textContent = `Saved ${m.name} (${(m.bytes.byteLength / 1e6).toFixed(1)} MB).`;
  } else if (m.type === 'recording-error') {
    recordBtn.disabled = false;
    $('gm-rec-msg').textContent = `Could not record: ${m.message}`;
  } else if (m.type === 'sim-error') {
    const note = $('gm-spec-note');
    note.hidden = false;
    note.textContent = `${spec.name}: the simulation's Lua failed. ${m.message}`;
  }
};
(sharedWorker ?? ownWorker!).onerror = (e) => {
  $('gm-link-text').textContent = `Simulator stopped: ${e instanceof ErrorEvent ? e.message : 'it could not start'}`;
};
// If this page goes away, tell the viewers the stream has ended rather than letting it time out.
// A shared simulation ends its stream when its last page has gone.
addEventListener('pagehide', () => {
  if (sharedWorker) sharedWorker.port.postMessage({ type: 'bye' });
  else if (sim?.streamId) new BroadcastChannel(INGEST_CHANNEL).postMessage({ hotfire: 1, type: 'end', stream: sim.streamId, reason: 'Game Master closed' });
});

// an ordinary tab, so it can share a window with this one; HotFire keeps taking data while its tab is hidden
// a spec chosen by ?engine= is passed on, so the viewer runs the same engine
const viewerUrl = activeSpec.origin === 'url' ? `./index.html?engine=${encodeURIComponent(spec.id)}` : './index.html';
/** The HotFire window that opened this one (its "Start a test"), if it is still open. */
const openerViewer = (): Window | null => {
  try {
    const w = window.opener as Window | null;
    return w && !w.closed && !w.location.pathname.endsWith('/gamemaster.html') ? w : null;
  } catch {
    return null; // another origin
  }
};
/** A window just opened by name, not yet anywhere. */
const blank = (w: Window) => {
  try {
    return w.location.href === 'about:blank';
  } catch {
    return false; // another origin
  }
};
const openViewer = () => {
  // HotFire names its tab, so this finds it even when another window opened this one
  const w = openerViewer() ?? window.open('', VIEWER_WINDOW);
  if (!w) return;
  if (blank(w)) w.location.href = viewerUrl;
  w.focus();
};
/** This page is the compact console's popup. */
const inPopup = () => window.name === CONSOLE_WINDOW;
/** A popup that has opened the full Game Master closes once that tab shares its simulation. */
let expandedAt = 0;
const closeWhenTakenOver = () => {
  if (!expandedAt) return;
  if (!sharedWorker || (sim && sim.pages > 1) || performance.now() - expandedAt > 5000) {
    expandedAt = 0;
    window.close();
  }
};
/** From the popup: the full Game Master in an ordinary tab, on the view the test needs. */
const expand = () => {
  const q = new URLSearchParams(location.search);
  q.delete('start');
  q.delete('mode'); // the test in progress keeps its mode
  const hash = sim?.mode === 'console' ? '#console' : '#faults';
  const w = window.open('', GM_WINDOW);
  if (!w) return;
  if (blank(w)) w.location.href = `./gamemaster.html${q.size ? `?${q}` : ''}${hash}`;
  else w.location.hash = hash.slice(1);
  w.focus();
  expandedAt = performance.now();
  closeWhenTakenOver();
};
installHelp();
$('gm-sub').textContent = `Simulating ${spec.name}`;
if (spec !== activeSpec.set.spec) {
  const note = $('gm-spec-note');
  note.hidden = false;
  note.textContent = `${activeSpec.set.spec.name} has no simulation: simulating the example biprop instead.`;
}
// the spec's one-click presets, beside the test mode
const presetBar = document.querySelector<HTMLElement>('.seg[aria-label="Quick anomalies"]')!;
presetBar.innerHTML = (sim0.presets ?? []).map((p) => `<button type="button" data-preset="${esc(p.id)}"${p.title ? ` title="${esc(p.title)}"` : ''}>${esc(p.label)}</button>`).join('');
presetBar.hidden = !sim0.presets?.length;
$('tab-console').hidden = !hasConsole;
$('gm-about-sim').textContent = `The Game Master is a data source for HotFire, separate from it. A worker thread runs the engine spec's own Lua model of ${spec.name} in real time: ${spec.sensors.length} channels in engineering units at ${(sim0.sampleRate / 1000).toLocaleString('en')} kHz, the model stepped ${(sim0.modelRate ?? 1000).toLocaleString('en')} times a second and the samples between filled in with its noise, tones and resonances. It streams them to every HotFire viewer in this browser over a BroadcastChannel, using HotFire's public ingest protocol, the same one a real DAQ gateway would use.`;
$('gm-about-faults').textContent = "Each failure here is one of the spec's failure modes, with Lua symptom scripts that change the engine's physics or what a sensor reports. HotFire's detector runs the same spec's rules, which never see the simulation: it sees only the data.";
$('gm-open-viewer').addEventListener('click', openViewer);
$('gm-banner-open').addEventListener('click', openViewer);

const modeSelect = $<HTMLSelectElement>('gm-mode');
modeSelect.innerHTML =
  '<option value="auto">Full sequence (loop)</option>' +
  HOLDS.map((p) => `<option value="${p.id}">Hold: ${esc(p.label)}</option>`).join('') +
  (hasConsole ? '<option value="console">Operator console</option>' : '');
const setMode = (mode: string) => {
  send({ type: 'mode', mode });
  if (mode === 'console') showTab('console');
};
modeSelect.addEventListener('change', () => setMode(modeSelect.value));

// ── tabs: failure injection | operator console ──────────────────────────────
type Tab = 'faults' | 'console';
const tabs: Tab[] = ['faults', 'console'];
function showTab(tab: Tab, focus = false) {
  if (!hasConsole && tab === 'console') return;
  for (const t of tabs) {
    const on = t === tab;
    const b = $(`tab-${t}`);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    $(`gm-tab-${t}`).hidden = !on;
    if (on && focus) b.focus();
  }
  // the compact view keeps its #mini
  if (!document.body.classList.contains('mini')) history.replaceState(null, '', tab === 'console' ? '#console' : location.pathname + location.search);
}
for (const t of tabs) $(`tab-${t}`).addEventListener('click', () => showTab(t));
$('gm-tab-faults').previousElementSibling!.addEventListener('keydown', (e) => {
  const k = (e as KeyboardEvent).key;
  if (k !== 'ArrowLeft' && k !== 'ArrowRight') return;
  const cur = tabs.findIndex((t) => $(`tab-${t}`).getAttribute('aria-selected') === 'true');
  showTab(tabs[(cur + (k === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length], true);
});
// ── views: the full Game Master, or the compact operator console (#mini) ────
function showView(mini: boolean) {
  document.body.classList.toggle('mini', mini);
  $('gm-mini').hidden = !mini;
  document.title = mini ? `Operator console · ${spec.name}` : 'Game Master · simulated hot-fire data for HotFire';
  // the compact console starts the stand under the operator, unless a test is already running
  wantConsole = mini && hasConsole && !startMode;
  consoleOnFirstState();
}
/** Set by the compact view: hand the stand to the operator, once the (perhaps shared) simulation has said what it is doing. */
let wantConsole = false;
function consoleOnFirstState() {
  if (!wantConsole || !sim) return;
  wantConsole = false;
  if (!sim.on && sim.mode === 'auto') setMode('console');
}
const fromHash = () => {
  if (location.hash === '#mini') return showView(true);
  showView(false);
  if (location.hash === '#console') showTab('console');
  else if (location.hash === '#faults') showTab('faults');
};
// HotFire's links set #console, #mini or #faults on an already-open Game Master
addEventListener('hashchange', fromHash);
const operatorConsole = initConsole(spec, (command) => send({ type: 'console', command }), setMode);
const mini = initMini({
  engine: spec.name,
  hasConsole,
  power: (on) => send({ type: 'power', on }),
  setMode,
  command: (command) => send({ type: 'console', command }),
  openViewer: () => openViewer(),
  full: () => {
    if (inPopup()) return expand();
    showView(false);
    showTab(sim?.mode === 'console' ? 'console' : 'faults');
  },
});
// ?mode=burn (or prefire, coast, pulse, purge) starts with the stand held in that phase; ?mode=console hands it to the operator console.
const startMode = new URLSearchParams(location.search).get('mode');
if (startMode && ((hasConsole && startMode === 'console') || HOLDS.some((p) => p.id === startMode))) {
  setMode(startMode);
  modeSelect.value = startMode;
}
// ?start turns the engine on at once (links and screenshots); otherwise it waits for Start
if (new URLSearchParams(location.search).has('start')) send({ type: 'power', on: true });
fromHash();
$('gm-power').addEventListener('click', () => send({ type: 'power', on: !sim?.on }));

// ── relay server: publish the stream to it as well (server-link.ts) ─────────
const RELAY_URL_KEY = 'hotfire.gm.relay.url';
const RELAY_ON_KEY = 'hotfire.gm.relay.on';
const serverUrl = $<HTMLInputElement>('gm-server-url');
const serverBtn = $<HTMLButtonElement>('gm-server-go');
serverUrl.placeholder = `ws://localhost:${RELAY_PORT}${RELAY_PUBLISH_PATH}`;
serverUrl.value = localStorage.getItem(RELAY_URL_KEY) ?? serverUrl.placeholder;
// ?publish=ws://… publishes from the start (links and scripted checks)
const publishParam = new URLSearchParams(location.search).get('publish');
if (publishParam) serverUrl.value = publishParam;
let wantPublish = !!publishParam || localStorage.getItem(RELAY_ON_KEY) === '1';
/** Once the (perhaps shared) simulation has said whether it is publishing already: start, if this page wants it. */
function publishOnFirstState() {
  if (!wantPublish || !sim) return;
  wantPublish = false;
  if (!sim.server) send({ type: 'publish', url: serverUrl.value.trim() });
}
serverBtn.addEventListener('click', () => {
  if (sim?.server) {
    send({ type: 'publish', url: null });
    localStorage.setItem(RELAY_ON_KEY, '0');
    return;
  }
  const url = serverUrl.value.trim() || serverUrl.placeholder;
  localStorage.setItem(RELAY_URL_KEY, url);
  localStorage.setItem(RELAY_ON_KEY, '1');
  send({ type: 'publish', url });
});
function renderServer() {
  const s = sim?.server ?? null;
  serverBtn.textContent = s ? 'Stop' : 'Publish';
  serverBtn.classList.toggle('on', s?.state === 'open');
  serverUrl.disabled = !!s;
  const msg = $('gm-server-msg');
  msg.textContent = !s ? 'Off' : s.state === 'open' ? `Publishing to ${s.url}` : s.error ? `⚠ ${s.error}` : 'Connecting…';
  msg.classList.toggle('err', !!s?.error && s.state !== 'open');
}

const runBtn = $<HTMLButtonElement>('gm-run');
runBtn.addEventListener('click', () => send({ type: 'run', running: !(sim?.running ?? true) }));
const quickUpdaters = [...presetBar.querySelectorAll<HTMLButtonElement>('button[data-preset]')].map((b) => {
  const preset = b.dataset.preset!;
  b.addEventListener('click', () => send({ type: 'inject', preset }));
  return () => b.classList.toggle('armed', sim?.armed.includes(preset) ?? false);
});

function renderStatus() {
  if (!sim) return;
  const linked = sim.viewers > 0;
  $('gm-link').classList.toggle('linked', linked && sim.on && sim.running);
  $('gm-link').classList.toggle('firing', sim.firing && sim.running);
  $('gm-banner').hidden = linked;
  $('gm-link-text').textContent = !sim.on || sim.running ? sim.phase : `PAUSED · ${sim.phase}`;
  const pw = $('gm-power');
  pw.textContent = sim.on ? 'Stop' : 'Start';
  pw.classList.toggle('on', sim.on);
  pw.title = sim.on ? 'Stop the engine: end the stream; the next start is a new run from t = 0' : 'Start the engine: the simulator streams to HotFire until you stop it';
  runBtn.disabled = !sim.on;
  $('gm-link-time').textContent = sim.clock;
  $('gm-viewers').textContent =
    sim.viewers === 0 ? 'No HotFire viewer' : `Streaming to ${sim.showing} of ${sim.viewers} HotFire viewer${sim.viewers === 1 ? '' : 's'}`;
  $('gm-viewers').classList.toggle('on', sim.showing > 0);
  runBtn.textContent = sim.running ? 'Pause' : 'Resume';
  runBtn.setAttribute('aria-pressed', String(!sim.running));
  if (document.activeElement !== modeSelect) {
    modeSelect.value = sim.mode;
    modeSelect.classList.toggle('held', sim.mode !== 'auto');
    // the operator console owns the stand while it is armed or firing: the mode can change only when it is SAFE
    modeSelect.disabled = !!sim.console?.inControl && !['safe', 'abort'].includes(sim.console.state);
  }
  quickUpdaters.forEach((u) => u());
}

// ── recordings ──────────────────────────────────────────────────────────────
const recFormat = $<HTMLSelectElement>('gm-rec-format');
recFormat.innerHTML = RECORDING_FORMATS.map((f) => `<option value="${f.id}">${f.label}</option>`).join('');
const recUnits = $<HTMLSelectElement>('gm-rec-units');
const recordBtn = $<HTMLButtonElement>('gm-rec-go');
recFormat.addEventListener('change', () => {
  // WAV cannot say its values are counts
  const wav = recFormat.value === 'wav';
  recUnits.disabled = wav;
  if (wav) recUnits.value = 'eu';
});
{
  // the simulation's rate and the round rates that divide it (every k-th sample), the default near 5 kHz
  const full = sim0.sampleRate;
  const rates = [full, ...[100_000, 50_000, 20_000, 10_000, 5000, 2000, 1000].filter((r) => r < full && full % r === 0)];
  const pick = rates.reduce((a, r) => (Math.abs(Math.log(r / 5000)) < Math.abs(Math.log(a / 5000)) ? r : a), full);
  $<HTMLSelectElement>('gm-rec-rate').innerHTML = rates.map((r) => `<option value="${r}"${r === pick ? ' selected' : ''}>${(r / 1000).toLocaleString('en')} kHz</option>`).join('');
  const seq = sequenceSeconds(sim0);
  $<HTMLSelectElement>('gm-rec-seconds').innerHTML = [5, seq, 30].filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b).map((v) => `<option value="${v}"${v === seq ? ' selected' : ''}>${v} s${v === seq ? ' (one sequence)' : ''}</option>`).join('');
}
recordBtn.addEventListener('click', () => {
  recordBtn.disabled = true;
  $('gm-rec-msg').textContent = 'Simulating…';
  send({
    type: 'record',
    format: recFormat.value as RecordingFormat,
    units: recUnits.value as RecordingUnits,
    seconds: Number($<HTMLSelectElement>('gm-rec-seconds').value),
    sampleRate: Number($<HTMLSelectElement>('gm-rec-rate').value),
  });
});

// ── fault library ───────────────────────────────────────────────────────────
interface FaultSpec {
  kind: string;
  params: Record<string, ParamValue>;
  timing: FaultTiming;
}
interface Card {
  def: Entry;
  root: HTMLElement;
  read: () => FaultSpec;
}
const cards: Card[] = [];

function paramControl(p: ParamDef, id: string): string {
  if (p.type === 'choice') {
    return `<label for="${id}">${esc(p.label)}</label><select id="${id}" data-key="${p.key}">${p.options
      .map((o) => `<option value="${esc(o.value)}"${o.value === p.default ? ' selected' : ''}>${esc(o.label)}</option>`)
      .join('')}</select>`;
  }
  const attrs = `min="${p.min}" max="${p.max}" step="${p.step}" value="${p.default}"`;
  return `<label for="${id}">${esc(p.label)}</label><div class="range-row"><input type="range" ${attrs} aria-label="${esc(p.label)} slider" data-pair="${id}"><input type="number" id="${id}" ${attrs} data-key="${p.key}"><span class="unit">${esc(p.unit)}</span></div>`;
}

function timingControls(t: FaultTiming, id: string): string {
  const ends = t.endAtShutdown ? 'shutdown' : t.durationS > 0 ? 'after' : 'cleared';
  return `
    <div class="sub-h">Timing</div>
    <label for="${id}-start">Starts</label>
    <select id="${id}-start" data-t="start">
      <option value="now"${t.start !== 'next-ignition' ? ' selected' : ''}>Immediately</option>
      <option value="next-ignition"${t.start === 'next-ignition' ? ' selected' : ''}>At the next ignition</option>
    </select>
    <label for="${id}-delay">Delay</label>
    <div class="inline-row"><input type="number" id="${id}-delay" data-t="delayS" min="0" max="120" step="0.5" value="${t.delayS}"><span class="unit muted">s</span>${help('Seconds before the start condition is checked.')}</div>
    <label for="${id}-ramp">Onset</label>
    <div class="inline-row"><input type="number" id="${id}-ramp" data-t="rampS" min="0" max="60" step="0.1" value="${t.rampS}"><span class="unit muted">s</span>${help('Seconds to reach full strength (0 = sudden).')}</div>
    <label for="${id}-ends">Ends</label>
    <div class="inline-row">
      <select id="${id}-ends" data-t="ends">
        <option value="cleared"${ends === 'cleared' ? ' selected' : ''}>When cleared</option>
        <option value="after"${ends === 'after' ? ' selected' : ''}>After</option>
        <option value="shutdown"${ends === 'shutdown' ? ' selected' : ''}>At engine shutdown</option>
      </select>
      <input type="number" data-t="durationS" min="0.1" max="600" step="0.5" value="${t.durationS || 5}" aria-label="Duration in seconds" ${ends === 'after' ? '' : 'hidden'}>
      <span class="unit muted" data-dur-unit ${ends === 'after' ? '' : 'hidden'}>s</span>
    </div>`;
}

function buildCard(def: Entry): Card {
  const root = document.createElement('article');
  root.className = 'fault-card';
  root.dataset.kind = def.kind;
  const id = `f-${def.kind}`;
  root.innerHTML = `
    <div class="fc-head"><h3>${esc(def.name)}</h3>${help(`${esc(def.summary)}<br><br><b>The operator should see:</b> ${esc(def.clues)}`)}<span class="fc-live" hidden></span><button type="button" class="primary">Inject</button></div>
    <details>
      <summary>Customise</summary>
      <div class="fc-form">${def.params.map((p) => paramControl(p, `${id}-${p.key}`)).join('')}${timingControls(def.timing, id)}</div>
    </details>`;

  // keep each slider and its number box in step
  root.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach((r) => {
    const box = root.querySelector<HTMLInputElement>(`#${r.dataset.pair}`)!;
    r.addEventListener('input', () => (box.value = r.value));
    box.addEventListener('input', () => (r.value = box.value));
  });
  const ends = root.querySelector<HTMLSelectElement>('[data-t="ends"]')!;
  ends.addEventListener('change', () => {
    root.querySelector<HTMLElement>('[data-t="durationS"]')!.hidden = ends.value !== 'after';
    root.querySelector<HTMLElement>('[data-dur-unit]')!.hidden = ends.value !== 'after';
  });

  const read = (): FaultSpec => {
    const params: Record<string, ParamValue> = {};
    for (const p of def.params) {
      const el = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-key="${p.key}"]`)!;
      if (p.type === 'number') {
        const v = Number(el.value);
        params[p.key] = Number.isFinite(v) ? Math.min(p.max, Math.max(p.min, v)) : p.default;
      } else params[p.key] = el.value;
    }
    const tv = (k: string) => root.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-t="${k}"]`)!.value;
    const nonNeg = (k: string) => Math.max(0, Number(tv(k)) || 0);
    const timing: FaultTiming = {
      start: tv('start') === 'next-ignition' ? 'next-ignition' : 'now',
      delayS: nonNeg('delayS'),
      rampS: nonNeg('rampS'),
      durationS: tv('ends') === 'after' ? Math.max(0.1, nonNeg('durationS')) : 0,
      endAtShutdown: tv('ends') === 'shutdown',
    };
    return { kind: def.kind, params, timing };
  };

  const btn = root.querySelector<HTMLButtonElement>('button.primary')!;
  btn.addEventListener('click', () => {
    send({ type: 'add', uid: newUid(), spec: read() });
    btn.classList.add('sent');
    btn.textContent = 'Sent ✓';
    setTimeout(() => {
      btn.classList.remove('sent');
      btn.textContent = 'Inject';
    }, 900);
  });
  return { def, root, read };
}

const library = $('gm-library');
for (const cat of CATS) {
  const h = document.createElement('h2');
  h.className = 'gm-cat';
  h.textContent = cat;
  const grid = document.createElement('div');
  grid.className = 'gm-grid';
  for (const def of CATALOGUE.filter((f) => f.category === cat)) {
    const card = buildCard(def);
    cards.push(card);
    grid.append(card.root);
  }
  library.append(h, grid);
}

// ── random fault ────────────────────────────────────────────────────────────
const randomBtn = $<HTMLButtonElement>('gm-random');
randomBtn.addEventListener('click', () => {
  const def = CATALOGUE[Math.floor(Math.random() * CATALOGUE.length)];
  const params: Record<string, ParamValue> = {};
  for (const p of def.params) {
    if (p.type === 'choice') params[p.key] = p.options[Math.floor(Math.random() * p.options.length)].value;
    else {
      // between the default and the top of the range, so the fault is noticeable
      const v = p.default + Math.random() * (p.max - p.default);
      params[p.key] = Number((Math.round(v / p.step) * p.step).toFixed(3));
    }
  }
  const timing: FaultTiming = { ...def.timing, delayS: Math.round(2 + Math.random() * 8) };
  send({ type: 'add', uid: newUid(), spec: { kind: def.kind, params, timing } });
});
const clearAll = $<HTMLButtonElement>('gm-clear-all');
clearAll.addEventListener('click', () => send({ type: 'clear-all' }));

// ── injected faults ─────────────────────────────────────────────────────────
function stateLabel(f: Snapshot, now: number): string {
  if (f.state === 'active') return `ACTIVE ${f.activeFor!.toFixed(1)} s`;
  if (f.state === 'ended') return f.activeFor === null ? 'CANCELLED' : `ENDED after ${f.activeFor.toFixed(1)} s`;
  const wait = f.timing.delayS - (now - f.addedAt);
  if (wait > 0) return `ARMED · ${wait.toFixed(1)} s`;
  if (f.timing.start === 'next-ignition') return 'ARMED · next ignition';
  return f.timing.start === 'firing' ? 'ARMED · next firing' : 'ARMED';
}

function faultItem(f: Snapshot, now: number): string {
  const def = BY_KIND.get(f.kind)!;
  const icon = f.state === 'active' ? '●' : f.state === 'armed' ? '◔' : '○';
  return `<li class="gm-fault ${f.state}">
    <div class="gf-head"><b>${esc(def.name)}</b><span class="gf-state"><span aria-hidden="true">${icon}</span> ${stateLabel(f, now)}</span>${
      f.state !== 'ended' ? `<button type="button" data-clear="${esc(f.uid)}">Clear</button>` : ''
    }</div>
    ${def.params.length ? `<div class="gf-params">${esc(describeParams(f))}</div>` : ''}
    <div class="gf-timing">${esc(describeTiming(f.timing))}${f.source.startsWith('preset:') ? ' · quick anomaly' : ''}</div>
    ${f.state === 'active' && f.timing.rampS > 0 ? `<div class="gf-level" title="Strength ${(f.level * 100).toFixed(0)} %"><span style="width:${(f.level * 100).toFixed(0)}%"></span></div>` : ''}
    ${f.state !== 'ended' ? `<details><summary>Clues</summary>${esc(def.clues)}</details>` : ''}
  </li>`;
}

const activeEl = $('gm-active');
const historyEl = $('gm-history');
// keep "Clues" open across re-renders
const openClues = new Set<string>();
activeEl.addEventListener('toggle', (e) => {
  const d = e.target as HTMLDetailsElement;
  const uid = d.closest('li')?.querySelector<HTMLElement>('[data-clear]')?.dataset.clear;
  if (uid) (d.open ? openClues.add(uid) : openClues.delete(uid));
}, true);
activeEl.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-clear]');
  if (b) send({ type: 'clear', uid: b.dataset.clear! });
});

let lastRender = 0;
function renderFaults() {
  const now = performance.now();
  if (now - lastRender < STATE_MS - 20 || !sim) return;
  lastRender = now;
  const live = sim.faults.filter((f) => f.state !== 'ended');
  const ended = sim.faults.filter((f) => f.state === 'ended').slice(0, 12);
  $('gm-active-count').textContent = live.length ? `· ${live.filter((f) => f.state === 'active').length} active, ${live.filter((f) => f.state === 'armed').length} armed` : '';
  activeEl.innerHTML = live.length ? live.map((f) => faultItem(f, sim!.t)).join('') : '<li class="empty">None.</li>';
  activeEl.querySelectorAll('li').forEach((li) => {
    const uid = li.querySelector<HTMLElement>('[data-clear]')?.dataset.clear;
    if (uid && openClues.has(uid)) li.querySelector('details')!.open = true;
  });
  historyEl.innerHTML = ended.length ? ended.map((f) => faultItem(f, sim!.t)).join('') : '<li class="empty">Nothing yet.</li>';
  // mark library cards whose fault is live
  for (const c of cards) {
    const n = live.filter((f) => f.kind === c.def.kind).length;
    c.root.classList.toggle('live', n > 0);
    const tag = c.root.querySelector<HTMLElement>('.fc-live')!;
    tag.hidden = n === 0;
    tag.textContent = n > 1 ? `${n} LIVE` : 'LIVE';
  }
}

activeEl.innerHTML = '<li class="empty">Starting the simulator…</li>';
historyEl.innerHTML = '<li class="empty">Nothing yet.</li>';
