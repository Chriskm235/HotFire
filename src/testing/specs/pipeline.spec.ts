import { suite, test } from '../harness';
import { CH } from '../../shared/channels';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import { nominalPerformance } from '../../shared/operating-point';
import { bipropSim } from '../biprop-sim';

export const pipelineSuite = suite('7 · End to end: simulator → GPU pipeline', 'src/hotfire/gpu/engine.ts', [
  test(
    'In the steady-state burn, the GPU’s 1-second averages of thrust, O/F, Isp and c* match the simulator’s ground truth within 1 %',
    'The full pipeline on realistic data: the Game Master’s simulation of the example biprop in, then derived values and the windowed reduction.',
    async (t) => {
      const fs = 20_000;
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 17, maxChunk: 2000, fftSize: 4096 });
      const sim = await bipropSim(1);
      // run 4.0 s of the test sequence (burn is 1.5 s – 4.5 s) in 50 ms chunks
      for (let k = 0; k < 80; k++) {
        const enc = t.gpu.device.createCommandEncoder();
        engine.ingest(enc, sim.generate(1000), 1000, 'eu');
        t.gpu.ctx.submit(enc);
      }
      t.note(`Simulated time ${sim.t.toFixed(3)} s; phase "${sim.status().name}". Window = last 1.0 s (3.0 – 4.0 s).`);
      const enc = t.gpu.device.createCommandEncoder();
      engine.analyze(enc, fs, 1000, 512);
      t.gpu.ctx.submit(enc);
      await engine.afterSubmit();
      const w = engine.latest!.window;
      const truth = nominalPerformance();
      t.equal('window size (samples)', w[CH.ISP].n, fs);
      t.relNear('mean thrust (N)', w[CH.THRUST].mean, truth.thrust_N, 0.01);
      t.relNear('mean O/F', w[CH.OF].mean, truth.of, 0.01);
      t.relNear('mean Isp (s)', w[CH.ISP].mean, truth.isp_s, 0.01);
      t.relNear('mean c* (m/s)', w[CH.CSTAR].mean, truth.cstar_mps, 0.01);
      t.equal('Pc redline exceedances (nominal run)', w[CH.PC].exceedances, 0);
    },
  ),

  test(
    'An injected hard start pushes chamber pressure over its 160 psia redline, and the GPU flags it',
    'The anomaly path end to end: simulator spike, then the redline count and first-exceedance index.',
    async (t) => {
      const fs = 20_000;
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 17, maxChunk: 2000, fftSize: 4096 });
      const sim = await bipropSim(2);
      sim.inject('hard-start'); // the Game Master's preset: a spike at the next firing
      for (let k = 0; k < 40; k++) {
        const enc = t.gpu.device.createCommandEncoder();
        engine.ingest(enc, sim.generate(1000), 1000, 'eu'); // 2.0 s total; ignition at 1.5 s
        t.gpu.ctx.submit(enc);
      }
      const enc = t.gpu.device.createCommandEncoder();
      engine.analyze(enc, fs, 1000, 512); // last 1.0 s = 1.0 – 2.0 s
      t.gpu.ctx.submit(enc);
      await engine.afterSubmit();
      const pc = engine.latest!.window[CH.PC];
      t.isTrue('Pc exceedances > 0', pc.exceedances > 0, `${pc.exceedances} samples above 160 psia`);
      t.isTrue('peak Pc > 160 psia', pc.max > 160, `${pc.max.toFixed(1)} psia`);
      const tFirst = 1.0 + (pc.firstExceedance ?? NaN) / fs;
      t.near('time of first exceedance (s)', tFirst, 1.51, 0.01);
    },
  ),

  test(
    'Holding PULSE MODE (50 ms on, 100 ms off): over 3.0 s, the GPU mean of the valve-command channel is 1/3',
    'The test-mode drop-down holds the stand in one phase. A 3 s window covers exactly 20 pulse periods, so the duty cycle must come out at 50 / 150 = 1/3.',
    async (t) => {
      const fs = 20_000;
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 17, maxChunk: 2000, fftSize: 4096 });
      const sim = await bipropSim(3);
      sim.setMode('pulse');
      for (let k = 0; k < 70; k++) {
        const enc = t.gpu.device.createCommandEncoder();
        engine.ingest(enc, sim.generate(1000), 1000, 'eu'); // 3.5 s
        t.gpu.ctx.submit(enc);
      }
      const enc = t.gpu.device.createCommandEncoder();
      engine.analyze(enc, 3 * fs, 1000, 512); // last 3.0 s
      t.gpu.ctx.submit(enc);
      await engine.afterSubmit();
      const st = sim.status();
      t.equal('phase', `${st.name}${st.held ? ' · held' : ''}`, 'PULSE MODE · 50 ms on / 100 ms off · held');
      t.near('valve duty cycle (mean of FV-CMD)', engine.latest!.window[CH.VALVE].mean, 1 / 3, 0.002);
    },
  ),

  test(
    'Holding STEADY-STATE BURN: fuel starvation injected mid-burn trips the O/F redline within 50 ms, then ends after 3 s',
    'In a held burn the valve never re-opens, so an injected fault has to start straight away. It must also end on its own, or the stand would stay in alarm.',
    async (t) => {
      const fs = 20_000;
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 18, maxChunk: 2000, fftSize: 4096 });
      const sim = await bipropSim(4);
      sim.setMode('burn');
      const run = (seconds: number) => {
        for (let k = 0; k < seconds * 20; k++) {
          const enc = t.gpu.device.createCommandEncoder();
          engine.ingest(enc, sim.generate(1000), 1000, 'eu');
          t.gpu.ctx.submit(enc);
        }
      };
      const lastSecondOfOF = async () => {
        const enc = t.gpu.device.createCommandEncoder();
        engine.analyze(enc, fs, 1000, 512);
        t.gpu.ctx.submit(enc);
        await engine.afterSubmit();
        return engine.latest!.window[CH.OF];
      };
      run(2);
      const before = await lastSecondOfOF();
      sim.inject('fuel-starvation'); // the preset: a 28 % fuel filter clog for 3 s, starting at once in a firing
      run(1);
      const during = await lastSecondOfOF();
      run(3.5);
      const after = await lastSecondOfOF();
      const firstMs = ((during.firstExceedance ?? NaN) / fs) * 1000;
      t.equal('before injection: O/F exceedances', before.exceedances, 0);
      t.isTrue('during: O/F exceedances > 0', during.exceedances > 0, `${during.exceedances} samples above 2.1`);
      t.isTrue('during: first exceedance within 50 ms of injection', firstMs < 50, `${firstMs.toFixed(1)} ms`);
      t.near('during: mean O/F = 94 / (0.72 · 57) = 2.29', during.mean, 94 / (0.72 * 57), 0.03);
      t.equal('after 3 s: O/F exceedances (anomaly ended)', after.exceedances, 0);
      t.relNear('after: O/F back to nominal 94 / 57', after.mean, 94 / 57, 0.01);
    },
  ),
]);
