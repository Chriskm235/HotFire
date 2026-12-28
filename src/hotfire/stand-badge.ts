/**
 * The stand's firing-control state in HotFire's top bar (SAFE, ARMED, FIRING, ABORT…),
 * so it is visible on every tab. It shows the state at the readout's last sample:
 * now when live, the timeline playhead when reviewing. Hidden for a source that has
 * never reported the stand's discretes.
 */
import { STAND_STATES } from '../shared/stand';
import type { StandView } from './schematic';

export function standDuration(s: number): string {
  return s < 60 ? `${s.toFixed(1)} s` : s < 3600 ? `${Math.floor(s / 60)} min ${Math.floor(s % 60)} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

export function renderStandBadge(b: HTMLElement, stand: StandView | null, live: boolean): void {
  b.hidden = !stand?.reported;
  if (!stand?.reported) return;
  const name = stand.state?.stand ?? null;
  const def = name ? STAND_STATES[name] : null;
  b.dataset.state = name ?? 'none';
  b.classList.toggle('review', !live);
  const held = def && stand.forSeconds !== null ? standDuration(stand.forSeconds) : '';
  b.innerHTML = `<span class="sb-icon" aria-hidden="true">${def ? def.icon : '○'}</span><span class="sb-label">${def ? def.label : 'NO STATE'}</span><span class="sb-detail">${held}</span>`;
  const when = live ? '' : ' (at the timeline playhead)';
  b.title = def
    ? `Stand ${def.label}${held ? ` for ${held}` : ''}${when}. ${def.meaning} Click for the DAQ and sequencer on the schematic.`
    : `The source has not reported a firing-control state${live ? '' : ' at this point in the run'}.`;
  b.setAttribute('aria-label', b.title);
}
