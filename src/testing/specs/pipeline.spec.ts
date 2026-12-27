import { suite, test } from '../harness';
import { CH } from '../../config/channels';
import { TelemetryEngine } from '../../gpu/engine';
import { HotFireSimulator, nominalPerformance } from '../../sim/hotfire';

export const pipelineSuite = suite('6 · End to end: simulator → GPU pipeline', 'src/gpu/engine.ts', [
  test(
    'In the steady-state burn, the GPU’s 1-second averages of thrust, O/F, Isp and c* match the simulator’s ground truth within 1 %',
    'The full pipeline on realistic data: raw ADC counts in, then calibration, derived values and the windowed reduction.',
    async (t) => {
      const fs = 20_000;
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 17, maxChunk: 2000, fftSize: 4096 });
      const sim = new HotFireSimulator(fs, 1);
      // run 4.0 s of the test sequence (burn is 1.5 s – 4.5 s) in 50 ms chunks
      for (let k = 0; k < 80; k++) {
        const enc = t.gpu.device.createCommandEncoder();
        engine.ingest(enc, sim.generate(1000), 1000);
        t.gpu.ctx.submit(enc);
      }
      t.note(`Simulated time ${sim.t.toFixed(3)} s; phase "${sim.phase()}". Window = last 1.0 s (3.0 – 4.0 s).`);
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
      const sim = new HotFireSimulator(fs, 2);
      sim.inject('hard-start');
      for (let k = 0; k < 40; k++) {
        const enc = t.gpu.device.createCommandEncoder();
        engine.ingest(enc, sim.generate(1000), 1000); // 2.0 s total; ignition at 1.5 s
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
]);
