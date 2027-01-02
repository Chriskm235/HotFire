/**
 * HotFire: the viewer. It reads telemetry from whatever data source is connected
 * (see ingest/) and shows it; it never generates data itself. The Game Master
 * (src/gamemaster/) is one such source.
 */
import { EXAMPLES, loadActiveSpec } from '../shared/spec/active-spec';
import { SpecView } from './spec-view';
import { GpuContext } from './gpu/context';
import { TelemetryEngine, type Readout } from './gpu/engine';
import { ChartRenderer, type ChartSpec } from './gpu/charts';
import { SourceHub, type StreamState } from './ingest/hub';
import { listenLocal, loadRecording, WebSocketSource } from './ingest/transports';
import { createApi } from './ingest/api';
import { initPastRuns } from './past-runs';
import type { StreamDefaults } from './ingest/adapter';
import { DTYPES, type DType } from '../shared/ingest-protocol';
import { Schematic } from './schematic';
import { StandLog } from './stand-log';
import { renderStandBadge } from './stand-badge';
import { nf, hexToRgb } from './format';
import type { Anomaly } from './detect/detector';
import { NO_DETECTOR, SpecDetector, type Detector } from './detect/spec-detector';
import { RunLog, detectorEntry, standChanges } from './run-log';
import { LogView } from './log-view';
import { AnomalyInspector, causeSummary, sevIcon, shownSeverity, worstOf } from './anomaly-view';
import { standValves, type StandSnapshot } from '../shared/stand';
import { installHelp } from '../shared/help';
import { CONSOLE_FEATURES, CONSOLE_WINDOW, GM_WINDOW, VIEWER_WINDOW } from '../shared/windows';

// named, so the Game Master's Open HotFire finds this tab rather than opening another
if (!window.name) window.name = VIEWER_WINDOW;

const DEFAULT_RATE = 20_000; // per channel, until a source says otherwise
const CAPACITY = 1 << 19; // ring: 524,288 samples per channel ≈ 26 s at 20 kHz
const MAX_CHUNK = 1 << 15; // most samples per channel sent to the GPU in one frame (catch-up after a burst)
const FFT_SIZE = 4096;
const NOW_SECONDS = 0.05; // "now" readouts = mean of the last 50 ms
const MAX_HISTORY_BLOCKS = 1 << 17; // timeline store: 131,072 blocks × 32 B per channel (19 ch: 80 MB); 28 min at 20 kHz before blocks first merge
const STATS_BYTES = 32;

/**
 * Timeline blocks that fit the GPU: the store is one buffer of blocks × channels × 32 B, so a spec
 * with many channels keeps fewer blocks (they merge sooner) rather than fail to allocate.
 */
