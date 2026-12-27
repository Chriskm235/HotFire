/**
 * A deliberately tiny test harness.
 *
 * Every assertion is recorded as a row: what was checked, the expected value,
 * the GPU's actual value, the tolerance, and PASS/FAIL. The same test files run
 * under Vitest in Node and on the in-browser test page (tests.html), and both
 * produce the same human-readable report.
 */
import type { GpuTestKit } from './gpu-kit';

export interface Check {
  label: string;
  expected: string;
  actual: string;
  tolerance: string;
  pass: boolean;
}

export interface TestDef {
  title: string;
  /** One or two sentences: why this property matters. */
  why: string;
  run: (t: TestTools) => Promise<void>;
}

export interface Suite {
  name: string;
  /** The shader or module under test. */
  subject: string;
  tests: TestDef[];
}

export interface TestResult {
  suite: string;
  subject: string;
  title: string;
  why: string;
  checks: Check[];
  notes: string[];
  error?: string;
  pass: boolean;
  ms: number;
}

export const test = (title: string, why: string, run: TestDef['run']): TestDef => ({ title, why, run });
export const suite = (name: string, subject: string, tests: TestDef[]): Suite => ({ name, subject, tests });

/** Format a number compactly, keeping enough digits to see small errors. */
export function fmt(x: number | null | undefined): string {
  if (x === null || x === undefined) return 'none';
  if (Number.isNaN(x)) return 'NaN';
  if (!Number.isFinite(x)) return x > 0 ? '+∞' : '−∞';
  if (Number.isInteger(x) && Math.abs(x) < 1e15) return x.toLocaleString('en-US');
  const a = Math.abs(x);
  if (a !== 0 && (a < 1e-3 || a >= 1e7)) return x.toExponential(4);
  return String(Number(x.toPrecision(8)));
}

export class TestTools {
  readonly checks: Check[] = [];
  readonly notes: string[] = [];

  constructor(readonly gpu: GpuTestKit) {}

  /** |actual − expected| ≤ tol */
  near(label: string, actual: number, expected: number, tol: number): void {
    const err = Math.abs(actual - expected);
    this.checks.push({ label, expected: fmt(expected), actual: fmt(actual), tolerance: `± ${fmt(tol)}`, pass: err <= tol });
  }

  /** |actual − expected| ≤ rel · |expected| */
  relNear(label: string, actual: number, expected: number, rel: number): void {
    const err = Math.abs(actual - expected);
    this.checks.push({ label, expected: fmt(expected), actual: fmt(actual), tolerance: `± ${fmt(rel * 100)} %`, pass: err <= rel * Math.abs(expected) });
  }

  equal<T extends number | string | null>(label: string, actual: T, expected: T): void {
    const show = (v: T) => (typeof v === 'number' || v === null ? fmt(v as number | null) : String(v));
    this.checks.push({ label, expected: show(expected), actual: show(actual), tolerance: 'exact', pass: actual === expected });
  }

  /** Element-wise |a[i] − e[i]| ≤ tol. Records one row with the worst element. */
  allNear(label: string, actual: ArrayLike<number>, expected: ArrayLike<number>, tol: number): void {
    if (actual.length !== expected.length) {
      this.checks.push({ label, expected: `${expected.length} values`, actual: `${actual.length} values`, tolerance: 'same length', pass: false });
      return;
    }
    let worst = 0;
    let at = 0;
    for (let i = 0; i < actual.length; i++) {
      const e = Math.abs(actual[i] - expected[i]);
      if (!(e <= worst)) {
        worst = e;
        at = i;
      }
    }
    this.checks.push({
      label: `${label} (${actual.length.toLocaleString('en-US')} values)`,
      expected: 'CPU float64 reference',
      actual: `worst error ${fmt(worst)} at [${at}]`,
      tolerance: `± ${fmt(tol)}`,
      pass: worst <= tol,
    });
  }

  isTrue(label: string, condition: boolean, actual: string): void {
    this.checks.push({ label, expected: 'true', actual, tolerance: '—', pass: condition });
  }

  /** Free-text context that appears in the report under the test. */
  note(text: string): void {
    this.notes.push(text);
  }
}

export async function runSuites(
  suites: Suite[],
  kit: GpuTestKit,
  onResult?: (r: TestResult) => void,
): Promise<TestResult[]> {
  const results: TestResult[] = [];
  for (const s of suites) {
    for (const t of s.tests) {
      const r = await runOne(s, t, kit);
      results.push(r);
      onResult?.(r);
    }
  }
  return results;
}

export async function runOne(s: Suite, t: TestDef, kit: GpuTestKit): Promise<TestResult> {
  const tools = new TestTools(kit);
  const t0 = performance.now();
  let error: string | undefined;
  try {
    await t.run(tools);
  } catch (e) {
    error = e instanceof Error ? `${e.message}` : String(e);
  }
  const pass = !error && tools.checks.length > 0 && tools.checks.every((c) => c.pass);
  return {
    suite: s.name,
    subject: s.subject,
    title: t.title,
    why: t.why,
    checks: tools.checks,
    notes: tools.notes,
    error: error ?? (tools.checks.length === 0 ? 'Test made no checks.' : undefined),
    pass,
    ms: performance.now() - t0,
  };
}

/** Plain-text table for one result (used in Vitest failure messages and console output). */
export function formatResult(r: TestResult): string {
  const rows = r.checks.map((c) => `  ${c.pass ? 'PASS' : 'FAIL'}  ${c.label}\n        expected ${c.expected}   actual ${c.actual}   tolerance ${c.tolerance}`);
  return [`${r.pass ? '✔' : '✘'} ${r.title}`, ...rows, ...r.notes.map((n) => `  note: ${n}`), ...(r.error ? [`  error: ${r.error}`] : [])].join('\n');
}

/** Markdown audit report of a full run. */
export function toMarkdown(results: TestResult[], environment: string): string {
  const passed = results.filter((r) => r.pass).length;
  const checks = results.reduce((a, r) => a + r.checks.length, 0);
  const out: string[] = [
    '# GPU compute-shader test report',
    '',
    `- Environment: ${environment}`,
    `- Date: ${new Date().toISOString()}`,
    `- Result: **${passed} / ${results.length} tests passed** (${checks} individual checks)`,
    '',
  ];
  let suiteName = '';
  for (const r of results) {
    if (r.suite !== suiteName) {
      suiteName = r.suite;
      out.push(`## ${r.suite}`, '', `Subject: \`${r.subject}\``, '');
    }
    out.push(`### ${r.pass ? '✅' : '❌'} ${r.title}`, '', `_${r.why}_`, '');
    out.push('| Check | Expected | Actual (GPU) | Tolerance | Result |', '|---|---|---|---|---|');
    for (const c of r.checks) out.push(`| ${c.label} | ${c.expected} | ${c.actual} | ${c.tolerance} | ${c.pass ? 'PASS' : '**FAIL**'} |`);
    out.push('');
    for (const n of r.notes) out.push(`> ${n}`, '');
    if (r.error) out.push(`**Error:** ${r.error}`, '');
  }
  return out.join('\n');
}
