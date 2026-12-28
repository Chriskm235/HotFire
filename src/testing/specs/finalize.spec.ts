import { suite, test } from '../harness';

/*
 * These tests hand finalize.wgsl a reduction state directly (the struct stats.wgsl
 * produces: n, K, mean of x − K, M2, min, max, exceedances), so each display formula
 * is checked on its own with numbers you can verify by hand.
 */
export const finalizeSuite = suite('6 · Finishing math for display (per channel)', 'src/hotfire/gpu/shaders/finalize.wgsl', [
  test(
    'mean = K + mean(x − K), variance = M2 / n, σ = √variance. For {2,4,4,4,5,5,7,9}: K = 2, mean(x−K) = 3, M2 = 32 gives mean 5, variance 4, σ 2',
    'The last step of the statistics, done on the GPU. The inputs are exactly what stats.wgsl produces for this textbook data set.',
    async (t) => {
      const [r] = await t.gpu.finalize([{ n: 8, shift: 2, mean: 3, m2: 32, min: 2, max: 9 }]);
      t.equal('mean', r.mean, 5);
      t.equal('variance', r.variance, 4);
      t.equal('standard deviation', r.std, 2);
      t.equal('min (passed through)', r.min, 2);
      t.equal('max (passed through)', r.max, 9);
    },
  ),

  test(
    'Large offset: K = 1,000,000 plus mean(x − K) = 0.25 gives exactly 1,000,000.25',
    'Adding the shift back is the one place the mean meets a large number. 1,000,000.25 is exactly representable in float32, so there is no rounding here.',
    async (t) => {
      const [r] = await t.gpu.finalize([{ n: 100, shift: 1_000_000, mean: 0.25, m2: 100 }]);
      t.equal('mean', r.mean, 1_000_000.25);
      t.equal('variance', r.variance, 1);
      t.note('In general the result is rounded once to float32: a relative error of at most 2⁻²⁴ ≈ 6·10⁻⁸, about 0.03 at 10⁶. That is far below any sensor’s resolution.');
    },
  ),

  test(
    'Empty window (n = 0): mean, variance and σ are 0, not 0 / 0 = NaN. The axis defaults to [−1, 1]',
    'At start-up every channel is empty. A NaN here would break the readouts and the chart scaling.',
    async (t) => {
      const [r] = await t.gpu.finalize([{ n: 0 }]);
      t.equal('mean', r.mean, 0);
      t.equal('variance', r.variance, 0);
      t.equal('standard deviation', r.std, 0);
      t.equal('axis bottom', r.axisLo, -1);
      t.equal('axis top', r.axisHi, 1);
      t.equal('time since first exceedance', r.firstExceedanceAgo, null);
    },
  ),

  test(
    'Chart autoscale: data from 100 to 140 is centred on 120 with 10 % headroom, giving an axis of 98 to 142',
    'c = (min + max) / 2 = 120, h = 1.1 · max((max − min) / 2, minHalfSpan) = 1.1 · 20 = 22. The strip-chart shader draws with these same numbers, so the trace and the axis labels cannot disagree.',
    async (t) => {
      const [r] = await t.gpu.finalize([{ n: 10, min: 100, max: 140 }], { minHalfSpan: [2] });
      t.near('axis bottom', r.axisLo, 98, 1e-4);
      t.near('axis top', r.axisHi, 142, 1e-4);
    },
  ),

  test(
    'Flat signal: min = max = 125 with a minimum half-span of 2 gives an axis of 122.8 to 127.2, not a zero-height axis',
    'Without a floor on the span, a quiet channel would divide by zero, or blow pure ADC noise up to full chart height.',
    async (t) => {
      const [r] = await t.gpu.finalize([{ n: 10, min: 125, max: 125 }], { minHalfSpan: [2] });
      t.near('axis bottom', r.axisLo, 122.8, 1e-4);
      t.near('axis top', r.axisHi, 127.2, 1e-4);
    },
  ),

  test(
    'Redline height: on an axis of 95 to 205, a 160 psia redline sits (160 − 95) / 110 = 0.5909 of the way up. Off-scale or unset limits are not drawn',
    'The dashed redline in the chart and its text label are both placed from this value.',
    async (t) => {
      const [onScale, offScale] = await t.gpu.finalize(
        [{ n: 10, min: 100, max: 200 }, { n: 10, min: 100, max: 200 }],
        { limits: [[-Infinity, 160], [50, 300]] },
      );
      t.near('axis bottom', onScale.axisLo, 95, 1e-4);
      t.near('axis top', onScale.axisHi, 205, 1e-4);
      t.near('HI redline 160, height fraction', onScale.limitHiFrac ?? NaN, 65 / 110, 1e-6);
      t.equal('LO redline unset: not drawn', onScale.limitLoFrac, null);
      t.equal('LO redline 50 below the axis: not drawn', offScale.limitLoFrac, null);
      t.equal('HI redline 300 above the axis: not drawn', offScale.limitHiFrac, null);
    },
  ),

  test(
    'Timing: 200,000 samples at 20 kHz is a 10 s window. A first exceedance at index 150,000 happened (200,000 − 150,000) / 20,000 = 2.5 s ago',
    'The redline monitor reports when a limit was first crossed, relative to the newest sample.',
    async (t) => {
      const [r] = await t.gpu.finalize([{ n: 200_000, exceed: 7, firstExceed: 150_000 }], { sampleRate: 20_000 });
      t.equal('window length (s)', r.windowSeconds, 10);
      t.equal('exceedances (passed through)', r.exceedances, 7);
      t.equal('first exceedance index (passed through)', r.firstExceedance, 150_000);
      t.equal('first exceedance, seconds ago', r.firstExceedanceAgo, 2.5);
    },
  ),

  test(
    '70 channels in one dispatch (more than one 64-thread workgroup): channel k reports mean k',
    'The second workgroup must cover channels 64 to 69. An indexing slip there would show one channel’s numbers on another channel’s chart.',
    async (t) => {
      const states = Array.from({ length: 70 }, (_, k) => ({ n: 1, mean: k }));
      const out = await t.gpu.finalize(states);
      t.allNear('mean of each channel', out.map((r) => r.mean), states.map((s) => s.mean), 0);
    },
  ),

  test(
    'Hover tooltip: in a 10 s window shown as 1,000 columns, the mouse at the left edge reads column 0, centred 9.995 s ago; at the right edge, column 999, 0.005 s ago',
    'The tooltip gives the time and value range under the cursor. Column b is centred (1 − (b + ½) / 1000) · 10 s before the newest sample.',
    async (t) => {
      const env = Array.from({ length: 1000 }, (_, b) => [b, b + 0.5] as [number, number]);
      const left = await t.gpu.probe(env, 200_000, 0, 20_000);
      const right = await t.gpu.probe(env, 200_000, 0.9999, 20_000);
      t.equal('left edge: min (column 0)', left.min, 0);
      t.equal('left edge: max (column 0)', left.max, 0.5);
      t.near('left edge: seconds ago', left.secondsAgo, 9.995, 1e-5);
      t.equal('right edge: min (column 999)', right.min, 999);
      t.near('right edge: seconds ago', right.secondsAgo, 0.005, 1e-5);
    },
  ),

  test(
    'Hover over an empty column (no data yet) reports "no data" rather than a value',
    'An empty column is stored as min > max. The tooltip must not show the sentinel numbers.',
    async (t) => {
      const r = await t.gpu.probe([[3e38, -3e38]], 0, 0.5, 20_000);
      t.equal('valid', String(r.valid), 'false');
    },
  ),
]);
