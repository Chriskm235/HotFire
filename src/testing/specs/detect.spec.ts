import { suite, test, type TestTools } from '../harness';
import { refStats } from '../reference';
import { BIPROP, CH, CHANNELS, NUM_RAW } from '../../shared/channels';
import { TelemetryEngine, MONITOR_SECONDS } from '../../hotfire/gpu/engine';
import type { Anomaly } from '../../hotfire/detect/detector';
import { SpecDetector } from '../../hotfire/detect/spec-detector';
import { RunLog, detectorEntry, standChanges } from '../../hotfire/run-log';
import { timingOf } from '../../shared/spec/simulation';
import { standValves } from '../../shared/stand';
import { BIPROP_RATE, bipropSim } from '../biprop-sim';

/**
 * The failure detector end to end: the biprop's simulation (its spec's Lua model, with one Game
 * Master failure), the readings through the GPU pipeline, the GPU's 100 ms monitor window, then
 * HotFire's detector running the same spec's rules. The detector never sees which failure is
 * running; these tests are the only place that knows.
 */
const FS = BIPROP_RATE;
type FaultKind = string;
type TestMode = string;
type ParamValue = number | string;
const CHUNK = 2000; // 100 ms: one monitor window per chunk

/**
 * Run the stand for `seconds` with an optional fault (added at 0.5 s, with its default timing), feeding the detector
 * every `chunk` samples: 100 ms by default, or 320 (16 ms) to update as often as the viewer does at 60 frames/s.
 */
async function runDetector(t: TestTools, mode: TestMode, seconds: number, fault?: { kind: FaultKind; params?: Record<string, ParamValue>; atS?: number; rampS?: number }, chunk = CHUNK) {
  const CHUNK = chunk;
  const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 18, maxChunk: CHUNK, fftSize: 4096 });
  const sim = await bipropSim(3);
  sim.setMode(mode);
  const det = (await SpecDetector.create(BIPROP)).detector!;
  const log = new RunLog();
  const steps = Math.round((seconds * FS) / CHUNK);
  const faultStep = Math.round(((fault?.atS ?? 0.5) * FS) / CHUNK);
  for (let k = 0; k < steps; k++) {
    if (fault && k === faultStep) {
      const d = timingOf(BIPROP.spec.failures!.modes.find((m) => m.id === fault.kind)!);
      sim.addFault(fault.kind, fault.params, { ...d, start: d.start === 'next-ignition' ? 'next-ignition' : 'now', rampS: fault.rampS ?? d.rampS });
    }
    const enc = t.gpu.device.createCommandEncoder();
    engine.ingest(enc, sim.generate(CHUNK), CHUNK, 'eu');
    engine.analyze(enc, CHUNK, 1000, 64);
    t.gpu.ctx.submit(enc);
    await engine.afterSubmit();
    const m = engine.latest!.monitor!;
    for (const e of det.update({ end: m.end, sampleRate: FS, stats: m.stats, peak: m.peak, triggers: m.triggers })) {
      const d = detectorEntry(e);
      log.add(e.at, d.kind, d.text, d.detail, d.anomaly);
    }
  }
  sim.close();
  return { det, log };
}

const MODES = new Map(BIPROP.spec.failures!.modes.map((m) => [m.id, m.name]));
const name = (mode: FaultKind, on?: number) => MODES.get(mode)! + (on === undefined ? '' : ` on ${CHANNELS[on].tag}`);
const verdicts = (a: Anomaly) => a.candidates.map((c) => `${c.verdict === 'likely' ? '+' : c.verdict === 'ruled-out' ? '−' : '?'}${c.mode}${c.on === undefined ? '' : '@' + CHANNELS[c.on].tag}`).join(' ');

/** One row of the diagnosis table: the fault, the anomaly it should raise, and the cause that should come out likely. */
interface Case {
  kind: FaultKind;
  /** Names the case when one fault kind appears more than once. */
  label?: string;
  params?: Record<string, ParamValue>;
  rule: string;
  likely: FaultKind;
  on?: number;
}

async function diagnose(t: TestTools, cases: Case[], seconds = 12) {
  for (const c of cases) {
    const { det } = await runDetector(t, 'auto', seconds, { kind: c.kind, params: c.params });
    const k = c.label ?? c.kind;
    // a rule can fire more than once in a run (e.g. once per firing): take the instance that reached the best verdict
    const all = det.anomalies.filter((x) => x.rule === c.rule);
    const a = all.find((x) => x.candidates.some((k) => k.mode === c.likely && k.on === c.on && k.verdict === 'likely')) ?? all[0];
    t.isTrue(`${k}: anomaly "${c.rule}" raised`, !!a, a ? `“${a.title}” at T+ ${(a.start / FS).toFixed(2)} s` : `not raised; got ${det.anomalies.map((x) => x.rule).join(', ') || 'none'}`);
    if (!a) continue;
    const cand = a.candidates.find((x) => x.mode === c.likely && x.on === c.on);
    t.equal(`${k}: verdict on “${name(c.likely, c.on)}”`, cand?.verdict ?? 'not listed', 'likely');
    t.note(`${k} → ${c.rule}: ${verdicts(a)}${cand?.why ? ` · evidence: ${cand.why}` : ''}`);
  }
}

