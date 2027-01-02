/**
 * The Game Master's "Operator console" tab: the control screen a test-stand operator
 * works from. It sends commands to the stand controller in the simulation worker
 * (sim/console.ts) and draws the state the worker reports back. It never changes the
 * stand itself, so what it shows is what the controller actually did, refusals included.
 */
import { standValves } from '../shared/stand';
import type { EngineSpec } from '../shared/spec/types';
import {
  STATE_LABEL,
  describeSequence,
  type ConsoleCommand,
  type ConsoleSnapshot,
  type FireSequence,
  type StandState,
} from './sim/console';
import type { SimState } from './worker-link';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);


const STATE_ICON: Record<StandState, string> = { safe: '●', armed: '▲', countdown: '◔', firing: '✹', postfire: '◌', abort: '■' };

function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`;
}

/** The console tab for a spec whose simulation has an operator console (`simulation.console`). */
export function initConsole(spec: EngineSpec, send: (c: ConsoleCommand) => void, setMode: (mode: 'console' | 'auto') => void) {
  let snap: ConsoleSnapshot | null = null;
  const def = spec.simulation?.console;
  const words = standValves(spec);
  const VALVES = (def?.valves ?? []).map((v) => ({ ...words[v.tag], purge: !!v.purge }));
  const SETPOINTS = def?.setpoints ?? [];
  const channels = new Map([...spec.sensors, ...spec.derived].map((c) => [c.id, c]));
  const rms = new Set(def?.rms ?? []);
  const cmd = (c: ConsoleCommand) => () => send(c);

  // ── firing control ────────────────────────────────────────────────────────
  $('op-take').addEventListener('click', () => setMode(snap?.inControl ? 'auto' : 'console'));
  $('op-key').addEventListener('click', () => send({ cmd: 'key', on: !snap?.key }));
  $('op-area').addEventListener('click', () => send({ cmd: 'area-clear', on: !snap?.areaClear }));
  $('op-arm').addEventListener('click', cmd({ cmd: 'arm' }));
  $('op-disarm').addEventListener('click', cmd({ cmd: 'disarm' }));
  $('op-fire-btn').addEventListener('click', cmd({ cmd: 'fire' }));
  $('op-hold').addEventListener('click', () => send({ cmd: snap?.held ? 'resume' : 'hold' }));
  $('op-abort').addEventListener('click', cmd({ cmd: 'abort' }));
  $('op-reset').addEventListener('click', cmd({ cmd: 'reset' }));
  // Esc aborts while the console tab is showing and has the stand: abort is always the safe direction.
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || $('gm-tab-console').hidden || !snap?.inControl) return;
    e.preventDefault();
    send({ cmd: 'abort' });
  });

  // ── permissives (fixed list; built on the first snapshot) ─────────────────
  const permList = $('op-perms');
  const permRows = new Map<string, HTMLLIElement>();

  // ── plumbing ──────────────────────────────────────────────────────────────
  const valveBody = $('op-valves').querySelector('tbody')!;
  const valveRows = new Map<string, { state: HTMLElement; btn: HTMLButtonElement; row: HTMLTableRowElement }>();
  const mainRow = document.createElement('tr');
  mainRow.className = 'op-main-valve';
  mainRow.innerHTML = `<td class="mono">${esc(def?.mainValve.tag ?? '')}</td><td>${esc(def?.mainValve.name ?? '')} <span class="muted">· sequencer only</span></td><td><span class="op-lamp"></span><span class="op-vstate"></span></td><td></td>`;
  valveBody.append(mainRow);
  for (const v of VALVES) {
    const row = document.createElement('tr');
    row.innerHTML = `<td class="mono">${v.tag}</td><td>${esc(v.name)}</td><td><span class="op-lamp"></span><span class="op-vstate"></span></td><td><button type="button"></button></td>`;
    const btn = row.querySelector('button')!;
    btn.addEventListener('click', () => snap && send({ cmd: 'valve', valve: v.tag, open: !snap.valves[v.tag] }));
    valveBody.append(row);
    valveRows.set(v.tag, { state: row.querySelector('.op-vstate')!, btn, row });
  }

  const sp = $('op-setpoints');
  sp.innerHTML = SETPOINTS
    .map(
      (p, i) => `<form class="op-sp" data-id="${esc(p.id)}">
        <label for="op-sp-${i}">${esc(p.label)}</label>
        <span class="op-in"><input type="number" id="op-sp-${i}" min="${p.min}" max="${p.max}" step="${p.step ?? 1}"><span class="unit">${esc(p.unit)}</span></span>
        <button type="submit">Set</button>
        <span class="muted op-sp-now"></span>
      </form>`,
    )
    .join('');
  sp.querySelectorAll<HTMLFormElement>('form').forEach((f) => {
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      send({ cmd: 'setpoint', id: f.dataset.id!, value: Number(f.querySelector('input')!.value) });
      f.querySelector('input')!.dataset.dirty = '';
    });
    f.querySelector('input')!.addEventListener('input', (e) => ((e.target as HTMLInputElement).dataset.dirty = '1'));
  });

  // ── sequence ──────────────────────────────────────────────────────────────
  const seqForm = $<HTMLFormElement>('op-seq');
  // a stand that only fires steady burns offers no pulse trains; the longest burn is the spec's
  seqForm.querySelector<HTMLElement>('.op-profile')!.hidden = def?.sequence?.pulse === false;
  (seqForm.elements.namedItem('burnS') as HTMLInputElement).max = String(def?.sequence?.maxBurnS ?? 30);
  let seqDirty = false;
  const readSeq = (): FireSequence => {
    const f = new FormData(seqForm);
    return {
      profile: f.get('profile') === 'pulse' ? 'pulse' : 'steady',
      burnS: Number(f.get('burnS')),
      pulseOnMs: Number(f.get('pulseOnMs')),
      pulseOffMs: Number(f.get('pulseOffMs')),
      pulses: Number(f.get('pulses')),
      countdownS: Number(f.get('countdownS')),
    };
  };
  const showProfile = () => {
    const p = readSeq().profile;
    seqForm.querySelectorAll<HTMLElement>('[data-for]').forEach((el) => (el.hidden = el.dataset.for !== p));
  };
  const fillSeq = (s: FireSequence) => {
    (seqForm.elements.namedItem('profile') as RadioNodeList).value = s.profile;
    for (const k of ['burnS', 'pulseOnMs', 'pulseOffMs', 'pulses', 'countdownS'] as const) (seqForm.elements.namedItem(k) as HTMLInputElement).value = String(s[k]);
    showProfile();
  };
  seqForm.addEventListener('input', () => {
    seqDirty = true;
    showProfile();
  });
  seqForm.addEventListener('submit', (e) => {
    e.preventDefault();
    send({ cmd: 'sequence', seq: readSeq() });
    seqDirty = false;
  });

  // ── readouts ──────────────────────────────────────────────────────────────
  const readEl = $('op-readouts');
  const READOUTS = (def?.readouts ?? []).filter((id) => channels.has(id));
  readEl.innerHTML = READOUTS.map((ch) => {
    const c = channels.get(ch)!;
    const unit = rms.has(ch) ? `${c.unit} rms` : c.unit;
    return `<div class="op-tile" data-ch="${esc(ch)}" title="${esc(c.name)}"><span class="op-tag">${esc(c.tag ?? c.id)}</span><span class="op-val mono">—</span><span class="op-unit">${esc(unit)}</span><span class="op-flag" hidden>▲ redline</span></div>`;
  }).join('');
  const tiles = READOUTS.map((ch) => ({ ch, el: readEl.querySelector<HTMLElement>(`[data-ch="${ch}"]`)! }));

  // ── redlines (built on the first snapshot) ────────────────────────────────
  const rlBody = $('op-redlines').querySelector('tbody')!;
  const rlRows = new Map<string, { live: HTMLElement; status: HTMLElement; box: HTMLInputElement; row: HTMLTableRowElement }>();

  const logEl = $('op-log');
  let lastLogKey = '';

  function build(s: ConsoleSnapshot) {
    for (const p of s.permissives) {
      const li = document.createElement('li');
      li.innerHTML = `<span class="op-pi" aria-hidden="true"></span><span class="op-pl">${esc(p.label)}</span><span class="op-pd muted"></span>`;
      permList.append(li);
      permRows.set(p.id, li);
    }
    for (const r of s.redlines) {
      const row = document.createElement('tr');
      const limit = `${r.kind === 'hi' ? '>' : '<'} ${r.limit}${r.unit ? ' ' + r.unit : ''}`;
      row.innerHTML = `<td><span class="mono">${esc(r.tag)}</span> <span class="muted">${esc(r.label)}</span></td><td class="mono">${esc(limit)}</td><td class="mono op-rl-live">—</td><td class="op-rl-status"></td><td><input type="checkbox" aria-label="Redline ${esc(r.tag)} ${r.kind} enabled"></td>`;
      const box = row.querySelector('input')!;
      box.addEventListener('change', () => send({ cmd: 'redline', id: r.id, enabled: box.checked }));
      rlBody.append(row);
      rlRows.set(r.id, { live: row.querySelector('.op-rl-live')!, status: row.querySelector('.op-rl-status')!, box, row });
    }
    fillSeq(s.seq);
  }

  function render(state: SimState) {
    const s = state.console;
    if (!s) return; // a spec simulation has no operator console
    if (!snap) build(s);
    snap = s;
    const ctl = s.inControl;
    const st = s.state;
    const locked = st !== 'safe' && st !== 'abort';

    // annunciator
    const box = $('op-state');
    box.dataset.state = ctl ? st : 'auto';
    $('op-state-icon').textContent = ctl ? STATE_ICON[st] : '○';
    $('op-state-text').textContent = ctl ? `${STATE_LABEL[st]}${s.held ? ' · HOLD' : ''}` : 'AUTOMATIC SEQUENCE';
    $('op-clock').textContent = ctl ? s.clock : state.clock;
    $('op-loaded').textContent = `${describeSequence(s.seq)} · T−${s.seq.countdownS} s`;
    $('op-control').classList.toggle('in-control', ctl);
    $('op-control-text').textContent = ctl
      ? 'You have the stand.'
      : 'The automatic sequence has the stand.';
    $('op-take').textContent = ctl ? 'Return to automatic sequence' : 'Take control';
    $('op-take').classList.toggle('primary', !ctl);
    $('op-take').toggleAttribute('disabled', ctl && st !== 'safe' && st !== 'abort');
    $('op-take').title = ctl && locked ? 'Return the stand to SAFE first' : '';
    const reason = $('op-abort-reason');
    reason.hidden = !(ctl && st === 'abort' && s.abortReason);
    if (!reason.hidden) reason.textContent = `■ ABORT: ${s.abortReason}`;
    $('gm-tab-console').classList.toggle('op-off', !ctl);

    // firing control
    const sw = (id: string, on: boolean, text: string) => {
      $(id).setAttribute('aria-checked', String(on));
      $(`${id}-text`).textContent = text;
      $<HTMLButtonElement>(id).disabled = !ctl;
    };
    sw('op-key', s.key, s.key ? 'ON' : 'OFF');
    sw('op-area', s.areaClear, s.areaClear ? 'confirmed' : 'not confirmed');
    const btn = (id: string, enabled: boolean) => ($<HTMLButtonElement>(id).disabled = !ctl || !enabled);
    btn('op-arm', s.armable);
    btn('op-disarm', st === 'armed');
    btn('op-fire-btn', st === 'armed');
    btn('op-hold', st === 'countdown');
    $('op-hold').textContent = s.held ? 'RESUME' : 'HOLD';
    btn('op-abort', true);
    btn('op-reset', st === 'abort');
    $('op-fire-btn').classList.toggle('ready', ctl && st === 'armed');

    // permissives
    let met = 0;
    for (const p of s.permissives) {
      const li = permRows.get(p.id)!;
      li.classList.toggle('ok', p.ok);
      li.querySelector('.op-pi')!.textContent = p.ok ? '✓' : '✕';
      li.querySelector('.op-pd')!.textContent = p.detail;
      (li.querySelector('.op-pd') as HTMLElement).hidden = !p.detail;
      if (p.ok) met++;
    }
    const checked = st === 'safe' || st === 'armed' || st === 'countdown';
    $('op-perm-count').textContent = checked ? `· ${met} of ${s.permissives.length} met` : '';
    permList.classList.toggle('idle', !checked);

    // plumbing
    const lamp = (row: HTMLElement, on: boolean, text: string, auto = false) => {
      row.querySelector('.op-lamp')!.className = `op-lamp${on ? ' on' : ''}${auto ? ' auto' : ''}`;
      row.querySelector('.op-vstate')!.textContent = text;
    };
    lamp(mainRow, s.mainValve === 1, s.mainValve === 1 ? 'OPEN' : 'CLOSED');
    mainRow.classList.toggle('firing', s.mainValve === 1);
    for (const v of VALVES) {
      const r = valveRows.get(v.tag)!;
      const open = s.valves[v.tag];
      const auto = v.purge && s.purgeAuto && !open;
      lamp(r.row, open || auto, auto ? `${v.on} · AUTO` : open ? v.on : v.off, auto);
      // a pump (ON / OFF) starts and stops; a valve opens and closes
      const pump = v.on === 'ON';
      r.btn.textContent = open ? (pump ? 'Stop' : 'Close') : pump ? 'Start' : 'Open';
      r.btn.disabled = !ctl || locked;
    }
    sp.querySelectorAll<HTMLFormElement>('form').forEach((f) => {
      const id = f.dataset.id!;
      const input = f.querySelector('input')!;
      if (!input.dataset.dirty && document.activeElement !== input) input.value = String(s.setpoints[id]);
      f.querySelector('.op-sp-now')!.textContent = `set ${s.setpoints[id]}`;
      input.disabled = f.querySelector('button')!.disabled = !ctl || locked;
    });

    // sequence
    if (!seqDirty && !seqForm.contains(document.activeElement)) fillSeq(s.seq);
    seqForm.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach((el) => (el.disabled = !ctl || locked));
    $('op-seq-len').textContent = seqDirty ? 'Not loaded yet' : `Valve open to closed: ${s.seqLength.toFixed(2)} s`;

    // readouts
    for (const { ch, el } of tiles) {
      const v = s.readouts[ch];
      const c = channels.get(ch)!;
      const dec = c.display?.decimals ?? 1;
      const shown = v.toFixed(dec);
      el.querySelector('.op-val')!.textContent = Number(shown) === 0 ? (0).toFixed(dec) : shown; // no "−0.0"
      const over = !rms.has(ch) && (v > (c.redline?.hi ?? Infinity) || v < (c.redline?.lo ?? -Infinity));
      el.classList.toggle('over', over);
      (el.querySelector('.op-flag') as HTMLElement).hidden = !over;
    }

    // redlines
    for (const r of s.redlines) {
      const row = rlRows.get(r.id)!;
      row.live.textContent = r.value === null ? '—' : r.value.toFixed(Math.max(1, r.decimals));
      const status = r.tripped ? '■ TRIPPED' : !r.enabled ? '⊘ INHIBITED' : r.over ? '▲ OVER' : r.watching ? '◉ watching' : '○ standby';
      row.status.textContent = status;
      row.row.className = r.tripped ? 'tripped' : !r.enabled ? 'inhibited' : r.over ? 'over' : r.watching ? 'watching' : '';
      if (document.activeElement !== row.box) row.box.checked = r.enabled;
      row.box.disabled = !ctl || st === 'firing';
    }

    // event log
    const key = s.events.length ? `${s.events[0].t}|${s.events[0].text}|${s.events.length}` : '';
    if (key !== lastLogKey) {
      lastLogKey = key;
      logEl.innerHTML = s.events.length
        ? s.events.map((e) => `<li class="${e.level}"><span class="mono op-log-t">${fmtTime(e.t)}</span><span class="op-log-l">${e.level.toUpperCase()}</span><span>${esc(e.text)}</span></li>`).join('')
        : '<li class="empty">Take control to operate the stand. Every command, refusal and abort is logged here.</li>';
    }
  }

  return { render };
}
