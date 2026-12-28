/**
 * Game Master page: pick failures from the library, tune them, and send them
 * to the viewer, which runs the simulator. This page keeps no fault state of
 * its own; it renders whatever the viewer reports back.
 */
import {
  CATEGORIES,
  FAULTS,
  FAULT_BY_KIND,
  describeParams,
  describeTiming,
  type FaultDef,
  type FaultSnapshot,
  type FaultSpec,
  type FaultTiming,
  type ParamDef,
  type ParamValue,
} from '../sim/faults';
import { PHASES, type TestMode } from '../sim/hotfire';
import { GM_CHANNEL, HEARTBEAT_MS, TIMEOUT_MS, type GmToViewer, type ViewerState, type ViewerToGm } from './gm-link';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const channel = new BroadcastChannel(GM_CHANNEL);
const send = (m: GmToViewer) => channel.postMessage(m);
const newUid = () => `gm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// ── link to the viewer ──────────────────────────────────────────────────────
let viewer: ViewerState | null = null;
let viewerSeen = 0;
const linked = () => viewer !== null && performance.now() - viewerSeen < TIMEOUT_MS;

channel.onmessage = (e: MessageEvent<ViewerToGm>) => {
  const m = e.data;
  if (m.type === 'bye') {
    if (viewer?.viewerId === m.viewerId) viewer = null;
    renderLink();
    return;
  }
  if (m.type !== 'state') return;
  // follow one viewer; switch only if the one we follow has gone quiet
  if (viewer && viewer.viewerId !== m.viewerId && linked()) return;
  viewer = m;
  viewerSeen = performance.now();
  renderLink();
  renderFaults();
};
setInterval(() => {
  send({ type: 'hello' });
  if (!linked()) renderLink();
}, HEARTBEAT_MS);
send({ type: 'hello' });

// a separate window, not a tab: browsers pause animation in hidden tabs, which would freeze the viewer
const openViewer = () => window.open('./index.html', 'hotfire-viewer', 'popup,width=1440,height=900');
$('gm-open-viewer').addEventListener('click', openViewer);
$('gm-banner-open').addEventListener('click', openViewer);

const modeSelect = $<HTMLSelectElement>('gm-mode');
modeSelect.innerHTML =
  '<option value="auto">Full sequence (loop)</option>' + PHASES.map((p) => `<option value="${p.id}">Hold: ${p.label}</option>`).join('');
modeSelect.addEventListener('change', () => send({ type: 'mode', mode: modeSelect.value as TestMode }));

function renderLink() {
  const ok = linked();
  $('gm-link').classList.toggle('linked', ok);
  $('gm-banner').hidden = ok;
  $('gm-link-text').textContent = ok ? `Viewer linked · ${viewer!.paused ? 'PAUSED · ' : ''}${viewer!.phase}` : 'No viewer open';
  $('gm-link-time').textContent = ok ? `T+${viewer!.t.toFixed(1)} s` : '';
  modeSelect.disabled = !ok;
  if (ok && document.activeElement !== modeSelect) modeSelect.value = viewer!.mode;
  document.querySelectorAll<HTMLButtonElement>('button[data-needs-viewer]').forEach((b) => (b.disabled = !ok));
}

// ── fault library ───────────────────────────────────────────────────────────
interface Card {
  def: FaultDef;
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
    <div class="inline-row"><input type="number" id="${id}-delay" data-t="delayS" min="0" max="120" step="0.5" value="${t.delayS}"><span class="unit muted">s before the start condition is checked</span></div>
    <label for="${id}-ramp">Onset</label>
    <div class="inline-row"><input type="number" id="${id}-ramp" data-t="rampS" min="0" max="60" step="0.1" value="${t.rampS}"><span class="unit muted">s to reach full strength (0 = sudden)</span></div>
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

function buildCard(def: FaultDef): Card {
  const root = document.createElement('article');
  root.className = 'fault-card';
  root.dataset.kind = def.kind;
  const id = `f-${def.kind}`;
  root.innerHTML = `
    <div class="fc-head"><h3>${esc(def.name)}</h3><span class="fc-live" hidden></span><button type="button" class="primary" data-needs-viewer disabled>Inject</button></div>
    <p class="fc-summary">${esc(def.summary)}</p>
    <details>
      <summary>Customise</summary>
      <div class="fc-form">${def.params.map((p) => paramControl(p, `${id}-${p.key}`)).join('')}${timingControls(def.timing, id)}</div>
      <p class="fc-clues"><b>The operator should see:</b> ${esc(def.clues)}</p>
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
for (const cat of CATEGORIES) {
  const h = document.createElement('h2');
  h.className = 'gm-cat';
  h.textContent = cat;
  const grid = document.createElement('div');
  grid.className = 'gm-grid';
  for (const def of FAULTS.filter((f) => f.category === cat)) {
    const card = buildCard(def);
    cards.push(card);
    grid.append(card.root);
  }
  library.append(h, grid);
}

