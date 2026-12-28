import { suite, test } from '../harness';
import { naiveFloat32Variance, refStats } from '../reference';
import { Rng } from '../../gamemaster/sim/random';

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

export const statsSuite = suite('3 · Window statistics and redline detection', 'src/hotfire/gpu/shaders/stats.wgsl', [
  test(
    'The numbers 1, 2, …, 1000: n = 1000, mean = 500.5, min = 1, max = 1000, variance = (1000² − 1)/12',
    'Closed-form answers anyone can check by hand.',
    async (t) => {
      const s = await t.gpu.stats(range(1, 1000));
      t.equal('n', s.n, 1000);
      t.relNear('mean', s.mean, 500.5, 1e-6);
      t.equal('min', s.min, 1);
      t.equal('max', s.max, 1000);
      t.relNear('variance', s.variance, (1000 ** 2 - 1) / 12, 1e-5); // 83 333.25
    },
  ),

  test(
    'Textbook example {2, 4, 4, 4, 5, 5, 7, 9}: mean 5, population standard deviation exactly 2',
    'Confirms the population (÷n) definition is used, not the sample (÷(n−1)) one.',
    async (t) => {
      const s = await t.gpu.stats([2, 4, 4, 4, 5, 5, 7, 9]);
      t.near('mean', s.mean, 5, 1e-6);
      t.near('standard deviation', s.std, 2, 1e-6);
    },
  ),

  test(
    'Numerical stability: a 1 psi ripple on a 1,000,000 offset keeps its variance of ~1 in float32',
    'GPUs work in float32. The naive formula E[x²] − E[x]² cancels catastrophically when the mean is large compared with the noise. The shader avoids this in two ways: Welford/Chan updates, and accumulating x − K where K is the window’s first sample ("shifted data"). Without the shift, float32 can only resolve the running mean to 0.0625 at 10⁶, which costs ~0.4 % here.',
    async (t) => {
      const rng = new Rng(7);
      const x = Float32Array.from({ length: 100_000 }, () => 1_000_000 + rng.gauss());
      const ref = refStats(x);
      const s = await t.gpu.stats(x);
      t.relNear('mean', s.mean, ref.mean, 1e-7);
      t.relNear('variance', s.variance, ref.variance, 1e-5);
      const naive = naiveFloat32Variance(x);
      t.isTrue('naive float32 formula is badly wrong here (> 50 % error)', Math.abs(naive - ref.variance) > 0.5 * ref.variance, `naive = ${naive}`);
      t.note(`True variance ${ref.variance.toFixed(5)}. GPU (shifted Welford/Chan) ${s.variance.toFixed(5)}. Naive float32 E[x²]−E[x]² gives ${naive}.`);
    },
  ),

  test(
    'Half a million samples (524,288 = 2¹⁹, a full ring) agree with a float64 CPU reference',
    'Exercises the multi-pass reduction: 128 workgroups produce partial results, which a second pass merges.',
    async (t) => {
      const rng = new Rng(11);
      const x = Float32Array.from({ length: 1 << 19 }, () => 50 + rng.uniform(-100, 100));
      const ref = refStats(x);
      const s = await t.gpu.stats(x);
      t.equal('n', s.n, 1 << 19);
      t.near('mean', s.mean, ref.mean, 1e-3);
      t.relNear('variance', s.variance, ref.variance, 1e-4);
      t.equal('min', s.min, ref.min);
      t.equal('max', s.max, ref.max);
    },
  ),

  test(
    'Workgroup edge cases: windows of 1, 255, 256, 257, 4095, 4096, 4097 and 8193 samples give the exact count and the right mean',
    'Off-by-one errors in parallel code hide at multiples of the workgroup size (256) and chunk size (4096).',
    async (t) => {
      for (const n of [1, 255, 256, 257, 4095, 4096, 4097, 8193]) {
        const x = range(1, n);
        const s = await t.gpu.stats(x);
        t.equal(`n = ${n}: count`, s.n, n);
        t.relNear(`n = ${n}: mean = (n+1)/2`, s.mean, (n + 1) / 2, 1e-6);
      }
    },
  ),

  test(
    'Many channels in one dispatch: each channel’s result comes only from its own samples',
    'Production runs all 19 channels in one dispatch. Cross-talk between channels would be a serious bug.',
    async (t) => {
      const values = [3, -7, 1e4, 0.25];
      const chans = values.map((v) => new Array(5000).fill(v));
      const out = await t.gpu.statsMulti(chans);
      values.forEach((v, ch) => {
        t.equal(`channel ${ch}: mean`, out[ch].mean, v);
        t.equal(`channel ${ch}: variance`, out[ch].variance, 0);
      });
    },
  ),

  test(
    'Redlines: with limits [0, 10], the samples 12, 15 and −2 are exceedances, the first at index 2. Values exactly on a limit are not',
    'Redline exceedances are how a test conductor (or an automatic abort) learns something went wrong.',
    async (t) => {
      const x = [0, 5, 12, 3, 15, -2, 7, 10];
      const s = await t.gpu.stats(x, { lo: 0, hi: 10 });
      t.equal('exceedance count', s.exceedances, 3);
      t.equal('first exceedance index', s.firstExceedance, 2);
    },
  ),

  test(
    'The first exceedance is found exactly even when it is far into a 500,000-sample window (index 300,000; another at 400,000)',
    'The "first" index has to survive the merge across workgroups. The earliest one must win, not the last one written.',
    async (t) => {
      const x = new Float32Array(500_000).fill(100);
      x[400_000] = 999;
      x[300_000] = 999;
      const s = await t.gpu.stats(x, { hi: 160 });
      t.equal('exceedance count', s.exceedances, 2);
      t.equal('first exceedance index', s.firstExceedance, 300_000);
    },
  ),

  test(
    'A window that wraps around the end of the ring gives the same answer as the same data stored contiguously',
    'The live window almost always straddles the ring’s wrap point.',
    async (t) => {
      const x = [4, 8, 15, 16, 23, 42, 7, 1, 9, 3];
      const flat = await t.gpu.stats(x, { capacity: 16, start: 0 });
      const wrapped = await t.gpu.stats(x, { capacity: 16, start: 12 }); // slots 12..15, then 0..5
      t.equal('mean', wrapped.mean, flat.mean);
      t.equal('variance', wrapped.variance, flat.variance);
      t.equal('min', wrapped.min, 1);
      t.equal('max', wrapped.max, 42);
    },
  ),

  test(
    'An empty window reports n = 0 and no exceedances',
    'Right after start-up there is no data. Readouts must show "no data", not garbage.',
    async (t) => {
      const s = await t.gpu.stats([]);
      t.equal('n', s.n, 0);
      t.equal('exceedances', s.exceedances, 0);
      t.equal('first exceedance', s.firstExceedance, null);
    },
  ),
]);
