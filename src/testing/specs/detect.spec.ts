import { suite, test, type TestTools } from '../harness';
import { refStats } from '../reference';
import { CH, CHANNELS, NUM_RAW } from '../../shared/channels';
import { TelemetryEngine, MONITOR_SECONDS } from '../../hotfire/gpu/engine';
import { FailureDetector, type Anomaly } from '../../hotfire/detect/detector';
import { RunLog, detectorEntry, standChanges } from '../../hotfire/run-log';
import { FAILURE_MODES, type FailureModeId } from '../../hotfire/failure-modes';
import { HotFireSimulator, type TestMode } from '../../gamemaster/sim/hotfire';
import { defaultSpec, type FaultKind, type ParamValue } from '../../gamemaster/sim/faults';

/**
 * The failure detector end to end: the simulator (with one Game Master fault), raw ADC counts
 * through the GPU pipeline, the GPU's 100 ms monitor window, then HotFire's detector. The
 * detector never sees which fault is running; these tests are the only place that knows.
 */
const FS = 20_000;
const CHUNK = 2000; // 100 ms: one monitor window per chunk

/** Run the stand for `seconds` with an optional fault (added at 0.5 s, with its default timing), feeding the detector every 100 ms. */
async function runDetector(t: TestTools, mode: TestMode, seconds: number, fault?: { kind: FaultKind; params?: Record<string, ParamValue>; atS?: number; rampS?: number }) {
  const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 18, maxChunk: CHUNK, fftSize: 4096 });
  const sim = new HotFireSimulator(FS, 3);
  sim.setMode(mode);
  const det = new FailureDetector();
  const log = new RunLog();
  const steps = Math.round((seconds * FS) / CHUNK);
  const faultStep = Math.round(((fault?.atS ?? 0.5) * FS) / CHUNK);
  for (let k = 0; k < steps; k++) {
    if (fault && k === faultStep) {
      const d = defaultSpec(fault.kind);
      sim.addFault({ kind: fault.kind, params: { ...d.params, ...fault.params }, timing: { ...d.timing, start: d.timing.start === 'next-ignition' ? 'next-ignition' : 'now', rampS: fault.rampS ?? d.timing.rampS } });
    }
    const enc = t.gpu.device.createCommandEncoder();
    engine.ingest(enc, Float32Array.from(sim.generate(CHUNK)), CHUNK, 'counts');
    engine.analyze(enc, CHUNK, 1000, 64);
    t.gpu.ctx.submit(enc);
    await engine.afterSubmit();
    const m = engine.latest!.monitor!;
    for (const e of det.update({ end: m.end, sampleRate: FS, stats: m.stats, peak: m.peak })) {
      const d = detectorEntry(e);
      log.add(e.at, d.kind, d.text, d.detail, d.anomaly);
    }
  }
  return { det, log };
}

const name = (mode: FailureModeId, on?: number) => FAILURE_MODES[mode].name + (on === undefined ? '' : ` on ${CHANNELS[on].tag}`);
const verdicts = (a: Anomaly) => a.candidates.map((c) => `${c.verdict === 'likely' ? '+' : c.verdict === 'ruled-out' ? '−' : '?'}${c.mode}${c.on === undefined ? '' : '@' + CHANNELS[c.on].tag}`).join(' ');

/** One row of the diagnosis table: the fault, the anomaly it should raise, and the cause that should come out likely. */
interface Case {
  kind: FaultKind;
  params?: Record<string, ParamValue>;
  rule: string;
  likely: FailureModeId;
  on?: number;
}

async function diagnose(t: TestTools, cases: Case[], seconds = 12) {
  for (const c of cases) {
    const { det } = await runDetector(t, 'auto', seconds, { kind: c.kind, params: c.params });
    // a rule can fire more than once in a run (e.g. once per firing): take the instance that reached the best verdict
    const all = det.anomalies.filter((x) => x.rule === c.rule);
    const a = all.find((x) => x.candidates.some((k) => k.mode === c.likely && k.on === c.on && k.verdict === 'likely')) ?? all[0];
    t.isTrue(`${c.kind}: anomaly "${c.rule}" raised`, !!a, a ? `“${a.title}” at T+ ${(a.start / FS).toFixed(2)} s` : `not raised; got ${det.anomalies.map((x) => x.rule).join(', ') || 'none'}`);
    if (!a) continue;
    const cand = a.candidates.find((x) => x.mode === c.likely && x.on === c.on);
    t.equal(`${c.kind}: verdict on “${name(c.likely, c.on)}”`, cand?.verdict ?? 'not listed', 'likely');
    t.note(`${c.kind} → ${c.rule}: ${verdicts(a)}${cand?.why ? ` · evidence: ${cand.why}` : ''}`);
  }
}

