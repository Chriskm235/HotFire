/**
 * Soak test: runs the viewer's per-frame work (simulator → GPU ingest → full analysis →
 * readback) for many simulated minutes, with Game Master faults coming and going, and
 * checks that frame time and memory stay flat. It leaves out only the DOM and canvas
 * drawing, which need a browser.
 *
 *   npm run soak                      (20 simulated minutes)
 *   SOAK_MINUTES=60 npm run soak
 */
import { afterAll, expect, it } from 'vitest';
import { create, globals } from 'webgpu';
import { GpuContext } from '../src/gpu/context';
import { TelemetryEngine } from '../src/gpu/engine';
import { HotFireSimulator } from '../src/sim/hotfire';
import { FAULTS, defaultSpec } from '../src/sim/faults';

Object.assign(globalThis, globals);
const gc = (globalThis as { gc?: () => void }).gc;

const FS = 20_000;
const FPS = 60;
const MINUTES = Number(process.env.SOAK_MINUTES ?? 20);
let gpuInstance: GPU; // keep Dawn reachable for the whole run

it(`soak: ${MINUTES} simulated minutes at ${FPS} frames/s`, async () => {
  gpuInstance = create([]);
  const adapter = (await gpuInstance.requestAdapter())!;
  const device = await adapter.requestDevice();
  const ctx = new GpuContext(device);
  const engine = new TelemetryEngine(ctx, { sampleRate: FS, capacity: 1 << 19, maxChunk: 4000, fftSize: 4096 });
  const sim = new HotFireSimulator(FS, 7);

  interface Row { minute: number; cpuMs: number; gpuMs: number; frameMs: number; heapMB: number; rssMB: number; abMB: number; faults: number }
  const rows: Row[] = [];
  let carry = 0;
  let frame = 0;
  let cpu = 0;
  let gpu = 0;
  let faultsSeen = 0;
  const framesPerMinute = 60 * FPS;

  for (let minute = 1; minute <= MINUTES; minute++) {
    cpu = gpu = 0;
    const t0 = performance.now();
    for (let k = 0; k < framesPerMinute; k++, frame++) {
      // Game Master: a random fault every 10 s, lasting 5 s; the viewer reports the list every 250 ms
      if (frame % (10 * FPS) === 0) {
        const def = FAULTS[(frame / (10 * FPS)) % FAULTS.length];
        const spec = defaultSpec(def.kind);
        sim.addFault({ ...spec, timing: { ...spec.timing, start: 'now', delayS: 0, durationS: 5, endAtShutdown: false } });
      }
      if (frame % (FPS / 4) === 0) faultsSeen = sim.faults.length;

      const c0 = performance.now();
      carry += FS / FPS;
      const n = Math.floor(carry);
      carry -= n;
      const raw = sim.generate(n);
      const c1 = performance.now();
      const enc = device.createCommandEncoder();
      engine.ingest(enc, raw, n);
      engine.analyze(enc, 10 * FS, 1000, 1024);
      ctx.submit(enc);
      await engine.afterSubmit();
      const c2 = performance.now();
      cpu += c1 - c0;
      gpu += c2 - c1;
    }
    const wall = performance.now() - t0;
    gc?.();
    const m = process.memoryUsage();
    rows.push({
      minute,
      cpuMs: cpu / framesPerMinute,
      gpuMs: gpu / framesPerMinute,
      frameMs: wall / framesPerMinute,
      heapMB: m.heapUsed / 2 ** 20,
      rssMB: m.rss / 2 ** 20,
      abMB: m.arrayBuffers / 2 ** 20,
      faults: faultsSeen,
    });
    const r = rows.at(-1)!;
    process.stdout.write(`min ${String(minute).padStart(3)} | sim ${r.cpuMs.toFixed(3)} ms | GPU+readback ${r.gpuMs.toFixed(3)} ms | frame ${r.frameMs.toFixed(3)} ms | heap ${r.heapMB.toFixed(1)} MB | rss ${r.rssMB.toFixed(0)} MB | arraybuffers ${r.abMB.toFixed(1)} MB | faults in list ${r.faults}\n`);
  }

  // Compare the end with minute 3 (after warm-up and the first faults have cycled through).
  const base = rows[Math.min(2, rows.length - 1)];
  const end = rows.at(-1)!;
  process.stdout.write(`\nminute ${base.minute} → ${end.minute}: sim ×${(end.cpuMs / base.cpuMs).toFixed(2)}, GPU ×${(end.gpuMs / base.gpuMs).toFixed(2)}, heap ${(end.heapMB - base.heapMB).toFixed(1)} MB, rss ${(end.rssMB - base.rssMB).toFixed(0)} MB\n`);
  expect(end.cpuMs).toBeLessThan(base.cpuMs * 1.5);
  expect(end.gpuMs).toBeLessThan(base.gpuMs * 1.5);
  expect(end.heapMB - base.heapMB).toBeLessThan(20);
  expect(end.faults).toBeLessThanOrEqual(42);
}, 3_600_000);

afterAll(() => void gpuInstance);
