/**
 * The compact operator console: the Game Master's compact view (gamemaster.html#mini), which
 * HotFire opens to start a test. It shows whether the engine is on and what it is doing, and has
 * START / STOP and, for a stand the console drives, a simplified firing control: ARM turns the arm
 * key and confirms the test cell clear for the operator, then FIRE runs the countdown and a steady
 * burn. Everything else (plumbing, redlines, failures) stays in the full Game Master: HotFire opens this
 * in a small popup, and "Game Master ↗" expands it into an ordinary tab that takes over the same test.
 */
import { STATE_LABEL, type ConsoleCommand, type StandState } from './sim/console';
import type { SimState } from './worker-link';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ICON: Record<StandState, string> = { safe: '●', armed: '▲', countdown: '◔', firing: '✹', postfire: '◌', abort: '■' };
/** Permissives the ARM button sees to itself. */
const SELF_SET = new Set(['key', 'area']);

export interface MiniOptions {
  engine: string;
  hasConsole: boolean;
  power: (on: boolean) => void;
  setMode: (mode: string) => void;
  command: (c: ConsoleCommand) => void;
  openViewer: () => void;
  /** The full Game Master: from the popup, a tab that takes over the test; in a tab, this one. */
  full: () => void;
}

export function initMini(o: MiniOptions) {
  let sim: SimState | null = null;
  $('mini-engine').textContent = o.engine;
  $('mini-mode').hidden = !o.hasConsole;
  const stateEl = $('mini-state');
  const power = $<HTMLButtonElement>('mini-power');
  const arm = $<HTMLButtonElement>('mini-arm');
  const fire = $<HTMLButtonElement>('mini-fire');
  const abort = $<HTMLButtonElement>('mini-abort');
  const reset = $<HTMLButtonElement>('mini-reset');
  const burn = $<HTMLInputElement>('mini-burn');
  const why = $('mini-why');
  const modeBtns = [...$('mini-mode').querySelectorAll<HTMLButtonElement>('button[data-mode]')];

  power.addEventListener('click', () => o.power(!sim?.on));
  for (const b of modeBtns) b.addEventListener('click', () => o.setMode(b.dataset.mode!));
  arm.addEventListener('click', () => {
    const c = sim?.console;
    if (!c) return;
    if (c.state === 'armed') {
      o.command({ cmd: 'disarm' });
      o.command({ cmd: 'key', on: false });
      return;
    }
    if (!c.key) o.command({ cmd: 'key', on: true });
    if (!c.areaClear) o.command({ cmd: 'area-clear', on: true });
    o.command({ cmd: 'arm' });
  });
  fire.addEventListener('click', () => o.command({ cmd: 'fire' }));
  abort.addEventListener('click', () => o.command({ cmd: 'abort' }));
  reset.addEventListener('click', () => o.command({ cmd: 'reset' }));
  burn.addEventListener('change', () => {
    const c = sim?.console;
    const v = Number(burn.value);
    if (c && v > 0) o.command({ cmd: 'sequence', seq: { ...c.seq, profile: 'steady', burnS: v } });
  });
  $('mini-full').addEventListener('click', o.full);
  $('mini-open-viewer').addEventListener('click', o.openViewer);
  // Esc aborts while this view is up and the console has the stand
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !document.body.classList.contains('mini') || !sim?.console?.inControl) return;
    e.preventDefault();
    o.command({ cmd: 'abort' });
  });

  function render(s: SimState) {
    sim = s;
    const c = s.console;
    const manual = s.on && !!c?.inControl;
    const st = !s.on ? 'off' : !s.running ? 'paused' : manual ? c!.state : 'on';
    stateEl.dataset.state = st;
    $('mini-icon').textContent = st === 'off' ? '○' : manual ? ICON[c!.state] : s.firing ? '✹' : '●';
    $('mini-text').textContent = st === 'off' ? 'ENGINE OFF' : manual ? `${STATE_LABEL[c!.state]}${c!.held ? ' · HOLD' : ''}` : s.phase;
    $('mini-clock').textContent = s.on ? (manual ? c!.clock : s.clock) : '';
    power.textContent = s.on ? 'STOP' : 'START';
    power.classList.toggle('on', s.on);
    power.title = s.on ? 'Stop the engine and end the stream' : 'Start the engine and stream to HotFire';

    // the stand can change hands only while it is SAFE (or after an abort)
    const busy = !!c?.inControl && !['safe', 'abort'].includes(c.state);
    for (const b of modeBtns) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === (s.mode === 'console' ? 'console' : 'auto')));
      b.disabled = busy;
    }

    const showOp = o.hasConsole && s.mode === 'console' && !!c;
    $('mini-op').hidden = !showOp;
    $('mini-note').hidden = !s.on || s.showing > 0;
    why.className = 'mini-why';
    why.textContent = '';
    if (!showOp || !c) {
      if (!s.on) why.textContent = o.hasConsole && s.mode === 'console' ? 'START, then ARM and FIRE.' : 'START runs the test sequence on a loop.';
      return;
    }
    const safe = c.state === 'safe';
    arm.textContent = c.state === 'armed' ? 'DISARM' : 'ARM';
    arm.disabled = !s.on || !(safe || c.state === 'armed');
    fire.disabled = !s.on || c.state !== 'armed';
    fire.classList.toggle('ready', s.on && c.state === 'armed');
    abort.disabled = !s.on || !['armed', 'countdown', 'firing'].includes(c.state);
    reset.hidden = c.state !== 'abort';
    burn.disabled = !s.on || !safe;
    if (document.activeElement !== burn) burn.value = String(c.seq.burnS);

    if (!s.on) why.textContent = 'START, then ARM and FIRE.';
    else if (c.state === 'abort') {
      why.textContent = c.abortReason ?? 'Aborted.';
      why.classList.add('crit');
    } else if (safe) {
      const missing = c.permissives.find((p) => !p.ok && !SELF_SET.has(p.id));
      why.textContent = missing ? `Waiting: ${missing.label.toLowerCase()}${missing.detail ? ` (${missing.detail})` : ''}` : 'Ready to arm.';
      if (missing) why.classList.add('warn');
    } else if (c.state === 'armed') why.textContent = `Armed: ${c.seq.burnS} s burn after a ${c.seq.countdownS} s countdown.`;
    else {
      const last = c.events[0];
      if (last && last.level !== 'info') {
        why.textContent = last.text;
        if (last.level === 'warn' || last.level === 'crit') why.classList.add(last.level);
      }
    }
  }
  return { render };
}
