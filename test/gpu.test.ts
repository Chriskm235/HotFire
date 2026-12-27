/**
 * Runs every GPU spec under Vitest, on a real GPU through Dawn (the WebGPU
 * implementation inside Chrome), and writes TEST_REPORT.md.
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { create, globals } from 'webgpu';
import { ALL_SUITES } from '../src/testing/all-specs';
import { formatResult, runOne, toMarkdown, type TestResult } from '../src/testing/harness';
import { GpuTestKit } from '../src/testing/gpu-kit';

Object.assign(globalThis, globals);

let kit: GpuTestKit;
// Keep the Dawn GPU instance reachable for the whole run: if it is garbage-collected,
// Dawn tears down the instance underneath the live device and the process crashes.
let gpuInstance: GPU;
const results: TestResult[] = [];

beforeAll(async () => {
  gpuInstance = create([]);
  const adapter = await gpuInstance.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter found (on Linux CI, install mesa-vulkan-drivers).');
  const device = await adapter.requestDevice();
  const info = adapter.info;
  kit = new GpuTestKit(device, `Node ${process.version}, Dawn: ${[info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ') || 'unknown adapter'}`);
});

afterAll(() => {
  if (results.length) writeFileSync('TEST_REPORT.md', toMarkdown(results, kit.description));
});

for (const s of ALL_SUITES) {
  describe(s.name, () => {
    for (const t of s.tests) {
      it(t.title, async () => {
        const r = await runOne(s, t, kit);
        results.push(r);
        if (!r.pass) throw new Error('\n' + formatResult(r));
      });
    }
  });
}
