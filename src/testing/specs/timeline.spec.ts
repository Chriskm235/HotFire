import { suite, test } from '../harness';
import { CH, CHANNELS, NUM_CH, NUM_RAW } from '../../shared/channels';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import { baseBlockSize } from '../../hotfire/gpu/kernels/history';
import { STATS_BYTES } from '../../hotfire/gpu/kernels/stats';
import { HotFireSimulator } from '../../gamemaster/sim/hotfire';
import { refStats } from '../reference';
import type { GpuContext } from '../../hotfire/gpu/context';

const FS = 20_000;
const NO_EXCEEDANCE = 0xffffffff;

/** Repeatable pseudo-random numbers in [0, 1). */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

/**
 * Test data in engineering units, as float32 (what the GPU stores). Chamber pressure wanders
 * around 152 psia and now and then crosses its 160 psia redline; the ox tank sits at 250 psia
 * with small noise. Every other channel is 0.
 */
function synth(n: number, seed: number): Float32Array[] {
  const rnd = lcg(seed);
  const data = Array.from({ length: NUM_RAW }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    data[CH.PC][i] = 152 + 6 * Math.sin((2 * Math.PI * i) / 3000) + 3 * (rnd() - 0.5);
    data[CH.PTANK_OX][i] = 250 + 0.2 * (rnd() - 0.5);
  }
  return data;
}

/** Feed channel-major chunks of `data` to the engine, `chunk` samples per channel at a time. */
function ingestAll(ctx: GpuContext, engine: TelemetryEngine, data: Float32Array[], chunk = 2000, from = 0, to = data[0].length) {
  for (let off = from; off < to; off += chunk) {
    const n = Math.min(chunk, to - off);
    const values = new Float32Array(NUM_RAW * n);
    for (let ch = 0; ch < NUM_RAW; ch++) values.set(data[ch].subarray(off, off + n), ch * n);
    const enc = ctx.device.createCommandEncoder();
    engine.ingest(enc, values, n, 'eu');
    ctx.submit(enc);
  }
}

interface Block { n: number; exceed: number; firstExceed: number | null; mean: number; variance: number; min: number; max: number }

/** Read the history store back: block-major, NUM_CH Stats structs per block (layout of stats.wgsl). */
async function readBlocks(ctx: GpuContext, engine: TelemetryEngine): Promise<Block[][]> {
  const count = engine.history.count;
  const buf = await ctx.read(engine.history.blocks, Math.max(1, count) * NUM_CH * STATS_BYTES);
  const u = new Uint32Array(buf);
  const f = new Float32Array(buf);
  return Array.from({ length: count }, (_, b) =>
    Array.from({ length: NUM_CH }, (_, ch) => {
      const o = (b * NUM_CH + ch) * 8;
      return {
        n: u[o], exceed: u[o + 1], firstExceed: u[o + 2] === NO_EXCEEDANCE ? null : u[o + 2],
        mean: f[o + 3] + f[o + 4], variance: f[o + 5] / u[o], min: f[o + 6], max: f[o + 7],
      };
    }),
  );
}

/** Check every block of channel `ch` against a float64 reference over the same samples. */
function checkBlocks(t: Parameters<Parameters<typeof test>[2]>[0], blocks: Block[][], data: Float32Array[], ch: number, bs: number) {
  const tag = CHANNELS[ch].tag;
  const { lo, hi } = CHANNELS[ch].limits;
  const refs = blocks.map((_, b) => refStats(data[ch].subarray(b * bs, (b + 1) * bs), lo, hi));
  const got = blocks.map((b) => b[ch]);
  t.allNear(`${tag}: samples per block`, got.map((g) => g.n), refs.map((r) => r.n), 0);
  t.allNear(`${tag}: block mean`, got.map((g) => g.mean), refs.map((r) => r.mean), 1e-4);
  t.allNear(`${tag}: block variance`, got.map((g) => g.variance), refs.map((r) => r.variance), 2e-4);
  t.allNear(`${tag}: block min (exact)`, got.map((g) => g.min), refs.map((r) => r.min), 0);
  t.allNear(`${tag}: block max (exact)`, got.map((g) => g.max), refs.map((r) => r.max), 0);
  t.allNear(`${tag}: redline exceedances per block`, got.map((g) => g.exceed), refs.map((r) => r.exceedances), 0);
  t.allNear(`${tag}: first exceedance in each block (−1 = none)`, got.map((g) => g.firstExceed ?? -1), refs.map((r) => r.firstExceedance ?? -1), 0);
}

