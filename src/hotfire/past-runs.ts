/**
 * Data source → Past runs: the runs a HotFire server recorded (server/src/api.ts), listed from its REST API,
 * and replayed over its replay WebSocket with HotFire's own WebSocket client, so a replay goes through the hub,
 * the GPU pipeline and the detector exactly as the live stream did. A run recorded from another engine spec
 * opens HotFire on that engine first (?engine=…&source=…).
 */

export interface RunSummary {
  id: string;
  source: string;
  spec: { id: string; name: string | null; hash: string | null } | null;
  startedAt: string;
  durationS: number;
  firings: number;
  gaps: number;
  state: 'recording' | 'interrupted' | 'ended';
  complete: boolean;
}

const KEY = 'hotfire.server.url';
const DEFAULT = 'http://localhost:8091';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export const replayUrl = (base: string, id: string) => `${base.replace(/\/+$/, '').replace(/^http/i, 'ws')}/v1/runs/${encodeURIComponent(id)}/replay`;

export function initPastRuns(opts: {
  /** The engine HotFire is showing now. */
  specId: string;
  /** Replay on this page. */
  replay: (url: string) => void;
  /** Open HotFire on another engine, replaying there. */
  openOn: (specId: string, url: string) => void;
}) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const input = $<HTMLInputElement>('src-api');
  const go = $<HTMLButtonElement>('src-api-go');
  const msg = $('src-runs-msg');
  const list = $<HTMLOListElement>('src-runs-list');
  const fromUrl = new URLSearchParams(location.search).get('server');
  input.value = fromUrl ?? localStorage.getItem(KEY) ?? DEFAULT;
  let runs: RunSummary[] = [];

  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const render = () => {
    list.innerHTML = runs
      .map((r) => {
        const other = r.spec && r.spec.id !== opts.specId;
        const bits = [when(r.startedAt), `${r.durationS.toFixed(1)} s`, `${r.firings} firing${r.firings === 1 ? '' : 's'}`];
        if (r.state === 'recording') bits.push('recording');
        if (other) bits.push('other engine');
        const gap = r.gaps ? ` <span class="run-gap" title="The recorder missed part of this run">⚠ gap</span>` : '';
        return `<li><span class="run-what" title="${esc(r.source)}">${esc(r.spec?.name ?? r.source)}</span><span class="run-meta">${esc(bits.join(' · '))}${gap}</span><button type="button" data-run="${esc(r.id)}">Replay</button></li>`;
      })
      .join('');
  };

  const load = async () => {
    const base = input.value.trim().replace(/\/+$/, '') || DEFAULT;
    msg.textContent = 'Loading…';
    go.disabled = true;
    try {
      const res = await fetch(`${base}/v1/runs?limit=50`);
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
      runs = body.runs as RunSummary[];
      localStorage.setItem(KEY, base);
      msg.textContent = runs.length ? '' : 'No runs recorded yet.';
      render();
    } catch (e) {
      runs = [];
      render();
      msg.textContent = `⚠ cannot list runs from ${base}: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      go.disabled = false;
    }
  };

  go.addEventListener('click', () => void load());
  input.addEventListener('keydown', (e) => e.key === 'Enter' && void load());
  list.addEventListener('click', (e) => {
    const id = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-run]')?.dataset.run;
    const r = runs.find((x) => x.id === id);
    if (!r) return;
    const url = replayUrl(input.value.trim() || DEFAULT, r.id);
    if (r.spec && r.spec.id !== opts.specId) opts.openOn(r.spec.id, url);
    else opts.replay(url);
  });
  if (fromUrl) void load();
  return { load };
}
