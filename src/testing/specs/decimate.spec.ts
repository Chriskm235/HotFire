import { suite, test } from '../harness';
import { refDecimate } from '../reference';

export const decimateSuite = suite('4 · Plot decimation (min/max envelope)', 'src/hotfire/gpu/shaders/decimate.wgsl', [
  test(
    '12 samples into 4 screen columns: each column holds the min and max of its 3 samples',
    'This is the basic contract the chart relies on.',
    async (t) => {
      const x = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8];
      const env = await t.gpu.decimate(x, 4);
      const expected: Array<[number, number]> = [[1, 4], [1, 9], [2, 6], [3, 8]];
      expected.forEach(([mn, mx], b) => {
        t.equal(`column ${b}: min`, env[b][0], mn);
        t.equal(`column ${b}: max`, env[b][1], mx);
      });
    },
  ),

  test(
    'Uneven split, 10 samples into 4 columns: columns cover samples [0,2) [2,5) [5,7) [7,10). Every sample is in exactly one column',
    'Gaps or overlaps between columns would hide or duplicate data.',
    async (t) => {
      const x = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]; // value = 10·(index+1)
      const env = await t.gpu.decimate(x, 4);
      const ranges = [[0, 2], [2, 5], [5, 7], [7, 10]];
      ranges.forEach(([lo, hi], b) => {
        t.equal(`column ${b}: min is sample ${lo}`, env[b][0], x[lo]);
        t.equal(`column ${b}: max is sample ${hi - 1}`, env[b][1], x[hi - 1]);
      });
    },
  ),

  test(
    'A single-sample spike is never lost: 500,000 samples into 1,000 columns, spike at index 123,457 shows in column 246',
    'This is why the viewer uses min/max decimation. A 50 µs pressure spike must be visible at any zoom. Keeping every 500th sample would miss it.',
    async (t) => {
      const x = new Float32Array(500_000);
      for (let i = 0; i < x.length; i++) x[i] = Math.sin(i / 1000);
      x[123_457] = 1000;
      const env = await t.gpu.decimate(x, 1000);
      t.equal('column 246 max', env[246][1], 1000);
      t.equal('largest value over all columns', Math.max(...env.map((e) => e[1])), 1000);
      t.isTrue('naive "every 500th sample" decimation would miss it', x[123_500] < 2, `sample 123,500 = ${x[123_500].toFixed(3)}`);
    },
  ),

  test(
    'Fewer samples than columns: 3 samples into 6 columns gives 10, 10, 20, 20, 30, 30',
    'Zoomed in, the chart stretches samples rather than leaving empty columns.',
    async (t) => {
      const env = await t.gpu.decimate([10, 20, 30], 6);
      t.allNear('column minimums', env.map((e) => e[0]), [10, 10, 20, 20, 30, 30], 0);
      t.allNear('column maximums', env.map((e) => e[1]), [10, 10, 20, 20, 30, 30], 0);
    },
  ),

  test(
    'Wrapped window, 2,000 random samples into 37 columns: identical to the CPU reference',
    'Same rule, arbitrary sizes, starting near the end of the ring so the window wraps.',
    async (t) => {
      let s = 1;
      const x = Array.from({ length: 2000 }, () => ((s = (s * 16807) % 2147483647) / 2147483647) * 200 - 100);
      const env = await t.gpu.decimate(Float32Array.from(x), 37, { capacity: 2048, start: 1500 });
      const ref = refDecimate(Float32Array.from(x), 37);
      t.allNear('column minimums', env.map((e) => e[0]), ref.map((e) => e[0]), 0);
      t.allNear('column maximums', env.map((e) => e[1]), ref.map((e) => e[1]), 0);
    },
  ),

  test(
    'Empty window: every column is marked empty (min > max), so nothing is drawn',
    'At start-up the chart must stay blank, not draw a line at zero.',
    async (t) => {
      const env = await t.gpu.decimate([], 8);
      t.isTrue('all 8 columns empty', env.every(([mn, mx]) => mn > mx), JSON.stringify(env[0]));
    },
  ),
]);