async function readout(ctx: GpuContext, engine: TelemetryEngine, windowSamples: number, end?: number) {
  const enc = ctx.device.createCommandEncoder();
  engine.analyze(enc, windowSamples, 1000, 512, end);
  ctx.submit(enc);
  await engine.afterSubmit();
  return engine.latest!;
}

export const timelineSuite = suite('11 · Timeline: the whole run as block summaries, and scrubbing back through it', 'src/hotfire/gpu/shaders/history.wgsl', [
  test(
    'Every 256 samples (12.8 ms at 20 kHz) become one block summary holding exactly their count, mean, variance, min, max and redline exceedances',
    'The timeline can only show the past if the summaries are right. Each block is checked against a float64 reference over the same 256 samples.',
    async (t) => {
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 15, maxChunk: 2000, fftSize: 4096 });
      const n = 256 * 50 + 100;
      const data = synth(n, 1);
      ingestAll(t.gpu.ctx, engine, data);
      t.equal('block size at 20 kHz (samples)', engine.history.blockSize, 256);
      t.equal('complete blocks (the last 100 samples wait for the 51st)', engine.history.count, 50);
      const blocks = await readBlocks(t.gpu.ctx, engine);
      checkBlocks(t, blocks, data, CH.PC, 256);
      checkBlocks(t, blocks, data, CH.PTANK_OX, 256);
      const crossings = blocks.reduce((a, b) => a + b[CH.PC].exceed, 0);
      t.note(`The test data crosses the 160 psia Pc redline ${crossings} times in ${n.toLocaleString('en-US')} samples, spread over several blocks.`);
    },
  ),

  test(
    'Scrubbing back to a moment still in the ring gives exactly the numbers the screen showed live at that moment',
    'An operator who goes back to look at something must see what was on screen then, not an approximation of it.',
    async (t) => {
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 17, maxChunk: 2000, fftSize: 4096 });
      const data = synth(60_000, 2);
      ingestAll(t.gpu.ctx, engine, data, 2000, 0, 40_000);
      const live = await readout(t.gpu.ctx, engine, FS);
      ingestAll(t.gpu.ctx, engine, data, 2000, 40_000, 60_000);
      const back = await readout(t.gpu.ctx, engine, FS, 40_000);
      t.note('Live at 2.0 s (40,000 samples), then 1.0 s more data, then the playhead moved back to 2.0 s. Window = 1.0 s.');
      t.equal('view: the window came from full-rate samples', String(back.view.fullRate), 'true');
      t.equal('view: not live', String(back.view.live), 'false');
      for (const ch of [CH.PC, CH.PTANK_OX]) {
        const tag = CHANNELS[ch].tag;
        t.equal(`${tag} mean, then vs. now`, back.window[ch].mean, live.window[ch].mean);
        t.equal(`${tag} σ, then vs. now`, back.window[ch].std, live.window[ch].std);
        t.equal(`${tag} min, then vs. now`, back.window[ch].min, live.window[ch].min);
        t.equal(`${tag} max, then vs. now`, back.window[ch].max, live.window[ch].max);
        t.equal(`${tag} exceedances, then vs. now`, back.window[ch].exceedances, live.window[ch].exceedances);
        t.equal(`${tag} "now" (last 50 ms), then vs. now`, back.now[ch].mean, live.now[ch].mean);
      }
      t.equal('Pc first exceedance (window index), then vs. now', back.window[CH.PC].firstExceedance, live.window[CH.PC].firstExceedance);
    },
  ),

  test(
    'After the samples have left the ring, the same window rebuilt from history blocks matches the full-rate numbers on all 19 channels, through a hard start',
    'Two engines get the same simulated run with a hard start. One still holds the window at full rate; the other has only the block summaries left. Their statistics must agree.',
    async (t) => {
      const sim = new HotFireSimulator(FS, 7);
      sim.inject('hard-start');
      const full = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 17, maxChunk: 2000, fftSize: 4096 });
      const small = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 14, maxChunk: 2000, fftSize: 4096 });
      for (let k = 0; k < 30; k++) {
        const chunk = Float32Array.from(sim.generate(2000));
        for (const e of [full, small]) {
          const enc = t.gpu.device.createCommandEncoder();
          e.ingest(enc, chunk, 2000, 'counts');
          t.gpu.ctx.submit(enc);
        }
      }
      // 3.0 s ingested. Window: blocks 112 – 191, i.e. samples 28,672 – 49,151 (1.434 – 2.458 s), over the ignition at 1.5 s.
      const end = 192 * 256;
      const count = 80 * 256;
      const a = await readout(t.gpu.ctx, full, count, end);
      const b = await readout(t.gpu.ctx, small, count, end);
      t.note(`Full engine: ring holds all 60,000 samples. Small engine: ring holds the last 16,384 (from sample ${small.oldestInRing.toLocaleString('en-US')}), so the window is rebuilt from blocks.`);
      t.equal('full engine: from full-rate samples', String(a.view.fullRate), 'true');
      t.equal('small engine: from history blocks', String(b.view.fullRate), 'false');
      t.equal('small engine: spectrum still offered (it needs only the 4,096 samples before the playhead, which are in the ring)', String(b.view.spectrum), 'true');
      let worstMean = 0, worstStd = 0, minMax = 0, exceed = 0, first = 0, nDiff = 0;
      let worstAt = '';
      for (let ch = 0; ch < NUM_CH; ch++) {
        const x = a.window[ch];
        const y = b.window[ch];
        const scale = Math.max(1, Math.abs(x.mean));
        const em = Math.abs(x.mean - y.mean) / scale;
        if (em > worstMean) [worstMean, worstAt] = [em, CHANNELS[ch].tag];
        worstStd = Math.max(worstStd, Math.abs(x.std - y.std) / Math.max(x.std, 1e-3 * scale));
        if (x.min !== y.min || x.max !== y.max) minMax++;
        if (x.exceedances !== y.exceedances) exceed++;
        if (x.firstExceedance !== y.firstExceedance) first++;
        if (x.n !== y.n) nDiff++;
      }
      t.equal('channels whose window size differs', nDiff, 0);
      t.isTrue('worst mean difference ≤ 1·10⁻⁵ (relative)', worstMean <= 1e-5, `${worstMean.toExponential(2)} (${worstAt})`);
      t.isTrue('worst σ difference ≤ 1·10⁻³ (relative)', worstStd <= 1e-3, worstStd.toExponential(2));
      t.equal('channels whose min or max differs', minMax, 0);
      t.equal('channels whose exceedance count differs', exceed, 0);
      t.equal('channels whose first exceedance differs', first, 0);
      t.isTrue('the hard start is in the window (Pc over redline)', b.window[CH.PC].exceedances > 0, `${b.window[CH.PC].exceedances} samples, peak ${b.window[CH.PC].max.toFixed(1)} psia`);
    },
  ),

  test(
    'When the store fills, neighbouring blocks merge in pairs: after two merges each block holds 1,024 samples and still equals the float64 statistics of those samples',
    'This is what lets the timeline keep the whole run, however long: the history gets coarser instead of being cut off. The merge uses the same exact Chan formula as the window reduction.',
    async (t) => {
      // A 64-block store, merged 8 blocks per dispatch, so the run below needs two compactions in several chunks.
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 15, maxChunk: 2000, fftSize: 4096, historyBlocks: 64, historyChunk: 8 });
      const n = 40_000;
      const data = synth(n, 3);
      ingestAll(t.gpu.ctx, engine, data);
      t.equal('compactions', engine.history.compactions, 2);
      t.equal('block size (samples)', engine.history.blockSize, 1024);
      t.equal('complete blocks', engine.history.count, Math.floor(n / 1024));
      const blocks = await readBlocks(t.gpu.ctx, engine);
      checkBlocks(t, blocks, data, CH.PC, 1024);
      checkBlocks(t, blocks, data, CH.PTANK_OX, 1024);
    },
  ),

  test(
    'A single 50 µs spike anywhere in the run shows on the timeline overview, and only its column is marked as over the redline',
    'The overview squeezes the whole run into one row of pixels. Min/max per block keep every extreme, so a one-sample event is never averaged away, even after the store has merged blocks.',
    async (t) => {
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 15, maxChunk: 2000, fftSize: 4096, historyBlocks: 64, historyChunk: 8 });
      const n = 40_000;
      const data = synth(n, 4).map((c, ch) => (ch === CH.PC ? c.map(() => 140) : c)); // Pc flat at 140 psia …
      const at = 23_456;
      data[CH.PC][at] = 175; // … except one sample at 175 psia, over the 160 psia redline
      ingestAll(t.gpu.ctx, engine, data);
      const columns = 20;
      const enc = t.gpu.device.createCommandEncoder();
      engine.analyzeOverview(enc, columns);
      t.gpu.ctx.submit(enc);
      const env = new Float32Array(await t.gpu.ctx.read(engine.overviewEnvelope, NUM_CH * columns * 8));
      const ex = new Uint32Array(await t.gpu.ctx.read(engine.overviewExceed, NUM_CH * columns * 4));
      const bs = engine.history.blockSize;
      const blocks = engine.history.count;
      const block = Math.floor(at / bs);
      let col = 0;
      while (Math.floor(((col + 1) * blocks) / columns) <= block) col++; // the column whose blocks include the spike (decimate rule)
      t.note(`${blocks} blocks of ${bs} samples in ${columns} columns; the spike at sample ${at.toLocaleString('en-US')} is in block ${block}, column ${col}.`);
      const pcMax = Array.from({ length: columns }, (_, b) => env[(CH.PC * columns + b) * 2 + 1]);
      t.equal('Pc max in the spike’s column', pcMax[col], 175);
      t.equal('Pc max in every other column', Math.max(...pcMax.filter((_, b) => b !== col)), 140);
      t.equal('Pc exceedances in the spike’s column', ex[CH.PC * columns + col], 1);
      t.equal('Pc exceedances in all other columns', Array.from(ex.subarray(CH.PC * columns, (CH.PC + 1) * columns)).reduce((a, v) => a + v, 0) - ex[CH.PC * columns + col], 0);
      const every = Array.from({ length: columns }, (_, b) => data[CH.PC][Math.floor((b * n) / columns)]);
      t.isTrue('for contrast: one sample per column would miss it', Math.max(...every) === 140, `max of every ${n / columns}th sample = ${Math.max(...every)}`);
    },
  ),

  test(
    'The readout says where its numbers came from: live or at the playhead, full rate or blocks, with or without a spectrum',
    'The screen has to say so when it is showing the past, or when an old window is at block resolution and has no spectrum. Block size follows the sample rate so a block lasts about 10–20 ms.',
    async (t) => {
      t.equal('block size at 20 kHz', baseBlockSize(20_000), 256);
      t.equal('block size at 1 kHz', baseBlockSize(1000), 8);
      t.equal('block size at 100 Hz', baseBlockSize(100), 1);
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 15, maxChunk: 2000, fftSize: 4096 });
      ingestAll(t.gpu.ctx, engine, synth(60_000, 5));
      const live = await readout(t.gpu.ctx, engine, FS);
      t.equal('live: ends at the newest sample', live.view.end, 60_000);
      t.equal('live: flags', `${live.view.live} / ${live.view.fullRate} / ${live.view.spectrum}`, 'true / true / true');
      const recent = await readout(t.gpu.ctx, engine, 4000, 50_000);
      t.equal('0.5 s back (in the ring): live / full rate / spectrum', `${recent.view.live} / ${recent.view.fullRate} / ${recent.view.spectrum}`, 'false / true / true');
      const old = await readout(t.gpu.ctx, engine, 4000, 20_000);
      t.equal('2 s back (left the ring): live / full rate / spectrum', `${old.view.live} / ${old.view.fullRate} / ${old.view.spectrum}`, 'false / false / false');
      t.equal('2 s back: window size = whole blocks covering 4,000 samples (16 × 256)', old.window[CH.PC].n, 4096);
      const beyond = await readout(t.gpu.ctx, engine, 4000, 99_999);
      t.equal('a playhead past the newest sample is held at it', beyond.view.end, 60_000);
    },
  ),
]);
