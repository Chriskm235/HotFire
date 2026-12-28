/**
 * Soak test: runs the whole data path for many simulated minutes, with Game Master
 * faults coming and going, and checks that frame time and memory stay flat:
 *
 *   Game Master simulator → uint16 samples message (as its worker sends them)
 *     → HotFire's ingest hub and queue → GPU ingest → full analysis → readback
 *
 * It leaves out only the BroadcastChannel hop, the DOM and canvas drawing, which need a browser.
 *
 *   npm run soak                      (20 simulated minutes)
 *   SOAK_MINUTES=60 npm run soak
 */
import { afterAll, expect, it } from 'vitest';
import { create, globals } from 'webgpu';
import { GpuContext } from '../src/hotfire/gpu/context';
import { TelemetryEngine } from '../src/hotfire/gpu/engine';
import { HotFireSimulator } from '../src/gamemaster/sim/hotfire';
import { FAULTS, defaultSpec } from '../src/gamemaster/sim/faults';
import { SourceHub } from '../src/hotfire/ingest/hub';
import { CHANNELS, NUM_RAW } from '../src/shared/channels';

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
  const engine = new TelemetryEngine(ctx, { sampleRate: FS, capacity: 1 << 19, maxChunk: 4000, fftSize: 4096, historyBlocks: 1 << 17 }); // the viewer's timeline store
  const sim = new HotFireSimulator(FS, 7);
  const hub = new SourceHub();
  hub.handle({ hotfire: 1, type: 'stream', id: 'soak', source: 'Game Master', sampleRate: FS, units: 'counts', dtype: 'uint16', layout: 'planar', channels: CHANNELS.slice(0, NUM_RAW).map((c) => c.tag) }, 'soak');
  const staging = new Float32Array(NUM_RAW * 4000);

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
      hub.handle({ hotfire: 1, type: 'samples', stream: 'soak', data: Uint16Array.from(sim.generate(n)) }, 'soak');
      const c1 = performance.now();
      const enc = device.createCommandEncoder();
      const got = hub.queue.take(hub.budget(1 / FPS, 4000), staging);
      engine.ingest(enc, staging.subarray(0, NUM_RAW * got.count), got.count, got.units);
      // Like an operator: every third 30 s, look 60 s back on the timeline (rebuilt from history blocks).
      const reviewing = Math.floor(frame / (30 * FPS)) % 3 === 2;
      engine.analyze(enc, 10 * FS, 1000, 1024, reviewing ? Math.max(0, engine.totalSamples - 60 * FS) : undefined);
      if (frame % (FPS / 4) === 0) engine.analyzeOverview(enc, 1500); // the timeline overview, 4 times a second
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
    process.stdout.write(`min ${String(minute).padStart(3)} | sim + ingest ${r.cpuMs.toFixed(3)} ms | GPU+readback ${r.gpuMs.toFixed(3)} ms | frame ${r.frameMs.toFixed(3)} ms | heap ${r.heapMB.toFixed(1)} MB | rss ${r.rssMB.toFixed(0)} MB | arraybuffers ${r.abMB.toFixed(1)} MB | faults in list ${r.faults}\n`);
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
