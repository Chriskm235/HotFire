/**
 * The Log tab: the run log as a table, newest first, with a filter and a "Go to" button
 * on every entry that moves the timeline to the moment it happened.
 */
import { sevIcon } from './anomaly-view';
import type { LogEntry, LogKind, RunLog } from './run-log';

export type LogFilter = 'all' | 'events' | 'alerts' | 'diagnosis';

const FILTERS: Record<LogFilter, (k: LogKind) => boolean> = {
  all: () => true,
  events: (k) => k === 'state' || k === 'milestone',
  alerts: (k) => k === 'warning' || k === 'error',
  diagnosis: (k) => k === 'diagnosis' || k === 'warning' || k === 'error',
};

const KIND: Record<LogKind, { label: string; icon: string }> = {
  state: { label: 'State', icon: '<span class="kind-icon state" aria-hidden="true">◆</span>' },
  milestone: { label: 'Milestone', icon: '<span class="kind-icon milestone" aria-hidden="true">⚑</span>' },
  diagnosis: { label: 'Diagnosis', icon: '<span class="kind-icon diagnosis" aria-hidden="true">⌕</span>' },
  warning: { label: 'Warning', icon: sevIcon('warning') },
  error: { label: 'Error', icon: sevIcon('error') },
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export interface LogHost {
  sampleRate: () => number;
  clock: (seconds: number, decimals?: number) => string;
  goto: (sample: number) => void;
  inspect: (anomalyId: number) => void;
}

export class LogView {
  private filter: LogFilter = 'all';
  private shown = -1;
  private shownFilter: LogFilter | null = null;
  private picked: number | null = null;

  constructor(
    private readonly body: HTMLElement,
    seg: HTMLElement,
    private readonly summary: HTMLElement,
    private readonly log: RunLog,
    private readonly host: LogHost,
  ) {
    seg.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-filter]');
      if (!b) return;
      this.filter = b.dataset.filter as LogFilter;
      seg.querySelectorAll('button').forEach((o) => o.setAttribute('aria-pressed', String(o === b)));
      this.render();
    });
    body.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const go = t.closest<HTMLElement>('[data-goto]');
      if (go) {
        this.picked = Number(go.closest<HTMLElement>('tr')?.dataset.id);
        body.querySelectorAll('tr.picked').forEach((r) => r.classList.remove('picked'));
        go.closest('tr')?.classList.add('picked');
        host.goto(Number(go.dataset.goto));
      }
      const insp = t.closest<HTMLElement>('[data-anomaly]');
      if (insp) host.inspect(Number(insp.dataset.anomaly));
    });
  }

  /** Redraw if the log or the filter changed. */
  render(): void {
    if (this.shown === this.log.version && this.shownFilter === this.filter) return;
    this.shown = this.log.version;
    this.shownFilter = this.filter;
    const keep = FILTERS[this.filter];
    const rows = this.log.entries.filter((e) => keep(e.kind));
    const rate = this.host.sampleRate();
    const counts = { warning: 0, error: 0 };
    for (const e of this.log.entries) if (e.kind === 'warning' || e.kind === 'error') counts[e.kind]++;
    this.summary.textContent = this.log.entries.length
      ? `· ${this.log.entries.length.toLocaleString('en-US')} entries · ${counts.error} error${counts.error === 1 ? '' : 's'} · ${counts.warning} warning${counts.warning === 1 ? '' : 's'}`
      : '';
    this.body.innerHTML = rows.length
      ? rows
          .slice()
          .reverse()
          .map((e) => this.row(e, rate))
          .join('')
      : `<tr class="empty"><td colspan="4" class="muted">${this.log.entries.length ? 'No entries of this kind yet.' : 'Nothing logged yet. State changes, firing milestones, anomalies and their diagnoses appear here as the run goes.'}</td></tr>`;
  }

  private row(e: LogEntry, rate: number): string {
    const k = KIND[e.kind];
    return `<tr class="k-${e.kind}${e.id === this.picked ? ' picked' : ''}" data-id="${e.id}">
      <td class="mono t">T+ ${this.host.clock(e.at / rate)}</td>
      <td class="kind">${k.icon}<span>${k.label}</span></td>
      <td class="msg">${esc(e.text)}${e.detail ? `<div class="detail">${esc(e.detail)}</div>` : ''}</td>
      <td class="act"><button type="button" data-goto="${e.at + 1}" title="Move the timeline to T+ ${this.host.clock(e.at / rate, 3)}">Go to</button>${
        e.anomaly !== undefined ? `<button type="button" data-anomaly="${e.anomaly}" title="Open the anomaly inspector">Inspect</button>` : ''
      }</td>
    </tr>`;
  }
}
