/**
 * How anomalies look: the warning / error symbol, and the anomaly inspector, a floating
 * panel that lists the failures that could explain an anomaly, ranked, with the evidence
 * that marked each likely or ruled it out. It redraws as the detector re-tests the causes,
 * so the list narrows while you watch.
 */
import { CHANNELS } from '../shared/channels';
import { FAILURE_MODES } from './failure-modes';
import { rankCandidates, type Anomaly, type Candidate, type Severity } from './detect/detector';
import { causeName } from './run-log';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The symbol: an amber triangle for a warning, a red disc for an error. */
export const sevIcon = (sev: Severity): string => `<span class="sev ${sev}" role="img" aria-label="${sev === 'error' ? 'Error' : 'Warning'}"></span>`;

/** Worst severity among anomalies (null for none). */
export const worstOf = (list: Anomaly[]): Severity | null => (list.some((a) => a.severity === 'error') ? 'error' : list.length ? 'warning' : null);

/** Shown severity: the current one while open, the worst it reached once cleared. */
export const shownSeverity = (a: Anomaly): Severity => (a.end === null ? a.severity : a.worst);

/** The cause the detector currently favours, for one-line summaries: "Likely: Clog" or "3 possible causes". */
export function causeSummary(a: Anomaly): string {
  const likely = a.candidates.filter((c) => c.verdict === 'likely');
  if (likely.length) return `Likely: ${likely.map((c) => causeName(c.mode, c.on)).join(' or ')}`;
  const left = a.candidates.filter((c) => c.verdict === 'possible').length;
  return left ? `${left} possible cause${left === 1 ? '' : 's'}` : 'every listed cause ruled out';
}

export interface InspectorHost {
  sampleRate: () => number;
  clock: (seconds: number, decimals?: number) => string;
  /** Move the timeline to a stream sample. */
  goto: (sample: number) => void;
  /** Open the schematic on a part. */
  showPart: (id: string) => void;
  /** A schematic part's name (the id when the drawing does not have it). */
  partName: (id: string) => string;
  /** The anomaly with this id, if the detector still has it. */
  find: (id: number) => Anomaly | undefined;
}

const VERDICT_LABEL: Record<Candidate['verdict'], string> = { likely: 'Likely', possible: 'Possible', 'ruled-out': 'Ruled out' };

export class AnomalyInspector {
  private ids: number[] = [];
  private lastHtml = '';

  constructor(
    private readonly el: HTMLDialogElement,
    private readonly host: InspectorHost,
  ) {
    el.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('.anom-close')) return this.close();
      const go = t.closest<HTMLElement>('[data-goto-sample]');
      if (go) host.goto(Number(go.dataset.gotoSample));
      const part = t.closest<HTMLElement>('[data-show-part]');
      if (part) host.showPart(part.dataset.showPart!);
    });
    addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && el.open) this.close();
    });
  }

  get isOpen(): boolean {
    return this.el.open;
  }

  /** Show these anomalies (one or several on the same part or chart). */
  open(ids: number[]): void {
    this.ids = ids;
    this.lastHtml = '';
    this.refresh();
    if (!this.el.open) this.el.show(); // not modal: the timeline and the charts stay usable
    this.el.querySelector<HTMLElement>('.anom-close')?.focus({ preventScroll: true });
  }

  close(): void {
    this.el.close();
    this.ids = [];
  }

  /** Redraw if anything changed (≈10 Hz while open). */
  refresh(): void {
    if (!this.ids.length) return;
    const list = this.ids.map((id) => this.host.find(id)).filter((a): a is Anomaly => !!a);
    const html = `<div class="anom-top"><span class="kicker">Anomaly inspector</span><button type="button" class="anom-close" aria-label="Close" title="Close (Esc)">✕</button></div>${
      list.length ? list.map((a) => this.card(a)).join('') : '<p class="muted">This anomaly is no longer held (the run log keeps its history).</p>'
    }`;
    if (html === this.lastHtml) return;
    const scroll = this.el.scrollTop;
    this.el.innerHTML = html;
    this.el.scrollTop = scroll;
    this.lastHtml = html;
  }

  private card(a: Anomaly): string {
    const rate = this.host.sampleRate();
    const t = (s: number) => `T+ ${this.host.clock(s / rate)}`;
    const sev = shownSeverity(a);
    const status = a.end === null ? `open since ${t(a.start)}` : `${t(a.start)} → ${t(a.end)}, cleared`;
    const ranked = rankCandidates(a.candidates);
    const counts = (['likely', 'possible', 'ruled-out'] as const).map((v) => [v, a.candidates.filter((c) => c.verdict === v).length] as const).filter(([, n]) => n);
    return `<article class="anom-card ${sev}${a.end === null ? '' : ' cleared'}">
      <h2>${sevIcon(sev)}<span>${esc(a.title)}</span></h2>
      <p class="anom-status">${sev === 'error' ? 'Error' : 'Warning'} · ${status}${a.worst === 'error' && sev !== 'error' ? ' · was an error' : ''}</p>
      ${a.detail ? `<p class="anom-detail mono">${esc(a.detail)}</p>` : ''}
      <p class="anom-where">On <b>${esc(this.host.partName(a.comp))}</b> · ${a.channels.map((ch) => CHANNELS[ch].tag).join(', ')}</p>
      <div class="inline-row">
        <button type="button" data-goto-sample="${a.start + 1}" title="Move the timeline to where it started">Go to T+ ${this.host.clock(a.start / rate)}</button>
        <button type="button" data-show-part="${a.comp}">Show on schematic</button>
      </div>
      <h3>Failures that could explain it <span class="muted">· ${counts.map(([v, n]) => `${n} ${VERDICT_LABEL[v].toLowerCase()}`).join(' · ')}</span></h3>
      <ol class="causes">${ranked.map((c) => this.cause(c, rate)).join('')}</ol>
      <p class="muted small">Each cause is re-tested against the other channels on every update, as the stand changes state. A ruled-out cause stays ruled out; one left standing alone becomes likely.</p>
    </article>`;
  }

  private cause(c: Candidate, rate: number): string {
    const f = FAILURE_MODES[c.mode];
    const when = c.verdict === 'possible' ? '' : ` <span class="muted">· T+ ${this.host.clock(c.at / rate)}</span>`;
    return `<li class="cause ${c.verdict}">
      <span class="verdict">${VERDICT_LABEL[c.verdict]}</span>
      <div><b>${esc(causeName(c.mode, c.on))}</b> <span class="muted">${esc(f.summary)}</span>
      <div class="how">How: ${esc(c.because)}.</div>
      ${c.why ? `<div class="why">${c.verdict === 'ruled-out' ? 'Ruled out' : c.verdict === 'likely' ? 'Evidence' : 'Last check'}: ${esc(c.why)}${when}</div>` : ''}</div>
    </li>`;
  }
}