export const detectSuite = suite('14 · Failure detection: anomalies and their likely causes', 'src/hotfire/detect/detector.ts · expectations.ts · src/hotfire/run-log.ts', [
  test(
    'The monitor window is the newest 100 ms at the live end, even while the timeline shows an older moment',
    'The detector must watch the stand now, whatever the operator is reviewing. This checks the GPU’s monitor statistics against a float64 reduction of the last 2,000 samples.',
    async (t) => {
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 16, maxChunk: CHUNK, fftSize: 4096 });
      const n = 3 * CHUNK;
      const pc = Array.from({ length: n }, (_, i) => 100 + 20 * Math.sin(i / 37) + i / 300);
      for (let k = 0; k < 3; k++) {
        const chunk = new Float32Array(NUM_RAW * CHUNK);
        chunk.set(pc.slice(k * CHUNK, (k + 1) * CHUNK), CH.PC * CHUNK);
        const enc = t.gpu.device.createCommandEncoder();
        engine.ingest(enc, chunk, CHUNK, 'eu');
        t.gpu.ctx.submit(enc);
      }
      const enc = t.gpu.device.createCommandEncoder();
      engine.analyze(enc, 1000, 500, 64, 2500); // the view: 1,000 samples ending at sample 2,500 (reviewing)
      t.gpu.ctx.submit(enc);
      await engine.afterSubmit();
      const r = engine.latest!;
      const m = r.monitor!;
      const ref = refStats(Float32Array.from(pc.slice(n - MONITOR_SECONDS * FS)));
      t.equal('view end (the timeline playhead)', r.view.end, 2500);
      t.equal('monitor end (the newest sample)', m.end, n);
      t.equal('monitor samples', m.stats[CH.PC].n, MONITOR_SECONDS * FS);
      t.near('monitor mean Pc (psia)', m.stats[CH.PC].mean, ref.mean, 1e-3);
      t.near('monitor σ Pc (psia)', m.stats[CH.PC].std, Math.sqrt(ref.variance), 1e-3);
      t.near('monitor min Pc', m.stats[CH.PC].min, ref.min, 1e-4);
      t.near('monitor max Pc', m.stats[CH.PC].max, ref.max, 1e-4);
      t.equal('spectrum peak passed on while reviewing (it belongs to the view)', m.peak === null ? 'none' : 'some', 'none');
    },
  ),

  test(
    'A healthy stand raises no anomaly: auto sequence, a steady burn and pulse mode',
    'A detector that cries wolf gets ignored. Every rule must stay quiet through starts, stops, pulse trains and purges on a healthy stand.',
    async (t) => {
      for (const [mode, s] of [['auto', 22], ['burn', 8], ['pulse', 8]] as Array<[TestMode, number]>) {
        const { det, log } = await runDetector(t, mode, s);
        t.equal(`${mode}, ${s} s: anomalies`, det.anomalies.map((a) => a.title).join('; ') || 'none', 'none');
        if (mode === 'auto') {
          const ms = log.entries.filter((e) => e.kind === 'milestone').map((e) => `${(e.at / FS).toFixed(1)} ${e.text}`);
          t.note(`Milestones: ${ms.join(' · ')}`);
          t.isTrue('auto: a steady firing is logged', ms.some((x) => x.includes('Steady firing: Pc 125.0 psia')), `${ms.length} milestones`);
          t.isTrue('auto: the pulse train is logged as one pulsed firing', ms.some((x) => x.includes('Pulsed firing')), `${ms.length} milestones`);
        }
      }
    },
  ),

  test(
    'Sensor faults: each raises its anomaly and the true cause comes out likely',
    'A broken sensor must not be mistaken for a broken engine. The detector checks each suspect channel against the channels that should agree with it.',
    (t) =>
      diagnose(t, [
        { kind: 'sensor-open', rule: `pinned:${CH.T_WALL}`, likely: 'sensor-open' },
        { kind: 'sensor-stuck', rule: 'pc-low', likely: 'sensor-stuck' },
        { kind: 'sensor-drift', rule: 'tank-high:0', likely: 'sensor-drift', on: CH.PTANK_OX },
        { kind: 'sensor-bias', rule: 'flow-high:0', likely: 'sensor-bias', on: CH.MDOT_OX },
        { kind: 'sensor-noise', rule: `noisy:${CH.THRUST}`, likely: 'sensor-noise' },
        { kind: 'sensor-intermittent', rule: `glitch:${CH.T_THROAT}`, likely: 'sensor-intermittent' },
      ]),
  ),

  test(
    'Feed-system faults: leaks, clogs, cavitation, helium, regulator and valve',
    'Each changes the flows and pressures in its own pattern; the detector tells them apart by which side moved and what the tank, Pc and cell pressure did.',
    (t) =>
      diagnose(t, [
        { kind: 'leak', rule: 'flow-shut:0', likely: 'leak' },
        { kind: 'clog', rule: 'flow-low:1', likely: 'clog' },
        { kind: 'cavitation', rule: 'flow-low:0', likely: 'cavitation' },
        { kind: 'gas-ingestion', rule: 'pc-low', likely: 'gas-ingestion' },
        { kind: 'regulator', rule: 'flow-high:0', likely: 'regulator' },
        { kind: 'valve', rule: 'burning-shut', likely: 'valve' },
      ]),
  ),

  test(
    'Combustion faults: hard start, chug, acoustic instability, no light, throat erosion, film-cooling loss',
    'Rough or missing combustion must be told apart from sensor noise: the detector uses the vibration spectrum and the agreement between Pc, thrust and the injector pressures.',
    (t) =>
      diagnose(t, [
        { kind: 'hard-start', rule: 'hard-start', likely: 'hard-start' },
        { kind: 'chug', rule: `noisy:${CH.PC}`, likely: 'chug' },
        { kind: 'acoustic', rule: `noisy:${CH.PC}`, likely: 'acoustic' },
        { kind: 'no-light', rule: 'pc-low', likely: 'no-light' },
        { kind: 'throat-erosion', rule: 'thrust-high', likely: 'throat-erosion' },
        { kind: 'cooling-loss', rule: `temp-high:${CH.T_WALL}`, likely: 'cooling-loss' },
      ]),
  ),

  test(
    'Stand and facility faults: loose thrust mount, mysterious vibration, vacuum pump trip',
    'Faults outside the engine show up in the load cell, the accelerometers and the cell pressure, not in the combustion numbers.',
    (t) =>
      diagnose(t, [
        { kind: 'loose-mount', rule: 'thrust-ringing', likely: 'loose-mount' },
        { kind: 'vibration', rule: 'vib-tone', likely: 'vibration' },
        { kind: 'vacuum-pump', rule: 'cell-high', likely: 'vacuum-pump' },
      ]),
  ),

  test(
    'Causes are weighed as the stand changes state: a clog that starts as a burn ends is diagnosed at the next steady firing',
    'An anomaly seen at the end of a burn cannot be explained yet: the detector keeps it open through the shutdown and the pulse train, then eliminates causes when the next steady firing gives evidence.',
    async (t) => {
      // the auto sequence's first burn ends at 4.6 s; the clog starts at full strength at 4.2 s, near its end
      const { det, log } = await runDetector(t, 'auto', 17.5, { kind: 'clog', atS: 4.2, rampS: 0 });
      const a = det.anomalies.find((x) => x.rule === 'flow-low:1');
      t.isTrue('anomaly "Fuel flow low" raised during the first burn', !!a && a.start / FS < 4.7, a ? `T+ ${(a.start / FS).toFixed(2)} s` : 'not raised');
      if (!a) return;
      const verdictAt = (mode: FailureModeId) => a.candidates.find((c) => c.mode === mode)!;
      const clog = verdictAt('clog');
      t.equal('clog: verdict', clog.verdict, 'likely');
      t.isTrue('clog: decided during the second burn (after 15.5 s), not during the shutdown', clog.at / FS > 15.5, `T+ ${(clog.at / FS).toFixed(2)} s`);
      t.equal('main valve malfunction: verdict', verdictAt('valve').verdict, 'ruled-out');
      t.equal('regulator: verdict', verdictAt('regulator').verdict, 'ruled-out');
      t.equal('anomaly still open (the clog persists)', a.end, null);
      const diag = log.entries.filter((e) => e.anomaly === a.id).map((e) => `${(e.at / FS).toFixed(2)} ${e.text}`);
      t.note(`Log for this anomaly: ${diag.join(' · ')}`);
    },
  ),

  test(
    'The run log keeps entries in time order and words the stand’s state changes',
    'The Log tab’s Go to button moves the timeline to an entry’s sample, so each entry must carry the right sample and sit in order even when it arrives late.',
    async (t) => {
      const log = new RunLog(4);
      log.add(100, 'state', 'a');
      log.add(300, 'milestone', 'c');
      log.add(200, 'warning', 'b (logged late, from where it started)');
      log.add(300, 'diagnosis', 'd');
      t.equal('order by sample', log.entries.map((e) => e.at).join(','), '100,200,300,300');
      t.equal('same sample: order of arrival', log.entries.slice(2).map((e) => e.text).join(','), 'c,d');
      log.add(400, 'state', 'e');
      t.equal('over the limit (4): the oldest goes', log.entries.map((e) => e.text[0]).join(','), 'b,c,d,e');
      t.equal(
        'first report: only what is on',
        standChanges(null, { stand: 'safe', valves: { 'HV-101': true, 'VV-202': false } }).join(' | '),
        'Firing control: SAFE | HV-101 Helium isolation: OPEN',
      );
      t.equal(
        'a change: only what changed',
        standChanges({ stand: 'safe', valves: { 'HV-101': true, 'VV-202': false } }, { stand: 'armed', valves: { 'HV-101': true, 'VV-202': true } }).join(' | '),
        'Firing control: ARMED | VV-202 Ox tank vent: OPEN',
      );
    },
  ),
]);