// ── random fault ────────────────────────────────────────────────────────────
const randomBtn = $<HTMLButtonElement>('gm-random');
randomBtn.dataset.needsViewer = '';
randomBtn.addEventListener('click', () => {
  const def = FAULTS[Math.floor(Math.random() * FAULTS.length)];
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
clearAll.dataset.needsViewer = '';
clearAll.addEventListener('click', () => send({ type: 'clear-all' }));

// ── injected faults ─────────────────────────────────────────────────────────
function stateLabel(f: FaultSnapshot, now: number): string {
  if (f.state === 'active') return `ACTIVE ${f.activeFor!.toFixed(1)} s`;
  if (f.state === 'ended') return f.activeFor === null ? 'CANCELLED' : `ENDED after ${f.activeFor.toFixed(1)} s`;
  const wait = f.timing.delayS - (now - f.addedAt);
  if (wait > 0) return `ARMED · ${wait.toFixed(1)} s`;
  if (f.timing.start === 'next-ignition') return 'ARMED · next ignition';
  return f.timing.start === 'firing' ? 'ARMED · next firing' : 'ARMED';
}

function faultItem(f: FaultSnapshot, now: number): string {
  const def = FAULT_BY_KIND[f.kind];
  const icon = f.state === 'active' ? '●' : f.state === 'armed' ? '◔' : '○';
  return `<li class="gm-fault ${f.state}">
    <div class="gf-head"><b>${esc(def.name)}</b><span class="gf-state"><span aria-hidden="true">${icon}</span> ${stateLabel(f, now)}</span>${
      f.state !== 'ended' ? `<button type="button" data-clear="${esc(f.uid)}">Clear</button>` : ''
    }</div>
    ${def.params.length ? `<div class="gf-params">${esc(describeParams(f))}</div>` : ''}
    <div class="gf-timing">${esc(describeTiming(f.timing))}${f.source === 'viewer' ? ' · from the viewer’s button' : ''}</div>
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
  if (now - lastRender < 200 || !viewer) return;
  lastRender = now;
  const live = viewer.faults.filter((f) => f.state !== 'ended');
  const ended = viewer.faults.filter((f) => f.state === 'ended').slice(0, 12);
  $('gm-active-count').textContent = live.length ? `· ${live.filter((f) => f.state === 'active').length} active, ${live.filter((f) => f.state === 'armed').length} armed` : '';
  activeEl.innerHTML = live.length ? live.map((f) => faultItem(f, viewer!.t)).join('') : '<li class="empty">None. Pick a fault from the library and press Inject.</li>';
  activeEl.querySelectorAll('li').forEach((li) => {
    const uid = li.querySelector<HTMLElement>('[data-clear]')?.dataset.clear;
    if (uid && openClues.has(uid)) li.querySelector('details')!.open = true;
  });
  historyEl.innerHTML = ended.length ? ended.map((f) => faultItem(f, viewer!.t)).join('') : '<li class="empty">Nothing yet.</li>';
  // mark library cards whose fault is live
  for (const c of cards) {
    const n = live.filter((f) => f.kind === c.def.kind).length;
    c.root.classList.toggle('live', n > 0);
    const tag = c.root.querySelector<HTMLElement>('.fc-live')!;
    tag.hidden = n === 0;
    tag.textContent = n > 1 ? `${n} LIVE` : 'LIVE';
  }
}

renderLink();
activeEl.innerHTML = '<li class="empty">Waiting for the viewer…</li>';
historyEl.innerHTML = '<li class="empty">Nothing yet.</li>';