function historyBlocks(maxBytes: number, numCh: number): number {
  let blocks = MAX_HISTORY_BLOCKS;
  while (blocks > 1024 && blocks * numCh * STATS_BYTES > maxBytes) blocks /= 2;
  return blocks;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

async function start() {
  installHelp();
  if (!('gpu' in navigator)) return unsupported('navigator.gpu is undefined.');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return unsupported('requestAdapter() returned null.');
  // Ask for the adapter's largest buffers: a spec with many channels needs a larger ring and timeline store.
  const device = await adapter.requestDevice({
    requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize },
  });
  device.lost.then((info) => console.error('GPU device lost:', info.message));
  device.addEventListener('uncapturederror', (e) => console.error('WebGPU error:', (e as GPUUncapturedErrorEvent).error.message));

  // ── the engine spec: which sensors, derived channels, groups and gauges ───
  const active = loadActiveSpec();
  const set = active.set;
  const standNames = standValves(set.spec);
  const { channels: CHANNELS, numCh: NUM_CH, numRaw: NUM_RAW } = set;
  $('engine-sub').textContent = `Hot-fire telemetry · ${set.spec.name}`;
  document.title = `HotFire · ${set.spec.name}`;

  const ctx = new GpuContext(device);
  const maxBytes = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize);
  const engine = new TelemetryEngine(ctx, {
    sampleRate: DEFAULT_RATE, capacity: CAPACITY, maxChunk: MAX_CHUNK, fftSize: FFT_SIZE, historyBlocks: historyBlocks(maxBytes, NUM_CH), channels: set,
  });
  const renderer = new ChartRenderer(ctx, navigator.gpu.getPreferredCanvasFormat());
  const staging = new Float32Array(NUM_RAW * MAX_CHUNK);

  const info = adapter.info;
  $('tp-adapter').textContent = `GPU: ${[info.vendor, info.architecture, info.description].filter(Boolean).join(' · ') || 'WebGPU adapter'}`;

  // ── build chart cards ─────────────────────────────────────────────────────
  interface Card {
    spec: ChartSpec;
    root: HTMLElement;
    now: HTMLElement;
    axisHi: HTMLElement;
    axisLo: HTMLElement;
    foot: HTMLElement;
    redHi: HTMLElement;
    redLo: HTMLElement;
    crosshair: HTMLElement;
    t0: HTMLElement;
    tEnd: HTMLElement;
    /** Warning / error symbol for the failure detector's anomalies on this channel. */
    anom: HTMLButtonElement;
    anomKey: string;
  }
  const cards: Card[] = [];
  const chartsEl = $('charts');
  for (const group of set.groups) {
    if (!CHANNELS.some((c) => c.group === group.id)) continue;
    const color = group.color;
    const h = document.createElement('div');
    h.className = 'group-title';
    h.innerHTML = `<span class="swatch" style="background:${color}"></span>${esc(group.name)}`;
    chartsEl.append(h);
    CHANNELS.forEach((c, ch) => {
      if (c.group !== group.id) return;
      const root = document.createElement('article');
      root.className = 'chart';
      root.innerHTML = `
        <div class="chart-head"><span class="chart-tag">${esc(c.tag)}</span><span class="chart-name">${esc(c.name)}</span><button type="button" class="anom-btn" hidden></button><span class="chart-now">—</span></div>
        <div class="chart-body">
          <canvas aria-label="${esc(c.name)} strip chart"></canvas>
          <div class="axis-y"><span>—</span><span>—</span></div>
          <div class="redline-label" hidden></div><div class="redline-label" hidden></div>
          <div class="crosshair" hidden></div>
        </div>
        <div class="chart-foot"><span class="t0"></span><span class="foot-stats"></span><span class="t-end">now</span></div>`;
      chartsEl.append(root);
      const canvas = root.querySelector('canvas')!;
      const [redHi, redLo] = Array.from(root.querySelectorAll<HTMLElement>('.redline-label'));
      const card: Card = {
        spec: { canvas, channel: ch, color: hexToRgb(color) },
        root,
        now: root.querySelector('.chart-now')!,
        axisHi: root.querySelector('.axis-y span:first-child')!,
        axisLo: root.querySelector('.axis-y span:last-child')!,
        foot: root.querySelector('.foot-stats')!,
        redHi,
        redLo,
        crosshair: root.querySelector('.crosshair')!,
        t0: root.querySelector('.t0')!,
        tEnd: root.querySelector('.t-end')!,
        anom: root.querySelector('.anom-btn')!,
        anomKey: '',
      };
      card.anom.addEventListener('click', () => inspector.open(card.anom.dataset.anoms!.split(',').map(Number)));
      cards.push(card);
      attachHover(card);
    });
  }
  const specCanvas = $<HTMLCanvasElement>('spectrum');
  const specColor = set.spectrum >= 0 ? hexToRgb(set.groupOf(set.spectrum).color) : ([0, 0, 0] as ReturnType<typeof hexToRgb>);
  // The vibration spectrum needs an accelerometer with the spectrum role.
  $('spec-panel').hidden = set.spectrum < 0;
  if (set.spectrum >= 0) {
    $('spec-what').textContent = `${CHANNELS[set.spectrum].tag} · Hann · N = 4096`;
    $('spec-what').title = CHANNELS[set.spectrum].name;
  }

  // ── headline gauges: the spec's headline channels, then the dominant vibration ──
  const kpiEls: Array<{ ch: number; value: HTMLElement }> = [];
  {
    const tiles = set.headline.map((ch) => {
      const c = CHANNELS[ch];
      return `<div class="kpi"><span class="kpi-label">${esc(c.name)}</span><span class="kpi-value" data-kpi="${ch}">—</span><span class="kpi-unit">${esc(c.unit)}</span></div>`;
    });
    if (set.spectrum >= 0) tiles.push('<div class="kpi"><span class="kpi-label">Dominant vibration</span><span class="kpi-value" id="kpi-vib">—</span><span class="kpi-unit">Hz</span></div>');
    const kpis = $('kpis');
    kpis.innerHTML = tiles.join('');
    kpis.style.setProperty('--kpi-cols', String(Math.max(1, tiles.length)));
    kpis.querySelectorAll<HTMLElement>('[data-kpi]').forEach((value) => kpiEls.push({ ch: Number(value.dataset.kpi), value }));
  }
  // "How it works": what this spec measures and derives
  $('hiw-sensors').textContent = `${NUM_RAW} measured channel${NUM_RAW === 1 ? '' : 's'}`;
  $('hiw-derived').textContent = set.derived.length ? `derive ${set.derived.map((c) => c.tag).join(', ')} per sample,` : 'derive any formula channels the spec defines (this one has none),';
  $('hiw-fft').hidden = set.spectrum < 0;

  // Schematic tab: live drawing + inspector with GPU strip charts.
  const schem = new Schematic($('schem-host'), $('schem-legend'), $('inspector'), $('schem-alarms'), set, {
    anomalyChannels: (a) => a.channelIds,
    onLayout: () => {
      renderer.prune(); // free the GPU contexts of the inspector charts it just replaced
      resize();
    },
    onAnomalies: (ids) => inspector.open(ids),
  });

  // ── failure detection and the run log ──────────────────────────────────────
  // A spec with a failure library runs it (Lua); a spec without one, or whose library has errors, gets no detector.
  const built = set.spec.failures ? await SpecDetector.create(set) : null;
  const detector: Detector = built?.detector ?? NO_DETECTOR;
  const detecting = !!built?.detector;
  if (built?.errors.length) console.error(`Failure library of ${set.spec.name}:\n${built.errors.join('\n')}`);
  const runLog = new RunLog();
  /** Last monitor window the detector has seen, the stand state last logged, and whether the stream's end is logged. */
  let lastMonitorEnd = -1;
  let prevStand: StandSnapshot | null = null;
  let endLogged = false;
  const gotoSample = (sample: number) => seek(sample);
  const inspector = new AnomalyInspector($<HTMLDialogElement>('anom-dialog'), {
    sampleRate: () => engine.sampleRate,
    clock,
    goto: gotoSample,
    showPart: (id) => {
      showView('schematic');
      schem.select(id);
    },
    partName: (id) => schem.partName(id),
    find: (id) => detector.anomalies.find((a) => a.id === id),
  });
  const logView = new LogView($('log-body'), $('log-filter'), $('log-summary'), runLog, {
    sampleRate: () => engine.sampleRate,
    clock,
    goto: gotoSample,
    inspect: (id) => inspector.open([id]),
  });
  /** Anomaly rows (Telemetry's detector panel, the Log tab's list) open the inspector. */
  for (const id of ['det-list', 'anom-list']) {
    $(id).addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-anoms]');
      if (b) inspector.open(b.dataset.anoms!.split(',').map(Number));
    });
  }

  // Keep canvas backing stores at device-pixel resolution.
  const resize = () => {
    for (const c of [...cards.map((k) => k.spec.canvas), specCanvas, ...schem.charts.map((s) => s.canvas)]) {
      const r = c.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width * devicePixelRatio));
      const hh = Math.max(1, Math.round(r.height * devicePixelRatio));
      if (c.width !== w || c.height !== hh) {
        c.width = w;
        c.height = hh;
      }
    }
  };
  new ResizeObserver(resize).observe(document.body);
  // Side panels and the inspector stick just below the pinned masthead, whatever its height.
  const masthead = $('masthead');
  new ResizeObserver(() => document.documentElement.style.setProperty('--masthead-h', `${masthead.offsetHeight}px`)).observe(masthead);
  resize();

  // ── view tabs ─────────────────────────────────────────────────────────────
  // A spec without a schematic gets a pointer to the editor instead.
  if (!schem.def) {
    $('schem-panel').hidden = true;
    $('schem-unavailable').hidden = false;
    $('schem-na-name').textContent = set.spec.name;
  }
  const specView = new SpecView($('view-spec'), active, {
    recordings: { 'solid-98mm': `${import.meta.env.BASE_URL}examples/solid-98mm.csv` },
    play: (url) => void loadRecording(hub, url, defaults),
  });

  type View = 'telemetry' | 'schematic' | 'log' | 'spec';
  const tabs: Record<View, HTMLElement> = { telemetry: $('tab-telemetry'), schematic: $('tab-schematic'), log: $('tab-log'), spec: $('tab-spec') };
  /** The schematic opens first, unless the engine has no drawing. */
  const home: View = schem.def ? 'schematic' : 'telemetry';
  let view: View = home;
  const showView = (v: View, focus = false) => {
    view = v;
    for (const k of Object.keys(tabs) as View[]) {
      const on = k === v;
      tabs[k].setAttribute('aria-selected', String(on));
      tabs[k].tabIndex = on ? 0 : -1;
      $(`view-${k}`).hidden = !on;
    }
    // the headline gauges belong to the Telemetry tab; the schematic shows each value on its part
    $('kpis').hidden = v !== 'telemetry';
    document.body.dataset.view = v; // the spec tab is about the engine, not the data: no source banner or throughput
    if (focus) tabs[v].focus();
    schem.visible = v === 'schematic' && !!schem.def;
    // an address that already names this view (#schematic/<part>, #spec/<sub-tab>) stays as it is
    if (!location.hash.startsWith(`#${v}/`)) history.replaceState(null, '', v === home ? location.pathname + location.search : `#${v}`);
    if (v === 'log') logView.render();
    if (v === 'spec') specView.show();
    resize();
  };
  for (const k of Object.keys(tabs) as View[]) {
    tabs[k].addEventListener('click', () => showView(k));
  }
  $('schem-na-spec').addEventListener('click', (e) => {
    e.preventDefault();
    showView('spec');
  });
  // The stand's firing-control state, in the top bar on every tab; it opens the DAQ and sequencer on the schematic.
  const standBadge = $('stand-badge');
  standBadge.addEventListener('click', () => {
    showView('schematic');
    schem.select('daq');
  });

  // Deep links: #schematic opens the schematic tab; #schematic/<part> also opens that part's inspector.
  if (location.hash.startsWith('#schematic')) {
    const part = location.hash.split('/')[1];
    showView('schematic');
    if (part && schem.hasPart(part)) schem.select(part);
  } else if (location.hash === '#log') showView('log');
  else if (location.hash.startsWith('#spec')) showView('spec');
  else if (location.hash === '#telemetry') showView('telemetry');
  else showView(home);

  // ── controls ──────────────────────────────────────────────────────────────
  /** The timeframe's length. A preset button sets it; dragging a timeframe handle on the timeline makes it custom. */
  let windowSeconds = 10;
  /** True when the timeframe came from the timeline's handles, not a preset button. */
  let customWindow = false;
  /** Shortest timeframe the handles can make. */
  const MIN_WINDOW_SECONDS = 0.1;
  const windowBtns = $('window-seg').querySelectorAll<HTMLButtonElement>('button');
  /** Set the timeframe's length; `preset` is the button that chose it, or null for a custom timeframe (no button selected). */
  const setWindow = (seconds: number, preset: HTMLButtonElement | null) => {
    windowSeconds = seconds;
    customWindow = !preset;
    windowBtns.forEach((o) => o.setAttribute('aria-pressed', String(o === preset)));
    updateTimeline();
  };
  windowBtns.forEach((b) => b.addEventListener('click', () => setWindow(Number(b.dataset.window), b)));
  // ── timeline: scrub through the whole run ────────────────────────────────
  // The playhead is a stream sample index. Following = always the newest sample. Positions
  // are bookkeeping (where in the run to look); every number shown is still computed on the GPU.
  const tlTrack = $('tl-track');
  const goLiveBtn = $<HTMLButtonElement>('btn-go-live');
  const playBtn = $<HTMLButtonElement>('tl-play');
  const tlHover = $('tl-hover');
  let follow = true;
  let playhead = 0;
  let playing = false;
  const currentEnd = () => (follow ? engine.totalSamples : Math.min(playhead, engine.totalSamples));
  const setFollow = (on: boolean) => {
    follow = on;
    if (on) playing = false;
    goLiveBtn.hidden = follow;
    $('tl-state').textContent = follow ? '● Live' : 'Reviewing';
    playBtn.setAttribute('aria-pressed', String(playing));
    playBtn.textContent = playing ? '❚❚ Pause' : '▶ Play';
    playBtn.disabled = follow;
    document.body.classList.toggle('reviewing', !follow);
    updateTimeline();
  };
  const seek = (sample: number) => {
    if (sample >= engine.totalSamples) return setFollow(true);
    playhead = Math.max(0, Math.round(sample));
    setFollow(false);
  };
  goLiveBtn.addEventListener('click', () => setFollow(true));
  playBtn.addEventListener('click', () => {
    if (follow) return;
    playing = !playing;
    setFollow(false);
  });
  /** The track spans the whole run: stream samples [0, engine.totalSamples). */
  const fracAt = (e: PointerEvent) => {
    const r = tlTrack.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  };
  const scrubTo = (f: number) => (f >= 0.998 ? setFollow(true) : seek(f * engine.totalSamples));
  let dragging = false;
  tlTrack.addEventListener('pointerdown', (e) => {
    if (!engine.totalSamples) return;
    dragging = true;
    tlTrack.setPointerCapture(e.pointerId);
    scrubTo(fracAt(e));
  });
  tlTrack.addEventListener('pointermove', (e) => {
    const f = fracAt(e);
    if (dragging) scrubTo(f);
    if (!engine.totalSamples) return;
    tlHover.hidden = false;
    tlHover.style.left = `${f * 100}%`;
    tooltip.innerHTML = handleDrag
      ? `<div class="t-head">Timeframe</div>T+ ${clock(windowStart() / engine.sampleRate)} → ${follow ? 'live' : `T+ ${clock(currentEnd() / engine.sampleRate)}`} · ${clock(windowSeconds)}`
      : `<div class="t-head">Timeline</div>T+ ${clock((f * engine.totalSamples) / engine.sampleRate)}`;
    tooltip.hidden = false;
    tooltip.style.left = `${e.clientX + 14}px`;
    tooltip.style.top = `${e.clientY + 14}px`;
  });
  // ── the timeframe's handles: drag either end of the shaded window ──────────
  // Start handle: moves the start, the end (playhead) stays. End handle: moves the end, the start stays;
  // to the right end of the track it follows live. Either makes the timeframe custom.
  const startHandle = $('tl-start');
  const endHandle = $('tl-end');
  const minWindow = () => Math.max(1, Math.round(MIN_WINDOW_SECONDS * engine.sampleRate));
  /** Stream sample where the timeframe starts. */
  const windowStart = () => Math.max(0, currentEnd() - Math.round(windowSeconds * engine.sampleRate));
  const moveStart = (sample: number) => {
    const end = currentEnd();
    const start = Math.max(0, Math.min(Math.round(sample), end - minWindow()));
    setWindow(Math.max(MIN_WINDOW_SECONDS, (end - start) / engine.sampleRate), null);
  };
  /** Move the end to `sample`, keeping the start at `start`; at the end of the run it follows live. */
  const moveEnd = (sample: number, start: number) => {
    const total = engine.totalSamples;
    const end = Math.min(total, Math.max(Math.round(sample), start + minWindow()));
    if (end >= total) setFollow(true);
    else {
      if (playing) playing = false;
      seek(end);
    }
    setWindow(Math.max(MIN_WINDOW_SECONDS, (end - start) / engine.sampleRate), null);
  };
  let handleDrag: { which: 'start' | 'end'; anchor: number } | null = null;
  for (const [el, which] of [[startHandle, 'start'], [endHandle, 'end']] as const) {
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation(); // not a scrub of the whole window
      if (!engine.totalSamples) return;
      el.setPointerCapture(e.pointerId);
      el.focus({ preventScroll: true });
      handleDrag = { which, anchor: windowStart() };
      el.classList.add('dragging');
    });
    el.addEventListener('pointermove', (e) => {
      if (!handleDrag || handleDrag.which !== which) return;
      const f = fracAt(e);
      // the last bit of the track means "now", as with the scrub
      const sample = f >= 0.998 ? engine.totalSamples : f * engine.totalSamples;
      if (which === 'start') moveStart(sample);
      else moveEnd(sample, handleDrag.anchor);
    });
    const done = () => {
      handleDrag = null;
      el.classList.remove('dragging');
    };
    el.addEventListener('pointerup', done);
    el.addEventListener('pointercancel', done);
    el.addEventListener('keydown', (e) => {
      if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || !engine.totalSamples) return;
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? 1 : 0.1) * engine.sampleRate * (e.key === 'ArrowLeft' ? -1 : 1);
      if (which === 'start') moveStart(windowStart() + step);
      else moveEnd(currentEnd() + step, windowStart());
    });
  }
  const endDrag = () => (dragging = false);
  tlTrack.addEventListener('pointerup', endDrag);
  tlTrack.addEventListener('pointercancel', endDrag);
  tlTrack.addEventListener('pointerleave', () => {
    tlHover.hidden = true;
    tooltip.hidden = true;
  });
  // ← / → scrub from anywhere on the page, whatever has focus (tabs, buttons, the schematic, a drop-down),
  // except where the keys edit text, or while the Data source dialog is open. Shift moves 10 s.
  const editsText = (el: EventTarget | null) =>
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable) ||
    (el instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'file', 'submit', 'reset', 'color'].includes(el.type));
  addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.ctrlKey || e.altKey || e.metaKey || editsText(e.target) || dialog.open || !engine.totalSamples) return;
      if (e.target === startHandle || e.target === endHandle) return; // they move their own edge
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? 10 : 1) * engine.sampleRate;
      seek(currentEnd() + (e.key === 'ArrowLeft' ? -step : step));
    },
    { capture: true },
  );
  tlTrack.addEventListener('keydown', (e) => {
    if (e.key === 'Home') seek(Math.min(windowSeconds * engine.sampleRate, engine.totalSamples - 1));
    else if (e.key === 'End') setFollow(true);
    else if (e.key === ' ') playBtn.click();
    else return;
    e.preventDefault();
  });

  const tlNotches = $('tl-notches');
  const tlRuler = $('tl-ruler');
  let rulerKey = '';
  /** Ruler steps (seconds) and how many minor notches split each. The first that leaves ≥ 64 px between labels wins. */
  const STEPS: Array<[number, number]> = [
    [0.1, 5], [0.2, 4], [0.5, 5], [1, 5], [2, 4], [5, 5], [10, 5], [15, 3], [30, 3], [60, 4], [120, 4], [300, 5], [600, 5],
    [900, 3], [1800, 3], [3600, 4], [7200, 4], [10800, 3], [21600, 6], [43200, 4], [86400, 4],
  ];
  /** Notches with timestamps along the track, for a run of `seconds`. */
  function renderRuler(seconds: number) {
    const px = tlTrack.clientWidth;
    const key = `${seconds.toFixed(1)}|${px}`;
    if (key === rulerKey) return;
    rulerKey = key;
    if (!(seconds > 0) || px < 10) {
      tlNotches.innerHTML = tlRuler.innerHTML = '';
      return;
    }
    const [step, minor] = STEPS.find(([st]) => (st / seconds) * px >= 64) ?? STEPS[STEPS.length - 1];
    const decimals = step < 1 ? 1 : 0;
    const label = (t: number) => (t < 60 ? `${t.toFixed(decimals)} s` : clock(t, decimals).replace(/\.0$/, ''));
    let notches = '';
    let labels = '';
    const sub = step / minor;
    for (let k = 0; k * sub <= seconds + 1e-9; k++) {
      const t = k * sub;
      const left = (t / seconds) * 100;
      const major = k % minor === 0;
      notches += `<i class="${major ? 'major' : ''}" style="left:${left}%"></i>`;
      if (major && left <= 96) labels += `<span class="${k === 0 ? 'first' : ''}" style="left:${left}%">${label(t)}</span>`;
    }
    tlNotches.innerHTML = notches;
    tlRuler.innerHTML = labels;
  }
  function updateTimeline() {
    const D = engine.totalSamples;
    const rate = engine.sampleRate;
    const total = engine.totalSamples;
    const end = currentEnd();
    const pct = (sample: number) => (D > 0 ? Math.min(100, Math.max(0, (sample / D) * 100)) : 100);
    const w = Math.min(Math.round(windowSeconds * rate), end);
    $('tl-playhead').style.left = `${pct(end)}%`;
    $('tl-window').style.left = `${pct(end - w)}%`;
    $('tl-window').style.width = `${pct(end) - pct(end - w)}%`;
    startHandle.style.left = `${pct(end - w)}%`;
    endHandle.style.left = `${pct(end)}%`;
    startHandle.hidden = endHandle.hidden = total === 0;
    for (const [el, at] of [[startHandle, end - w], [endHandle, end]] as const) {
      el.setAttribute('aria-valuemax', (D / rate).toFixed(1));
      el.setAttribute('aria-valuenow', (at / rate).toFixed(1));
      el.setAttribute('aria-valuetext', `T+ ${clock(at / rate)}`);
    }
    $('tl-ring').style.left = `${pct(engine.oldestInRing)}%`;
    $('tl-ring').hidden = total === 0;
    const custom = customWindow ? ` · ${clock(w / rate)} timeframe` : '';
    const timeText = total === 0 ? '—' : (follow ? `T+ ${clock(total / rate)}` : `T+ ${clock(end / rate)} · ${clock((total - end) / rate)} behind live`) + custom;
    $('tl-time').textContent = timeText;
    const v = engine.currentView;
    const res = $('tl-res');
    res.classList.toggle('coarse', !v.fullRate);
    res.textContent = total === 0 ? '' : v.fullRate ? 'full rate' : `${ms(v.blockSize / rate)} blocks · no spectrum`;
    res.title = v.fullRate ? '' : `Older than the last ${clock(engine.opts.capacity / rate)}: rebuilt from ${ms(v.blockSize / rate)} block summaries; the spectrum needs full-rate samples`;
    renderRuler(D / rate);
    tlTrack.setAttribute('aria-valuemax', (D / rate).toFixed(1));
    tlTrack.setAttribute('aria-valuenow', (Math.min(end, D) / rate).toFixed(1));
    tlTrack.setAttribute('aria-valuetext', timeText);
  }

  // ── data sources ──────────────────────────────────────────────────────────
  /** Wall-clock times and sizes of recent ingests, for the measured samples/s readout. */
  const ingestedAt: Array<[number, number]> = [];
  // Everything arrives through the hub; HotFire does not know or care what produced it.
  const hub = new SourceHub(undefined, set);
  /** The stand's discretes (arm state, valves) over the run, by sample, for the schematic and its timeline. */
  const standLog = new StandLog();
  const viewerId = Math.random().toString(36).slice(2);
  const viewer = { viewerId, paused: () => false };
  listenLocal(hub, viewer);
  let socket: WebSocketSource | null = null;
  const useSocket = (ws: WebSocketSource | null) => {
    if (socket && socket !== ws) socket.close();
    socket = ws;
    renderSourcePanel();
  };
  window.HotFire = createApi(hub, { onConnect: (ws) => useSocket(ws), viewer });

  // A new stream may have a different sample rate; the ring's time axis assumes one rate, so start fresh.
  hub.on((e) => {
    if (e.type === 'active') {
      standLog.clear();
      detector.reset();
      runLog.clear();
      lastMonitorEnd = -1;
      prevStand = null;
      endLogged = false;
      if (e.stream) runLog.add(0, 'state', `Stream started: ${e.stream.meta.source}`, `${e.stream.meta.sampleRate.toLocaleString('en-US')} Hz per channel · ${e.stream.transport}`);
      engine.setSampleRate(e.stream?.meta.sampleRate ?? DEFAULT_RATE);
      ingestedAt.length = 0;
      setFollow(true);
      updateSpectrumAxis();
      renderSourcePanel();
      updateEmpty();
    } else renderSourcePanel();
  });

  const dialog = $<HTMLDialogElement>('src-dialog');
  const isGm = (w: Window | null): boolean => {
    try {
      return !!w && !w.closed && w.location.pathname.endsWith('/gamemaster.html');
    } catch {
      return false; // another origin
    }
  };
  /** A full Game Master we know of: the one that opened this viewer, or one this viewer opened. */
  let gmTab: Window | null = null;
  const fullGm = (): Window | null => {
    for (const w of [window.opener as Window | null, gmTab]) if (isGm(w) && w!.name !== CONSOLE_WINDOW && w!.location.hash !== '#mini') return w;
    return null;
  };
  /**
   * 'console': the compact operator console, in a small popup (gamemaster.html#mini), unless a full
   * Game Master is open, which switches to its console tab. 'faults': the full Game Master, in an
   * ordinary tab that can be docked with HotFire's or dragged out beside it. An open one only has its
   * #hash changed, so it switches views without reloading and the test in progress keeps running.
   */
  const openGm = (view: 'faults' | 'console' = 'faults') => {
    const full = fullGm();
    if (view === 'console' && !full) {
      const w = window.open('', CONSOLE_WINDOW, CONSOLE_FEATURES);
      if (!w) return;
      if (!isGm(w)) w.location.href = './gamemaster.html#mini';
      w.focus();
      return;
    }
    const w = full ?? window.open('', GM_WINDOW);
    if (!w) return;
    if (isGm(w)) w.location.hash = view;
    else w.location.href = `./gamemaster.html#${view}`;
    gmTab = w;
    w.focus();
  };
  const openDialog = () => {
    renderSourcePanel();
    dialog.showModal();
  };
  $('btn-source').addEventListener('click', openDialog);
  $('empty-source').addEventListener('click', openDialog);
  $('empty-gm').addEventListener('click', () => openGm());
  $('empty-console').addEventListener('click', () => openGm('console'));
  $('btn-console').addEventListener('click', () => openGm('console'));
  $('src-gm').addEventListener('click', () => {
    openGm();
    dialog.close();
  });
  $('src-console').addEventListener('click', () => {
    openGm('console');
    dialog.close();
  });
  $<HTMLInputElement>('src-file').addEventListener('change', (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void loadRecording(hub, f, defaults).then(() => dialog.close());
    (e.target as HTMLInputElement).value = '';
  });
  const wsInput = $<HTMLInputElement>('src-ws');
  const wsBtn = $<HTMLButtonElement>('src-ws-go');
  wsBtn.addEventListener('click', () => {
    if (socket) return useSocket(null);
    try {
      useSocket(new WebSocketSource(hub, wsInput.value.trim(), defaults, viewer));
    } catch (e) {
      hub.error(String((e as Error).message), 'WebSocket');
    }
  });
  // drop a recording anywhere on the page
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f) void loadRecording(hub, f, defaults);
  });

  function renderSourcePanel() {
    const s = hub.active;
    wsBtn.textContent = socket ? 'Disconnect' : 'Connect';
    // a replay is not a live feed to reconnect to, so it does not take the Live WebSocket field
    if (socket?.reconnect) wsInput.value = socket.url;
    const err = hub.lastError ? `<p class="err">⚠ ${esc(hub.lastError.transport)}: ${esc(hub.lastError.message)}</p>` : '';
    if (!s) {
      $('src-now').innerHTML = `<b>Nothing connected.</b> Choose a source below, drop a file on the page, or send data to the API.${err}`;
      return;
    }
    const m = s.meta;
    const rows: Array<[string, string]> = [
      ['Source', m.source],
      ['Arrives by', s.transport],
      ['Sample rate', `${m.sampleRate.toLocaleString('en-US')} Hz per channel`],
      ['Units', m.units === 'counts' ? 'ADC counts (calibrated on the GPU)' : 'engineering units'],
      ['Playback', m.pacing === 'replay' ? 'replay in real time' : 'live'],
      ['Channels', s.plan.matched.length ? s.plan.matched.join(', ') : 'none matched'],
    ];
    if (s.plan.missing.length) rows.push(['Not sent', `${s.plan.missing.join(', ')} (shown as “no data”)`]);
    if (s.plan.ignored.length) rows.push(['Ignored', s.plan.ignored.join(', ')]);
    rows.push(['Received', `${s.received.toLocaleString('en-US')} samples per channel`]);
    if (hub.queue.dropped) rows.push(['Dropped', `${hub.queue.dropped.toLocaleString('en-US')} (the viewer fell behind)`]);
    if (s.duplicates) rows.push(['Copies ignored', `${s.duplicates.toLocaleString('en-US')} messages that also came by another route`]);
    if (s.replaced) rows.push(['Gaps filled', `${s.replaced.toLocaleString('en-US')} empty or non-numeric values held at the previous value`]);
    $('src-now').innerHTML = `<b>Showing</b><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${err}`;
  }

  const updateEmpty = () => ($('empty-state').hidden = hub.active !== null);
  updateEmpty();

  const axisX = $('spec-axis-x').children;
  function updateSpectrumAxis() {
    const nyq = engine.sampleRate / 2;
    const k = nyq >= 2000;
    for (let i = 0; i < 5; i++) {
      const f = (nyq * i) / 4;
      axisX[i].textContent = i === 0 ? '0' : `${k ? +(f / 1000).toFixed(2) : +f.toFixed(1)}${i === 4 ? (k ? ' kHz' : ' Hz') : ''}`;
    }
    specCanvas.setAttribute('aria-label', `Vibration amplitude spectrum, 0 to ${k ? `${nyq / 1000} kHz` : `${nyq} Hz`}`);
  }
  updateSpectrumAxis();

  // URL options: ?source=ws://host:port connects a WebSocket; ?replay=<url> plays a recording.
  // ?rate, ?units, ?dtype, ?layout and ?channels describe data that does not describe itself.
  const params = new URLSearchParams(location.search);
  const defaults: StreamDefaults = {};
  if (params.get('rate')) defaults.sampleRate = Number(params.get('rate'));
  if (params.get('units') === 'counts' || params.get('units') === 'eu') defaults.units = params.get('units') as 'counts' | 'eu';
  if (DTYPES.includes(params.get('dtype') as DType)) defaults.dtype = params.get('dtype') as DType;
  if (params.get('layout') === 'planar' || params.get('layout') === 'interleaved') defaults.layout = params.get('layout') as 'planar';
  if (params.get('channels')) defaults.channels = params.get('channels')!.split(',').map((c) => c.trim());
  const wsParam = params.get('source');
  if (wsParam) {
    try {
      useSocket(new WebSocketSource(hub, wsParam, defaults, viewer));
    } catch (e) {
      hub.error(String((e as Error).message), 'URL');
    }
  }
  // Past runs: the recordings a HotFire server kept, replayed over its WebSocket. A run of another
  // example engine reopens HotFire on that engine; any other spec replays here, matching channels by name.
  initPastRuns({
    specId: set.spec.id,
    replay: (url) => {
      try {
        useSocket(new WebSocketSource(hub, url, defaults, viewer));
        dialog.close();
      } catch (e) {
        hub.error(String((e as Error).message), 'Replay');
      }
    },
    openOn: (id, url) => {
      if (!EXAMPLES.some((e) => e.spec.id === id)) return useSocket(new WebSocketSource(hub, url, defaults, viewer));
      const q = new URLSearchParams(location.search);
      q.set('engine', id);
      q.set('source', url);
      location.href = `${location.pathname}?${q}`;
    },
  });
  const replayParam = params.get('replay');
  if (replayParam) void loadRecording(hub, replayParam, defaults);


  // ── hover tooltip (reads back one decimated column from the GPU) ─────────
  let hover: { card: Card; x: number; y: number; frac: number } | null = null;
  const tooltip = $('tooltip');
  function attachHover(card: Card) {
    const canvas = card.spec.canvas;
    canvas.addEventListener('mousemove', (e) => {
      const r = canvas.getBoundingClientRect();
      const frac = Math.min(0.9999, Math.max(0, (e.clientX - r.left) / r.width));
      hover = { card, x: e.clientX, y: e.clientY, frac };
      card.crosshair.hidden = false;
      card.crosshair.style.left = `${frac * 100}%`;
    });
    canvas.addEventListener('mouseleave', () => {
      hover = null;
      card.crosshair.hidden = true;
      tooltip.hidden = true;
      engine.probe = null;
    });
  }

  // ── frame loop ────────────────────────────────────────────────────────────
  let last = performance.now();
  let fpsFrames = 0;
  let fpsT0 = last;
  let fps = 0;
  let lastDom = 0;

  /** One frame's work: ingest what has arrived, reduce it on the GPU, draw, read back. */
  const step = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    fpsFrames++;
    if (now - fpsT0 > 1000) {
      fps = (fpsFrames * 1000) / (now - fpsT0);
      fpsFrames = 0;
      fpsT0 = now;
    }

    if (playing && !follow) {
      playhead += dt * engine.sampleRate; // play the run back at real time
      if (playhead >= engine.totalSamples) setFollow(true);
    }
    const enc = device.createCommandEncoder();
    {
      // live sources: everything that has arrived; recordings: dt × sample rate
      let n = hub.budget(dt, MAX_CHUNK);
      while (n > 0) {
        const got = hub.queue.take(n, staging);
        if (got.count === 0) break;
        // the stand's state changes travel with the samples, so each lands on the sample it applies from
        for (const m of got.marks) {
          standLog.record(engine.totalSamples + m.offset, m.state);
          for (const text of standChanges(prevStand, m.state, standNames)) runLog.add(engine.totalSamples + m.offset, 'state', text);
          prevStand = m.state;
        }
        engine.ingest(enc, staging.subarray(0, NUM_RAW * got.count), got.count, got.units);
        ingestedAt.push([now, got.count]);
        n -= got.count;
      }
    }
    // Draw only the charts on the visible tab; the GPU still reduces every channel either way.
    const strips = view === 'telemetry' ? cards.map((c) => c.spec) : schem.charts;
    const buckets = Math.max(1, ...strips.map((s) => s.canvas.width));
    if (hover) engine.probe = { channel: hover.card.spec.channel, position: hover.frac };
    engine.analyze(enc, Math.round(windowSeconds * engine.sampleRate), Math.max(1, Math.round(NOW_SECONDS * engine.sampleRate)), buckets, currentEnd());
    for (const s of strips) renderer.drawStrip(enc, s, engine.envelope, engine.windowFinal, engine.buckets);
    // An old window has no full-rate samples left to transform: draw no bins (an empty chart), not a stale spectrum.
    const bins = engine.currentView.spectrum ? FFT_SIZE / 2 + 1 : 0;
    if (view === 'telemetry' && set.spectrum >= 0) renderer.drawSpectrum(enc, specCanvas, engine.fft.amp, bins, [-80, 20], specColor);
    if (hub.active) schem.tick(dt);
    ctx.submit(enc);
    engine.afterSubmit().catch((e) => console.error(e));

    // The failure detector reads the GPU's newest 100 ms at the live end, once per new window, on every tab.
    const mon = engine.latest?.monitor;
    if (hub.active && mon && mon.end > lastMonitorEnd && detecting) {
      lastMonitorEnd = mon.end;
      for (const ev of detector.update({ end: mon.end, sampleRate: engine.sampleRate, stats: mon.stats, peak: mon.peak, absent, triggers: mon.triggers })) {
        const d = detectorEntry(ev);
        runLog.add(ev.at, d.kind, d.text, d.detail, d.anomaly);
      }
    }

    if (now - lastDom > 100) {
      lastDom = now;
      absent = absentChannels(hub.active);
      updateStatus();
      updateTimeline();
      if (engine.latest && hub.active) updateDom(maskAbsent(engine.latest, absent));
      else if (!hub.active) clearReadouts();
    }
    if (hover && engine.latest?.probe) updateTooltip(engine.latest);
  };
  const frame = (now: number) => {
    if (!document.hidden) step(now);
    requestAnimationFrame(frame);
  };
  // A hidden tab gets no animation frames, and its own timers are throttled (to once a minute after
  // a while), so a live stream would back up and drop samples. A worker's timer is not throttled:
  // while the tab is hidden it drives the same work 20 times a second, so the run keeps recording,
  // the detector keeps watching, and the view is current the moment the tab is shown again.
  let hiddenTicker: Worker | null = null;
  const onVisibility = () => {
    if (document.hidden && !hiddenTicker) {
      hiddenTicker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 50)'], { type: 'text/javascript' })));
      hiddenTicker.onmessage = () => document.hidden && step(performance.now());
    } else if (!document.hidden && hiddenTicker) {
      hiddenTicker.terminate();
      hiddenTicker = null;
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();

  // ── DOM readouts (≈10 Hz) ─────────────────────────────────────────────────
  const tbody = $('stats-table').querySelector('tbody')!;
  tbody.innerHTML = CHANNELS.map((c) => `<tr><td>${esc(c.tag)}</td><td></td><td></td><td></td><td></td><td></td></tr>`).join('');
  const rows = Array.from(tbody.querySelectorAll('tr'));

  /** Channels the current source does not send (raw), or cannot be computed without (derived). */
  function absentChannels(s: StreamState | null): Set<number> {
    const out = new Set<number>();
    if (!s) return out;
    for (let ch = 0; ch < NUM_RAW; ch++) if (s.plan.columnOf[ch] < 0) out.add(ch);
    // a derived channel needs every sensor its formula reads; without any of them the GPU's value means nothing
    for (const d of set.derived) if (d.inputs.some((ch) => out.has(ch))) out.add(d.index);
    return out;
  }

  /** Source pill and throughput: shown whether or not any data has arrived. */
  function updateStatus() {
    const s = hub.active;
    const health = hub.health();
    const pill = $('phase');
    pill.classList.toggle('live', health === 'live');
    pill.classList.toggle('stalled', health === 'stalled');
    if (!s) {
      $('phase-name').textContent = 'No data source';
      $('phase-time').textContent = '';
      pill.classList.remove('firing');
    } else {
      // an ended stream's last status ("STEADY-STATE BURN") is no longer true
      const text = s.status?.text && health !== 'ended' ? `${s.meta.source} · ${s.status.text}` : s.meta.source;
      $('phase-name').textContent = text;
      const quiet = (performance.now() - s.lastDataAt) / 1000;
      $('phase-time').textContent =
        health === 'ended' ? `ended · ${s.ended}` : health === 'stalled' ? `no data for ${quiet.toFixed(0)} s` : (s.status?.detail ?? '');
      if (health === 'ended' && !endLogged) {
        endLogged = true;
        runLog.add(engine.totalSamples, 'state', `Stream ended: ${s.ended}`);
      }
    }
    // measured ingest rate over the last second
    const now = performance.now();
    while (ingestedAt.length && now - ingestedAt[0][0] > 1000) ingestedAt.shift();
    const perCh = ingestedAt.reduce((a, [, n]) => a + n, 0);
    $('tp-ingest').textContent = (perCh * NUM_RAW).toLocaleString('en-US');
    $('tp-rate').textContent = s ? `${s.meta.sampleRate.toLocaleString('en-US')} Hz` : '—';
    $('tp-fps').textContent = fps.toFixed(0);
    if (dialog.open) renderSourcePanel();
  }

  /**
   * A channel the source does not send sits at a constant 0 in the ring. Hide its numbers (shown as "—") and its
   * redline state, so a missing tank pressure does not look like a tank at 0 psia below its 200 psia redline.
   */
  function maskAbsent(r: Readout, gone: Set<number>): Readout {
    if (gone.size === 0) return r;
    const hide = (w: Readout['window'][number]) => ({
      ...w, mean: NaN, std: NaN, variance: NaN, min: NaN, max: NaN, exceedances: 0, firstExceedance: null, firstExceedanceAgo: null, limitLoFrac: null, limitHiFrac: null,
    });
    return {
      ...r,
      window: r.window.map((w, ch) => (gone.has(ch) ? hide(w) : w)),
      now: r.now.map((w, ch) => (gone.has(ch) ? hide(w) : w)),
    };
  }

  let absent = new Set<number>();
  function updateDom(r: Readout) {
    const windowS = r.window[0].windowSeconds;
    const windowN = r.window[0].n;
    const v = r.view;
    const endT = v.end / engine.sampleRate;
    // Time labels: "−10.0 s … now" when following, the run time T+ when reviewing.
    const t0 = v.live ? `−${windowS.toFixed(1)} s` : `T+ ${clock(Math.max(0, endT - windowS))}`;
    const t1 = v.live ? 'now' : `T+ ${clock(endT)}`;
    const fc = set.firingCommand;
    const firing = fc >= 0 && !absent.has(fc) && r.now[fc].mean > 0.5;
    $('phase').classList.toggle('firing', v.live && firing);

    for (const k of kpiEls) k.value.textContent = absent.has(k.ch) ? '—' : nf(r.now[k.ch].mean, CHANNELS[k.ch].decimals);
    const sp = set.spectrum;
    if (sp >= 0) $('kpi-vib').textContent = v.spectrum && !absent.has(sp) && (firing || r.peak.amplitude > 0.05) ? nf(r.peak.hz, 0) : '—';
    $('tp-reduced').textContent = `${NUM_CH} ch × ${windowN.toLocaleString('en-US')}`;
    specCanvas.parentElement!.classList.toggle('na', !v.spectrum);
    $('schem-when').textContent = `· ${v.live ? 'live' : `T+ ${clock(endT)}`}`;
    $('spec-peak').textContent = sp < 0
      ? ''
      : absent.has(sp)
      ? `${CHANNELS[sp].tag}: no data`
      : !v.spectrum
        ? `no spectrum here: it needs full-rate samples, held for the last ${clock(engine.opts.capacity / engine.sampleRate)}`
        : `peak ${nf(r.peak.hz, 0)} Hz · ${nf(r.peak.amplitude, 2)} g`;

    const alarms: string[] = [];
    cards.forEach((card) => {
      const ch = card.spec.channel;
      const c = CHANNELS[ch];
      const w = r.window[ch];
      const nowV = r.now[ch];
      const none = absent.has(ch);
      card.root.classList.toggle('nodata', none);
      card.now.innerHTML = none ? 'no data' : `${nf(nowV.mean, c.decimals)}<small>${c.unit}</small>`;
      card.axisHi.textContent = nf(w.axisHi, c.decimals);
      card.axisLo.textContent = nf(w.axisLo, c.decimals);
      card.t0.textContent = t0;
      card.tEnd.textContent = t1;
      card.foot.innerHTML =
        `μ ${nf(w.mean, c.decimals)} · σ ${nf(w.std, c.decimals + 1)}` + (w.exceedances ? ` · <span class="badge">⚠ ${w.exceedances.toLocaleString('en-US')} over redline</span>` : '');
      card.root.classList.toggle('alarm', w.exceedances > 0);
      // Redline label height comes from the GPU (0 = bottom, 1 = top); CSS places it.
      for (const [el, frac, v, label] of [[card.redHi, w.limitHiFrac, c.limits.hi, 'HI'], [card.redLo, w.limitLoFrac, c.limits.lo, 'LO']] as const) {
        el.hidden = frac === null;
        if (frac !== null) {
          el.style.setProperty('--frac', String(frac));
          el.textContent = `REDLINE ${label} ${v}`;
        }
      }
      if (w.exceedances > 0 && w.firstExceedanceAgo !== null) {
        const ago = w.firstExceedanceAgo;
        const lim = Number.isFinite(c.limits.hi) && w.max > c.limits.hi ? `> ${c.limits.hi}` : `< ${c.limits.lo}`;
        alarms.push(`<li class="alarm"><span class="icon" aria-hidden="true">⚠</span><span><b>${c.tag}</b> ${lim} ${c.unit} <span class="detail">· ${w.exceedances.toLocaleString('en-US')} samples · first ${ago.toFixed(2)} s ${v.live ? 'ago' : 'before the playhead'} · peak ${nf(Number.isFinite(c.limits.hi) && w.max > c.limits.hi ? w.max : w.min, c.decimals)}</span></span></li>`);
      }
      const row = rows[ch];
      row.classList.toggle('alarm', w.exceedances > 0);
      const cells = row.children;
      cells[1].textContent = nf(nowV.mean, c.decimals);
      cells[2].textContent = nf(w.mean, c.decimals);
      cells[3].textContent = nf(w.std, c.decimals + 1);
      cells[4].textContent = nf(w.min, c.decimals);
      cells[5].textContent = nf(w.max, c.decimals);
    });
    $('redline-window').textContent = v.live ? `· last ${windowS.toFixed(1)} s` : `· ${windowS.toFixed(1)} s to T+ ${clock(endT)}`;
    $('redlines').innerHTML = alarms.length ? alarms.join('') : '<li class="ok"><span class="icon" aria-hidden="true">✓</span>No exceedances in window</li>';
    // the stand's discretes at the last sample of the readout: the playhead when reviewing
    const at = r.view.end - 1;
    const since = standLog.standSince(at);
    const stand = { reported: standLog.reported, state: standLog.stateAt(at), forSeconds: since === null ? null : (r.view.end - since) / engine.sampleRate };
    renderStandBadge(standBadge, stand, v.live);
    schem.update(r, stand);
    showAnomalies(detector.activeAt(at), v.live, endT);
  }

  /** The detector's anomalies at the readout's last sample (now, or the playhead) on every view. */
  let detKey: string | null = null;
  let listKey: string | null = null;
  function showAnomalies(active: Anomaly[], live: boolean, endT: number) {
    if (detecting) schem.setAnomalies(active);
    for (const card of cards) {
      // anomalies name their channels by id; a card shows those on its channel of this spec
      const mine = active.filter((a) => a.channelIds.some((id) => set.index(id) === card.spec.channel));
      const key = mine.map((a) => `${a.id}:${shownSeverity(a)}`).join(',');
      if (key === card.anomKey) continue;
      card.anomKey = key;
      card.anom.hidden = mine.length === 0;
      card.root.classList.toggle('anomalous', mine.length > 0);
      if (!mine.length) continue;
      const sev = worstOf(mine.map((a) => ({ ...a, severity: shownSeverity(a) })))!;
      card.anom.className = `anom-btn ${sev}`;
      card.anom.dataset.anoms = mine.map((a) => a.id).join(',');
      card.anom.innerHTML = `${sevIcon(sev)}${mine.length > 1 ? `<span>${mine.length}</span>` : ''}`;
      card.anom.title = `${mine.map((a) => `${a.title}. ${causeSummary(a)}`).join('\n')}\nClick to inspect`;
      card.anom.setAttribute('aria-label', `${mine.length} anomal${mine.length === 1 ? 'y' : 'ies'} on ${CHANNELS[card.spec.channel].tag}: inspect`);
    }
    // Telemetry's detector panel
    $('det-when').textContent = live ? '· now' : `· at T+ ${clock(endT)}`;
    const row = (a: Anomaly) =>
      `<li><button type="button" class="anom-row" data-anoms="${a.id}">${sevIcon(shownSeverity(a))}<span><b>${a.title}</b><span class="muted">${causeSummary(a)}</span></span><span class="go">Inspect →</span></button></li>`;
    const dk = `${live}|${detector.anomalies.length}|` + active.map((a) => `${a.id}:${shownSeverity(a)}:${causeSummary(a)}`).join('|');
    if (!detecting) {
      if (detKey !== 'n/a') {
        detKey = 'n/a';
        $('det-list').innerHTML = built?.errors.length
          ? `<li class="ok"><span class="icon" aria-hidden="true">⚠</span><span>The failure library of ${esc(set.spec.name)} has errors, so the detector is off (redlines are still checked):<span class="muted mono det-errs">${built.errors.map(esc).join('<br>')}</span></span></li>`
          : `<li class="ok"><span class="icon" aria-hidden="true">ℹ</span>${esc(set.spec.name)} has no failure library, so there is no failure detector. Redlines are still checked.</li>`;
      }
    } else if (dk !== detKey) {
      detKey = dk;
      $('det-list').innerHTML = active.length
        ? active.map(row).join('')
        : `<li class="ok"><span class="icon" aria-hidden="true">✓</span>No anomalies ${live ? 'now' : 'at the playhead'}${detector.anomalies.length ? ` · ${detector.anomalies.length} this run, in the Log tab` : ''}</li>`;
    }
    // the Log tab's badge counts what is open now, whatever the playhead shows
    const open = detector.open;
    const badge = $('log-badge');
    badge.hidden = open.length === 0;
    badge.className = `tab-badge ${worstOf(open) ?? ''}`;
    badge.textContent = String(open.length);
    badge.title = `${open.length} anomal${open.length === 1 ? 'y' : 'ies'} open now`;
    if (view === 'log') {
      logView.render();
      const all = detector.anomalies;
      const lk = all.map((a) => `${a.id}:${shownSeverity(a)}:${a.end}:${causeSummary(a)}`).join('|');
      if (lk !== listKey) {
        listKey = lk;
        $('anoms-count').textContent = all.length ? `· ${all.length} · ${open.length} open` : '';
        $('anom-list').innerHTML = all.length
          ? all
              .slice()
              .reverse()
              .map((a) => `<li class="${a.end === null ? '' : 'cleared'}"><button type="button" class="anom-row" data-anoms="${a.id}">${sevIcon(shownSeverity(a))}<span><b>${a.title}</b><span class="muted">T+ ${clock(a.start / engine.sampleRate)}${a.end === null ? ' · open' : ` → ${clock(a.end / engine.sampleRate)}`} · ${causeSummary(a)}</span></span><span class="go">Inspect →</span></button></li>`)
              .join('')
          : '<li class="ok"><span class="icon" aria-hidden="true">✓</span>None so far</li>';
      }
    }
    inspector.refresh();
  }

  /** No source: blank every readout rather than show zeros that look like measurements. */
  let cleared = false;
  function clearReadouts() {
    if (cleared) return;
    cleared = true;
    for (const el of $('kpis').querySelectorAll('.kpi-value')) el.textContent = '—';
    for (const card of cards) {
      card.now.textContent = '—';
      card.foot.textContent = '';
      card.root.classList.remove('alarm', 'nodata');
    }
    for (const row of rows) for (let i = 1; i <= 5; i++) row.children[i].textContent = '';
    $('spec-peak').textContent = '';
    renderStandBadge(standBadge, null, true);
    showAnomalies([], true, 0);
  }
  hub.on((e) => {
    if (e.type === 'active') cleared = false;
  });

  function updateTooltip(r: Readout) {
    if (!hover || !r.probe || r.probe.channel !== hover.card.spec.channel) return;
    const c = CHANNELS[r.probe.channel];
    const p = r.probe;
    const ago = p.secondsAgo;
    const value = !p.valid ? 'no data' : Math.abs(p.max - p.min) < 10 ** -c.decimals ? `${nf(p.min, c.decimals)} ${c.unit}` : `${nf(p.min, c.decimals)} … ${nf(p.max, c.decimals)} ${c.unit}`;
    const at = r.view.live ? `−${ago.toFixed(3)} s` : `T+ ${clock(r.view.end / engine.sampleRate - ago, 3)}`;
    tooltip.innerHTML = `<div class="t-head">${c.tag} · ${at}</div>${value}`;
    tooltip.hidden = false;
    tooltip.style.left = `${hover.x + 14}px`;
    tooltip.style.top = `${hover.y + 14}px`;
  }

  requestAnimationFrame(frame);
}

/** Run time as "12.34 s", "4:05.6" or "1:02:03.4". */
function clock(s: number, decimals = 2): string {
  if (!(s >= 0)) return '—';
  if (s < 60) return `${s.toFixed(decimals)} s`;
  const tenths = Math.round(s * 10);
  const h = Math.floor(tenths / 36000);
  const m = Math.floor((tenths % 36000) / 600);
  const sec = ((tenths % 600) / 10).toFixed(1).padStart(4, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** A duration as "12.8 ms" or "1.6 s". */
function ms(s: number): string {
  return s < 1 ? `${+(s * 1000).toFixed(1)} ms` : `${+s.toFixed(2)} s`;
}

function unsupported(detail: string) {
  $('app').hidden = true;
  $('timeline').hidden = true;
  $('unsupported').hidden = false;
  $('unsupported-detail').textContent = detail;
}

start().catch((e) => unsupported(String(e?.message ?? e)));
