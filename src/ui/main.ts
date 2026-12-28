import { CHANNELS, CH, NUM_CH, type Group } from '../config/channels';
import { GpuContext } from '../gpu/context';
import { TelemetryEngine, type Readout } from '../gpu/engine';
import { ChartRenderer, type ChartSpec } from '../gpu/charts';
import { HotFireSimulator, PHASES, SEQUENCE_PERIOD_S, type TestMode } from '../sim/hotfire';
import { GM_CHANNEL, HEARTBEAT_MS, TIMEOUT_MS, type GmToViewer, type ViewerToGm } from './gm-link';
import { Schematic } from './schematic';
import { COMPONENT_BY_ID, type ComponentId } from './schematic-model';
import { nf, hexToRgb } from './format';

const SAMPLE_RATE = 20_000; // per channel
const CAPACITY = 1 << 19; // ring: 524,288 samples per channel ≈ 26 s
const MAX_CHUNK = 4000; // ≤ 0.2 s of data ingested per frame
const FFT_SIZE = 4096;
const NOW_SAMPLES = Math.round(0.05 * SAMPLE_RATE); // "now" readouts = mean of the last 50 ms

/** Dark-mode categorical slots, validated as a set (see README). Facility uses neutral grey. */
const GROUP_COLORS: Record<Group, string> = {
  pressure: '#338ced',
  thrust: '#e76624',
  flow: '#00a888',
  temperature: '#d28e05',
  derived: '#e24d8b',
  vibration: '#9887ef',
  facility: '#9c9c9c',
};
const GROUP_TITLES: Array<[Group, string]> = [
  ['derived', 'Performance (computed per sample on GPU)'],
  ['pressure', 'Pressures'],
  ['thrust', 'Thrust'],
  ['flow', 'Propellant flow'],
  ['temperature', 'Temperatures'],
  ['vibration', 'Vibration'],
  ['facility', 'Facility'],
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function start() {
  if (!('gpu' in navigator)) return unsupported('navigator.gpu is undefined.');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return unsupported('requestAdapter() returned null.');
  const device = await adapter.requestDevice();
  device.lost.then((info) => console.error('GPU device lost:', info.message));
  device.addEventListener('uncapturederror', (e) => console.error('WebGPU error:', (e as GPUUncapturedErrorEvent).error.message));

  const ctx = new GpuContext(device);
  const engine = new TelemetryEngine(ctx, { sampleRate: SAMPLE_RATE, capacity: CAPACITY, maxChunk: MAX_CHUNK, fftSize: FFT_SIZE });
  const renderer = new ChartRenderer(ctx, navigator.gpu.getPreferredCanvasFormat());
  const sim = new HotFireSimulator(SAMPLE_RATE, Date.now() & 0xffff);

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
  }
  const cards: Card[] = [];
  const chartsEl = $('charts');
  for (const [group, title] of GROUP_TITLES) {
    const color = GROUP_COLORS[group];
    const h = document.createElement('div');
    h.className = 'group-title';
    h.innerHTML = `<span class="swatch" style="background:${color}"></span>${title}`;
    chartsEl.append(h);
    CHANNELS.forEach((c, ch) => {
      if (c.group !== group) return;
      const root = document.createElement('article');
      root.className = 'chart';
      root.innerHTML = `
        <div class="chart-head"><span class="chart-tag">${c.tag}</span><span class="chart-name">${c.name}</span><span class="chart-now">—</span></div>
        <div class="chart-body">
          <canvas aria-label="${c.name} strip chart"></canvas>
          <div class="axis-y"><span>—</span><span>—</span></div>
          <div class="redline-label" hidden></div><div class="redline-label" hidden></div>
          <div class="crosshair" hidden></div>
        </div>
        <div class="chart-foot"><span class="t0"></span><span class="foot-stats"></span><span>now</span></div>`;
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
      };
      cards.push(card);
      attachHover(card);
    });
  }
  const specCanvas = $<HTMLCanvasElement>('spectrum');

  // Engine schematic tab: live drawing + inspector with GPU strip charts.
  const schem = new Schematic($('schem-host'), $('schem-legend'), $('inspector'), $('schem-alarms'), {
    colorOf: (ch) => GROUP_COLORS[CHANNELS[ch].group],
    onLayout: () => {
      renderer.prune(); // free the GPU contexts of the inspector charts it just replaced
      resize();
    },
  });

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
  resize();

  // ── view tabs ─────────────────────────────────────────────────────────────
  type View = 'telemetry' | 'schematic';
  const tabs: Record<View, HTMLElement> = { telemetry: $('tab-telemetry'), schematic: $('tab-schematic') };
  let view: View = 'telemetry';
  const showView = (v: View, focus = false) => {
    view = v;
    for (const k of Object.keys(tabs) as View[]) {
      const on = k === v;
      tabs[k].setAttribute('aria-selected', String(on));
      tabs[k].tabIndex = on ? 0 : -1;
      $(`view-${k}`).hidden = !on;
    }
    if (focus) tabs[v].focus();
    schem.visible = v === 'schematic';
    history.replaceState(null, '', v === 'schematic' ? '#schematic' : location.pathname + location.search);
    resize();
  };
  for (const k of Object.keys(tabs) as View[]) {
    tabs[k].addEventListener('click', () => showView(k));
    tabs[k].addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') showView(k === 'telemetry' ? 'schematic' : 'telemetry', true);
    });
  }
  // Deep links: #schematic opens the schematic tab; #schematic/<part> also opens that part's inspector.
  if (location.hash.startsWith('#schematic')) {
    const part = location.hash.split('/')[1];
    showView('schematic');
    if (part && part in COMPONENT_BY_ID) schem.select(part as ComponentId);
  }

  // ── controls ──────────────────────────────────────────────────────────────
  let paused = false;
  let windowSeconds = 10;
  const pauseBtn = $('btn-pause');
  pauseBtn.addEventListener('click', () => {
    paused = !paused;
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    pauseBtn.setAttribute('aria-pressed', String(paused));
  });
  $('window-seg').querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
    b.addEventListener('click', () => {
      windowSeconds = Number(b.dataset.window);
      $('window-seg').querySelectorAll('button').forEach((o) => o.setAttribute('aria-pressed', String(o === b)));
    }),
  );
  const armBtn = (id: string, a: 'hard-start' | 'fuel-starvation') => {
    const b = $(id);
    b.addEventListener('click', () => sim.inject(a));
    return () => b.classList.toggle('armed', sim.armed.includes(a));
  };
  const armUpdaters = [armBtn('btn-hardstart', 'hard-start'), armBtn('btn-starve', 'fuel-starvation')];

  // Test mode: the full sequence on a loop, or hold the stand in one phase.
  const modeSelect = $<HTMLSelectElement>('mode-select');
  modeSelect.innerHTML =
    '<option value="auto">Full sequence (loop)</option>' +
    PHASES.map((p) => `<option value="${p.id}">Hold: ${p.label}</option>`).join('');
  const applyMode = (mode: TestMode) => {
    sim.setMode(mode);
    modeSelect.value = mode;
    modeSelect.classList.toggle('held', mode !== 'auto');
  };
  modeSelect.addEventListener('change', () => applyMode(modeSelect.value as TestMode));
  // ?mode=burn (or prefire, coast, pulse, purge) starts with the stand held in that phase.
  const startMode = new URLSearchParams(location.search).get('mode');
  if (startMode && PHASES.some((p) => p.id === startMode)) applyMode(startMode as TestMode);

  // Game Master: a second page that injects faults over a BroadcastChannel. The viewer
  // reports state back but never shows which faults are active; that is the operator's job.
  const gm = new BroadcastChannel(GM_CHANNEL);
  const viewerId = Math.random().toString(36).slice(2);
  let gmSeen = -Infinity;
  gm.onmessage = (e: MessageEvent<GmToViewer>) => {
    const m = e.data;
    gmSeen = performance.now();
    if (m.type === 'add') sim.addFault(m.spec, 'gm', m.uid);
    else if (m.type === 'clear') sim.clearFault(m.uid);
    else if (m.type === 'clear-all') sim.clearAllFaults();
    else if (m.type === 'mode') applyMode(m.mode);
    if (m.type !== 'hello') reportToGm();
  };
  const reportToGm = () =>
    gm.postMessage({
      type: 'state',
      viewerId,
      t: sim.t,
      phase: sim.phase(),
      firing: sim.status().phase.valve(sim.status().tPhase) === 1,
      paused,
      mode: sim.testMode,
      faults: sim.faults,
    } satisfies ViewerToGm);
  setInterval(() => {
    reportToGm();
    $('gm-chip').hidden = performance.now() - gmSeen > TIMEOUT_MS;
  }, HEARTBEAT_MS);
  addEventListener('pagehide', () => gm.postMessage({ type: 'bye', viewerId } satisfies ViewerToGm));
  $('btn-gm').addEventListener('click', () => window.open('./gamemaster.html', 'hotfire-gm', 'popup,width=1100,height=900'));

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
  let carry = 0;
  let fpsFrames = 0;
  let fpsT0 = last;
  let fps = 0;
  let lastDom = 0;

  const frame = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    fpsFrames++;
    if (now - fpsT0 > 1000) {
      fps = (fpsFrames * 1000) / (now - fpsT0);
      fpsFrames = 0;
      fpsT0 = now;
    }

    const enc = device.createCommandEncoder();
    if (!paused) {
      carry += dt * SAMPLE_RATE;
      const n = Math.min(MAX_CHUNK, Math.floor(carry));
      carry -= n;
      if (n > 0) engine.ingest(enc, sim.generate(n), n);
    }
    // Draw only the charts on the visible tab; the GPU still reduces every channel either way.
    const strips = view === 'telemetry' ? cards.map((c) => c.spec) : schem.charts;
    const buckets = Math.max(1, ...strips.map((s) => s.canvas.width));
    if (hover) engine.probe = { channel: hover.card.spec.channel, position: hover.frac };
    engine.analyze(enc, Math.round(windowSeconds * SAMPLE_RATE), NOW_SAMPLES, buckets);
    for (const s of strips) renderer.drawStrip(enc, s, engine.envelope, engine.windowFinal, engine.buckets);
    if (view === 'telemetry') renderer.drawSpectrum(enc, specCanvas, engine.fft.amp, FFT_SIZE / 2 + 1, [-80, 20], hexToRgb(GROUP_COLORS.vibration));
    if (!paused) schem.tick(dt);
    ctx.submit(enc);
    engine.afterSubmit().catch((e) => console.error(e));

    if (engine.latest && now - lastDom > 100) {
      lastDom = now;
      updateDom(engine.latest);
    }
    if (hover && engine.latest?.probe) updateTooltip(engine.latest);
    requestAnimationFrame(frame);
  };

  // ── DOM readouts (≈10 Hz) ─────────────────────────────────────────────────
  const tbody = $('stats-table').querySelector('tbody')!;
  tbody.innerHTML = CHANNELS.map((c) => `<tr><td>${c.tag}</td><td></td><td></td><td></td><td></td><td></td></tr>`).join('');
  const rows = Array.from(tbody.querySelectorAll('tr'));

  function updateDom(r: Readout) {
    const windowS = r.window[CH.PC].windowSeconds;
    const windowN = r.window[CH.PC].n;
    const phase = sim.phase();
    $('phase-name').textContent = paused ? `PAUSED · ${phase}` : phase;
    $('phase').classList.toggle('firing', r.now[CH.VALVE].mean > 0.5);
    const st = sim.status();
    $('phase-time').textContent = st.held ? `held ${st.tPhase.toFixed(1)} s` : `T+${(sim.t % SEQUENCE_PERIOD_S).toFixed(2)} s`;
    armUpdaters.forEach((u) => u());

    const kpi = (id: string, ch: number, d: number) => ($(id).textContent = nf(r.now[ch].mean, d));
    kpi('kpi-pc', CH.PC, 1);
    kpi('kpi-thrust', CH.THRUST, 1);
    kpi('kpi-isp', CH.ISP, 1);
    kpi('kpi-of', CH.OF, 3);
    kpi('kpi-cstar', CH.CSTAR, 0);
    $('kpi-vib').textContent = r.now[CH.VALVE].mean > 0.5 || r.peak.amplitude > 0.05 ? nf(r.peak.hz, 0) : '—';

    $('tp-ingest').textContent = paused ? '0' : (SAMPLE_RATE * 16).toLocaleString('en-US');
    $('tp-reduced').textContent = `${NUM_CH} ch × ${windowN.toLocaleString('en-US')}`;
    $('tp-fps').textContent = fps.toFixed(0);
    $('spec-peak').textContent = `peak ${nf(r.peak.hz, 0)} Hz · ${nf(r.peak.amplitude, 2)} g`;

    const alarms: string[] = [];
    cards.forEach((card) => {
      const ch = card.spec.channel;
      const c = CHANNELS[ch];
      const w = r.window[ch];
      const nowV = r.now[ch];
      card.now.innerHTML = `${nf(nowV.mean, c.decimals)}<small>${c.unit}</small>`;
      card.axisHi.textContent = nf(w.axisHi, c.decimals);
      card.axisLo.textContent = nf(w.axisLo, c.decimals);
      card.root.querySelector('.t0')!.textContent = `−${windowS.toFixed(1)} s`;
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
        alarms.push(`<li class="alarm"><span class="icon" aria-hidden="true">⚠</span><span><b>${c.tag}</b> ${lim} ${c.unit} <span class="detail">· ${w.exceedances.toLocaleString('en-US')} samples · first ${ago.toFixed(2)} s ago · peak ${nf(Number.isFinite(c.limits.hi) && w.max > c.limits.hi ? w.max : w.min, c.decimals)}</span></span></li>`);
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
    $('redline-window').textContent = `· last ${windowS.toFixed(1)} s`;
    $('redlines').innerHTML = alarms.length ? alarms.join('') : '<li class="ok"><span class="icon" aria-hidden="true">✓</span>No exceedances in window</li>';
    schem.update(r);
  }

  function updateTooltip(r: Readout) {
    if (!hover || !r.probe || r.probe.channel !== hover.card.spec.channel) return;
    const c = CHANNELS[r.probe.channel];
    const p = r.probe;
    const ago = p.secondsAgo;
    const value = !p.valid ? 'no data' : Math.abs(p.max - p.min) < 10 ** -c.decimals ? `${nf(p.min, c.decimals)} ${c.unit}` : `${nf(p.min, c.decimals)} … ${nf(p.max, c.decimals)} ${c.unit}`;
    tooltip.innerHTML = `<div class="t-head">${c.tag} · −${ago.toFixed(3)} s</div>${value}`;
    tooltip.hidden = false;
    tooltip.style.left = `${hover.x + 14}px`;
    tooltip.style.top = `${hover.y + 14}px`;
  }

  requestAnimationFrame(frame);
}

function unsupported(detail: string) {
  $('app').hidden = true;
  $('unsupported').hidden = false;
  $('unsupported-detail').textContent = detail;
}

start().catch((e) => unsupported(String(e?.message ?? e)));
