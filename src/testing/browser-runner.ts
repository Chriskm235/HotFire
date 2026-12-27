import { ALL_SUITES } from './all-specs';
import { GpuTestKit } from './gpu-kit';
import { runSuites, toMarkdown, type TestResult } from './harness';

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);

let kit: GpuTestKit | null = null;
let last: TestResult[] = [];

async function getKit(): Promise<GpuTestKit> {
  if (kit) return kit;
  if (!('gpu' in navigator)) throw new Error('WebGPU is not available in this browser (navigator.gpu is undefined). Use a current Chrome, Edge, Safari 26+ or Firefox 141+ on Windows.');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter available.');
  const device = await adapter.requestDevice();
  const i = adapter.info;
  kit = new GpuTestKit(device, `${navigator.userAgent} · GPU: ${[i.vendor, i.architecture, i.description].filter(Boolean).join(' · ') || 'unknown'}`);
  return kit;
}

function renderResult(r: TestResult, container: HTMLElement) {
  const d = document.createElement('details');
  d.className = 'test';
  d.open = !r.pass;
  d.innerHTML = `
    <summary><span class="status ${r.pass ? 'pass' : 'fail'}">${r.pass ? 'PASS' : 'FAIL'}</span>
      <span class="t-title">${esc(r.title)}</span><span class="t-ms">${r.ms.toFixed(0)} ms</span></summary>
    <div class="t-body">
      <div class="t-why">${esc(r.why)}</div>
      <table class="checks"><thead><tr><th>Check</th><th>Expected</th><th>Actual (GPU)</th><th>Tolerance</th><th>Result</th></tr></thead>
      <tbody>${r.checks
        .map((c) => `<tr><td>${esc(c.label)}</td><td>${esc(c.expected)}</td><td>${esc(c.actual)}</td><td>${esc(c.tolerance)}</td><td class="${c.pass ? 'res-pass' : 'res-fail'}">${c.pass ? 'PASS' : 'FAIL'}</td></tr>`)
        .join('')}</tbody></table>
      ${r.notes.map((n) => `<div class="t-note">${esc(n)}</div>`).join('')}
      ${r.error ? `<div class="t-error">Error: ${esc(r.error)}</div>` : ''}
    </div>`;
  container.append(d);
}

async function run() {
  const summary = $('summary');
  const results = $('results');
  results.innerHTML = '';
  summary.className = 'summary';
  ($('btn-md') as HTMLButtonElement).disabled = true;
  try {
    const k = await getKit();
    summary.textContent = 'Running…';
    let suite = '';
    let total = 0;
    let passed = 0;
    const totalTests = ALL_SUITES.reduce((a, s) => a + s.tests.length, 0);
    last = await runSuites(ALL_SUITES, k, (r) => {
      if (r.suite !== suite) {
        suite = r.suite;
        results.insertAdjacentHTML('beforeend', `<h2 class="suite-h">${esc(r.suite)}</h2><div class="suite-subject">${esc(r.subject)}</div>`);
      }
      renderResult(r, results);
      total++;
      if (r.pass) passed++;
      summary.textContent = `Running… ${total} / ${totalTests}`;
    });
    const checks = last.reduce((a, r) => a + r.checks.length, 0);
    const ok = passed === total;
    summary.className = `summary ${ok ? 'pass' : 'fail'}`;
    summary.textContent = `${ok ? '✓' : '✗'} ${passed} / ${total} tests passed · ${checks} individual checks · ${k.description.split(' · GPU: ')[1] ?? ''}`;
    ($('btn-md') as HTMLButtonElement).disabled = false;
  } catch (e) {
    summary.className = 'summary fail';
    summary.textContent = String(e instanceof Error ? e.message : e);
  }
}

$('btn-run').addEventListener('click', run);
$('btn-md').addEventListener('click', () => {
  if (!kit) return;
  const blob = new Blob([toMarkdown(last, kit.description)], { type: 'text/markdown' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'gpu-test-report.md';
  a.click();
  URL.revokeObjectURL(a.href);
});
run();