export const detectSuite = suite('14 · Failure detection: anomalies and their likely causes', 'src/shared/spec/examples/biprop-100lbf/ (failures) · src/hotfire/detect/spec-detector.ts · src/hotfire/run-log.ts', [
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
          t.isTrue('auto: a steady firing is logged', ms.some((x) => x.includes('Steady firing: PC 125.0 psia')), `${ms.length} milestones`);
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
        { kind: 'sensor-open', rule: 'pinned:TC_WALL', likely: 'sensor-open' },
        { kind: 'sensor-stuck', rule: 'pc-low', likely: 'sensor-stuck' },
        { kind: 'sensor-drift', rule: 'tank-high:PT_OX', likely: 'sensor-drift', on: CH.PTANK_OX },
        { kind: 'sensor-bias', rule: 'flow-high:FM_OX', likely: 'sensor-bias', on: CH.MDOT_OX },
        { kind: 'sensor-noise', rule: 'noisy:LC_F', likely: 'sensor-noise' },
        { kind: 'sensor-intermittent', rule: 'glitch:TC_THR', likely: 'sensor-intermittent' },
      ]),
  ),

  test(
    'Feed-system faults: leaks, clogs, cavitation, helium bubbles and slugs, regulator, and a valve that fails to close or closes slowly',
    'Each changes the flows and pressures in its own pattern; the detector tells them apart by which side moved and what the tank, Pc and cell pressure did. A slug of gas over-speeds its flowmeter at the moment Pc drops; a slow valve leaves Pc and the flow decaying for tens of milliseconds after cutoff.',
    (t) =>
      diagnose(t, [
        { kind: 'leak', rule: 'flow-shut:FM_OX', likely: 'leak' },
        { kind: 'clog', rule: 'flow-low:FM_FU', likely: 'clog' },
        { kind: 'cavitation', rule: 'flow-low:FM_OX', likely: 'cavitation' },
        { kind: 'gas-ingestion', label: 'helium bubbles', rule: 'pc-low', likely: 'gas-ingestion' },
        { kind: 'gas-ingestion', label: 'helium slugs in the ox line', params: { mode: 'slug' }, rule: 'pc-dropout', likely: 'gas-ingestion' },
        { kind: 'gas-ingestion', label: 'helium slugs in the fuel line', params: { mode: 'slug', side: 'fu' }, rule: 'pc-dropout', likely: 'gas-ingestion' },
        { kind: 'regulator', rule: 'flow-high:FM_OX', likely: 'regulator' },
        { kind: 'valve', label: 'valve fails to close', rule: 'burning-shut', likely: 'valve' },
        { kind: 'valve', label: 'valve closes slowly (120 ms stroke)', params: { mode: 'slow' }, rule: 'slow-cutoff', likely: 'valve' },
      ]),
  ),

  test(
    'In a pulse train, slow and stuck valves are told from a clog by each pulse’s impulse and O/F',
    'In a 50 ms pulse a valve with a 120 ms stroke never opens fully, so the pulses peak low, as they would with a clog. But a lag only spreads each pulse out: Pc averaged over the train still equals valve duty × full Pc, which a restriction cannot do. A valve stuck part-open does lower the average, but it throttles both propellants together, so the pulses keep their normal O/F; a clog restricts one side and moves O/F.',
    async (t) => {
      const verdict = (a: Anomaly | undefined, mode: FaultKind) => a?.candidates.find((c) => c.mode === mode && c.on === undefined)?.verdict ?? 'not listed';
      const slow = (await runDetector(t, 'pulse', 6, { kind: 'valve', params: { mode: 'slow' } })).det.anomalies.find((x) => x.rule === 'pulse-short');
      t.isTrue('slow valve: anomaly "pulse-short" raised', !!slow, slow ? `“${slow.title}”: ${slow.detail}` : 'not raised');
      t.equal('slow valve: main valve malfunction', verdict(slow, 'valve'), 'likely');
      t.equal('slow valve: clog', verdict(slow, 'clog'), 'ruled-out');
      t.note(`slow valve: ${slow ? verdicts(slow) : ''} · ${slow?.candidates.find((c) => c.mode === 'valve')?.why ?? ''}`);
      const stuck = (await runDetector(t, 'pulse', 6, { kind: 'valve', params: { mode: 'stuck' } })).det.anomalies.find((x) => x.rule === 'pulse-short');
      t.isTrue('valve stuck 30 % open: anomaly "pulse-short" raised', !!stuck, stuck ? stuck.detail : 'not raised');
      t.equal('valve stuck 30 % open: main valve malfunction', verdict(stuck, 'valve'), 'likely');
      t.equal('valve stuck 30 % open: clog', verdict(stuck, 'clog'), 'ruled-out');
      t.note(`valve stuck 30 % open: ${stuck ? verdicts(stuck) : ''} · ${stuck?.candidates.find((c) => c.mode === 'valve')?.why ?? ''}`);
      const clog = (await runDetector(t, 'pulse', 6, { kind: 'clog', params: { severity: 60 }, rampS: 0 })).det.anomalies.find((x) => x.rule === 'pulse-short');
      t.isTrue('fuel filter 60 % clogged: anomaly "pulse-short" raised', !!clog, clog ? clog.detail : 'not raised');
      t.equal('fuel filter 60 % clogged: clog', verdict(clog, 'clog'), 'likely');
      t.equal('fuel filter 60 % clogged: main valve malfunction', verdict(clog, 'valve'), 'ruled-out');
      t.note(`fuel filter 60 % clogged: ${clog ? verdicts(clog) : ''} · ${clog?.candidates.find((c) => c.mode === 'clog')?.why ?? ''}`);
    },
  ),

  test(
    'At the viewer’s frame rate (an update every 16 ms) the stand stays quiet, and slow or stuck valves and gas slugs are still caught',
    'In the browser the monitor window slides forward about 16 ms per frame instead of 100 ms, so each transient is seen in many overlapping windows. The valve rules time the cutoff from the share of the window the valve was still open, so they must work at both rates.',
    async (t) => {
      const fast = (mode: TestMode, seconds: number, fault?: { kind: FaultKind; params?: Record<string, ParamValue> }) => runDetector(t, mode, seconds, fault, 320);
      for (const [mode, s] of [['auto', 22], ['pulse', 6]] as Array<[TestMode, number]>) {
        const { det } = await fast(mode, s);
        t.equal(`healthy ${mode}, ${s} s: anomalies`, det.anomalies.map((a) => a.title).join('; ') || 'none', 'none');
      }
      for (const [label, fault, rule] of [
        ['valve closes slowly', { kind: 'valve', params: { mode: 'slow' } }, 'slow-cutoff'],
        ['helium slugs in the ox line', { kind: 'gas-ingestion', params: { mode: 'slug' } }, 'pc-dropout'],
      ] as Array<[string, { kind: FaultKind; params: Record<string, ParamValue> }, string]>) {
        const { det } = await fast('auto', 12, fault);
        const a = det.anomalies.find((x) => x.rule === rule);
        t.isTrue(`${label}: anomaly "${rule}" raised`, !!a, a ? `“${a.title}” at T+ ${(a.start / FS).toFixed(2)} s` : `not raised; got ${det.anomalies.map((x) => x.rule).join(', ') || 'none'}`);
        const likely = fault.kind === 'valve' ? 'valve' : 'gas-ingestion';
        t.equal(`${label}: verdict on “${name(likely)}”`, a?.candidates.find((c) => c.mode === likely && c.on === undefined)?.verdict ?? 'not listed', 'likely');
      }
      const stuck = (await runDetector(t, 'pulse', 6, { kind: 'valve', params: { mode: 'stuck' } }, 320)).det.anomalies.find((x) => x.rule === 'pulse-short');
      t.isTrue('valve stuck 30 % open in a pulse train: anomaly "pulse-short" raised', !!stuck, stuck ? stuck.detail : 'not raised');
      t.equal('valve stuck 30 % open in a pulse train: verdict on “Main valve malfunction”', stuck?.candidates.find((c) => c.mode === 'valve')?.verdict ?? 'not listed', 'likely');
    },
  ),

  test(
    'Combustion faults: hard start, chug, acoustic instability, no light, throat erosion, film-cooling loss',
    'Rough or missing combustion must be told apart from sensor noise: the detector uses the vibration spectrum and the agreement between Pc, thrust and the injector pressures.',
    (t) =>
      diagnose(t, [
        { kind: 'hard-start', rule: 'hard-start', likely: 'hard-start' },
        { kind: 'chug', rule: 'noisy:PC', likely: 'chug' },
        { kind: 'acoustic', rule: 'noisy:PC', likely: 'acoustic' },
        { kind: 'no-light', rule: 'pc-low', likely: 'no-light' },
        { kind: 'throat-erosion', rule: 'thrust-high', likely: 'throat-erosion' },
        { kind: 'cooling-loss', rule: 'temp-high:TC_WALL', likely: 'cooling-loss' },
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
      const a = det.anomalies.find((x) => x.rule === 'flow-low:FM_FU');
      t.isTrue('anomaly "Fuel flow low" raised during the first burn', !!a && a.start / FS < 4.7, a ? `T+ ${(a.start / FS).toFixed(2)} s` : 'not raised');
      if (!a) return;
      const verdictAt = (mode: FaultKind) => a.candidates.find((c) => c.mode === mode)!;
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
        standChanges(null, { stand: 'safe', valves: { 'HV-101': true, 'VV-202': false } }, standValves(BIPROP.spec)).join(' | '),
        'Firing control: SAFE | HV-101 Helium isolation: OPEN',
      );
      t.equal(
        'a change: only what changed',
        standChanges({ stand: 'safe', valves: { 'HV-101': true, 'VV-202': false } }, { stand: 'armed', valves: { 'HV-101': true, 'VV-202': true } }, standValves(BIPROP.spec)).join(' | '),
        'Firing control: ARMED | VV-202 Ox tank vent: OPEN',
      );
    },
  ),
]);
