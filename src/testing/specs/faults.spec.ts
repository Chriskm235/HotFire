import { suite, test, type TestTools } from '../harness';
import { CH, ENGINE } from '../../shared/channels';
import { TelemetryEngine, type Readout } from '../../hotfire/gpu/engine';
import { HotFireSimulator, type TestMode } from '../../gamemaster/sim/hotfire';
import { NOMINAL, nominalPerformance } from '../../shared/operating-point';
import { defaultSpec, type FaultKind, type FaultTiming, type ParamValue } from '../../gamemaster/sim/faults';

/**
 * Every test here runs the simulator with one Game Master fault, pushes the raw
 * ADC counts through the full GPU pipeline, and checks that the clue an operator
 * is told to look for really shows up in the GPU's numbers. Expected values come
 * from the model's own equations (written out in each test), not from a
 * previous run.
 */
const FS = 20_000;
const NOW: FaultTiming = { start: 'now', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: false };
const truth = nominalPerformance();

class Rig {
  readonly engine: TelemetryEngine;
  readonly sim: HotFireSimulator;
  constructor(private t: TestTools, seed: number, mode: TestMode) {
    this.engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 18, maxChunk: 2000, fftSize: 4096 });
    this.sim = new HotFireSimulator(FS, seed);
    this.sim.setMode(mode);
  }
  /** Simulate and ingest, in 50 ms chunks. */
  run(seconds: number): void {
    for (let k = 0; k < Math.round(seconds * 20); k++) {
      const enc = this.t.gpu.device.createCommandEncoder();
      this.engine.ingest(enc, Float32Array.from(this.sim.generate(1000)), 1000, 'counts');
      this.t.gpu.ctx.submit(enc);
    }
  }
  /** GPU statistics over the most recent `seconds` of data. */
  async last(seconds: number): Promise<Readout> {
    const enc = this.t.gpu.device.createCommandEncoder();
    this.engine.analyze(enc, Math.round(seconds * FS), 1000, 512);
    this.t.gpu.ctx.submit(enc);
    await this.engine.afterSubmit();
    return this.engine.latest!;
  }
  add(kind: FaultKind, params: Record<string, ParamValue> = {}, timing: Partial<FaultTiming> = {}): string {
    const d = defaultSpec(kind);
    return this.sim.addFault({ kind, params: { ...d.params, ...params }, timing: { ...NOW, ...timing } });
  }
}

/** The model's flow law: flow on one side ∝ √(tank − chamber), normalised to the 118 psi of a normal firing. */
const sqrtDrive = (pTank: number) => Math.sqrt((pTank - NOMINAL.pc_psia) / 118);

export const faultsSuite = suite('8 · Game Master faults: simulator → GPU pipeline', 'src/gamemaster/sim/faults.ts · src/gamemaster/sim/hotfire.ts', [
  test(
    'Fault timing: armed until the next ignition, ramps in over 1 s, ends after 2 s',
    'The Game Master can delay a fault, start it at ignition, grow it gradually and end it automatically. This checks those rules on the simulator alone.',
    async (t) => {
      const sim = new HotFireSimulator(FS, 11); // auto sequence: the valve first opens at 1.5 s
      sim.addFault({ kind: 'clog', params: defaultSpec('clog').params, timing: { ...NOW, start: 'next-ignition', rampS: 1, durationS: 2 } });
      sim.addFault({ kind: 'vibration', params: defaultSpec('vibration').params, timing: { ...NOW, delayS: 0.5 } });
      sim.generate(0.4 * FS);
      t.equal('t = 0.4 s: clog state', sim.faults[1].state, 'armed');
      t.equal('t = 0.4 s: vibration (0.5 s delay) state', sim.faults[0].state, 'armed');
      sim.generate(0.2 * FS);
      t.equal('t = 0.6 s: vibration state', sim.faults[0].state, 'active');
      sim.generate(1.0 * FS);
      const clog = sim.faults[1];
      t.equal('t = 1.6 s: clog state (valve opened at 1.5 s)', clog.state, 'active');
      t.near('t = 1.6 s: clog active for (s)', clog.activeFor!, 0.1, 1e-3);
      t.near('t = 1.6 s: clog strength = 0.1 s / 1 s ramp', clog.level, 0.1, 1e-3);
      sim.generate(2.0 * FS);
      t.equal('t = 3.6 s: clog state', sim.faults[1].state, 'ended');
      t.near('t = 3.6 s: clog lasted (s)', sim.faults[1].activeFor!, 2, 1e-3);
      t.equal('t = 3.6 s: vibration still active (until cleared)', sim.faults[0].state, 'active');
      sim.clearFault(sim.faults[0].uid);
      t.equal('after Clear: vibration state', sim.faults[0].state, 'ended');
    },
  ),

  test(
    'Sensor open circuit on TC-WALL: the channel pins at full scale (1,400 °C), flat, and every sample is over the 1,000 °C redline',
    'A burnt-out thermocouple reads full scale. The pipeline must show it as exactly what it is: the top of the calibration range, σ = 0.',
    async (t) => {
      const rig = new Rig(t, 21, 'prefire');
      rig.add('sensor-open', { channel: String(CH.T_WALL), rail: 'high' });
      rig.run(1.5);
      const w = (await rig.last(1)).window[CH.T_WALL];
      t.near('min (°C)', w.min, 1400, 0.01);
      t.near('max (°C)', w.max, 1400, 0.01);
      t.near('σ (°C)', w.std, 0, 1e-3);
      t.equal('exceedances = every sample', w.exceedances, FS);
    },
  ),

  test(
    'Frozen sensor on PC during a burn: σ is exactly 0, while the thrust channel keeps moving',
    'No real sensor is perfectly flat. σ = 0 on one channel, with live data on the others, is the tell-tale.',
    async (t) => {
      const rig = new Rig(t, 22, 'burn');
      rig.run(1.5);
      rig.add('sensor-stuck', { channel: String(CH.PC) });
      rig.run(1.5);
      const r = await rig.last(1);
      t.near('PC σ (psia)', r.window[CH.PC].std, 0, 1e-4);
      t.near('PC max − min (psia)', r.window[CH.PC].max - r.window[CH.PC].min, 0, 1e-4);
      t.relNear('PC frozen near its burn value (psia)', r.window[CH.PC].mean, 125, 0.03);
      t.isTrue('LC-F σ > 1 N (thrust still live)', r.window[CH.THRUST].std > 1, `σ = ${r.window[CH.THRUST].std.toFixed(2)} N`);
    },
  ),

  test(
    'Sensor drift of +5 psi/s on PT-OX: over seconds 1–2 the mean reads 250 + 5 × 1.5 = 257.5 psia',
    'The tank sits at 250 psia with the engine off. A linear drift averaged over [1 s, 2 s] adds rate × 1.5 s.',
    async (t) => {
      const rig = new Rig(t, 23, 'prefire');
      rig.add('sensor-drift', { channel: String(CH.PTANK_OX), rate: 5 });
      rig.run(2);
      const w = (await rig.last(1)).window[CH.PTANK_OX];
      t.near('PT-OX mean (psia)', w.mean, 257.5, 0.05);
      t.near('PT-OX max − min ≈ 5 psi/s × 1 s', w.max - w.min, 5, 1.5);
    },
  ),

  test(
    'Calibration error of +10 % on FM-OX: the ox flow reads 10 % high, and the GPU’s O/F follows it, while true Pc is unchanged',
    'A sensor fault fools every derived value that uses it. O/F = FM-OX / FM-FU, so it reads 1.10 × 94 / 57 = 1.814.',
    async (t) => {
      const rig = new Rig(t, 24, 'burn');
      rig.add('sensor-bias', { channel: String(CH.MDOT_OX), gain: 10, offset: 0 });
      rig.run(2);
      const w = (await rig.last(1)).window;
      t.relNear('FM-OX mean = 1.10 × 94 g/s', w[CH.MDOT_OX].mean, 1.1 * 94, 0.01);
      t.relNear('O/F mean = 1.10 × 94 / 57', w[CH.OF].mean, (1.1 * 94) / 57, 0.01);
      t.relNear('PC mean unchanged (psia)', w[CH.PC].mean, 125, 0.01);
    },
  ),

  test(
    'Ground loop on LC-F (2 % of its 1,200 N span): mean thrust unchanged, σ = 24 N × √(½ + ½·0.35² + 0.4²) = 20.4 N',
    'The pickup is a 60 Hz sine of amplitude a = 24 N, its 3rd harmonic at 0.35 a, and Gaussian noise of 0.4 a. Their variances add. The 1 s window holds exactly 60 cycles.',
    async (t) => {
      const rig = new Rig(t, 25, 'prefire');
      rig.add('sensor-noise', { channel: String(CH.THRUST), amplitude: 2, hz: '60' });
      rig.run(1.5);
      const w = (await rig.last(1)).window[CH.THRUST];
      const a = 0.02 * 1200;
      t.near('LC-F mean (N), engine off', w.mean, 0, 1);
      t.relNear('LC-F σ (N)', w.std, a * Math.sqrt(0.5 + 0.5 * 0.35 ** 2 + 0.4 ** 2), 0.02);
    },
  ),

  test(
    'Intermittent connector on TC-THR (10 glitches/s): the GPU envelope catches both rails, but the glitches are under 5 % of samples',
    'Each glitch lasts 1–20 ms at full scale or zero. The min/max reduction must keep single glitches that a mean would hide.',
    async (t) => {
      const rig = new Rig(t, 26, 'prefire');
      rig.add('sensor-intermittent', { channel: String(CH.T_THROAT), rate: 10 });
      rig.run(2.5);
      const w = (await rig.last(2)).window[CH.T_THROAT];
      t.near('max = full scale (°C)', w.max, 1400, 0.01);
      t.near('min = zero counts (°C)', w.min, -50, 0.01);
      t.isTrue('0 < samples over 1,250 °C redline < 5 %', w.exceedances > 0 && w.exceedances < 0.05 * w.n, `${w.exceedances} of ${w.n}`);
    },
  ),

  test(
    'Feed-line ox leak of 12 g/s with the valve shut: FM-OX reads 12 g/s, PT-OX sags 0.8 psi per g/s, P-CELL rises to 0.3 + 7 × 12/151 torr',
    'The leak is downstream of the flowmeter and upstream of the main valve, so it shows with the engine off: flow with no valve command is the giveaway.',
    async (t) => {
      const rig = new Rig(t, 27, 'coast');
      rig.add('leak', { side: 'ox', location: 'feed', rate: 12 });
      rig.run(4);
      const w = (await rig.last(1)).window;
      t.near('FV-CMD mean (valve shut)', w[CH.VALVE].mean, 0, 1e-6);
      t.near('FM-OX mean (g/s)', w[CH.MDOT_OX].mean, 12, 0.2);
      t.near('PT-OX mean = 250 − 0.8 × 12 (psia)', w[CH.PTANK_OX].mean, 250 - 0.8 * 12, 0.2);
      t.near('P-CELL mean (torr)', w[CH.P_CELL].mean, 0.3 + (7 * 12) / 151, 0.02);
    },
  ),

  test(
    'Fuel leak of 12 g/s at the injector manifold: flowmeters read normal, but Pc and the GPU’s Isp drop by 139/151',
    'The leak is downstream of the meter, so the chamber gets 139 of the 151 g/s the meters report. Pc ∝ chamber flow, and Isp = F / (metered ṁ · g0) drops with it.',
    async (t) => {
      const rig = new Rig(t, 28, 'burn');
      rig.add('leak', { side: 'fu', location: 'manifold', rate: 12 });
      rig.run(2);
      const w = (await rig.last(1)).window;
      const k = (151 - 12) / 151;
      t.relNear('FM-FU mean, normal (g/s)', w[CH.MDOT_FU].mean, 57, 0.01);
      t.relNear('PC mean = 125 × 139/151 (psia)', w[CH.PC].mean, 125 * k, 0.01);
      t.relNear('Isp mean = nominal × 139/151 (s)', w[CH.ISP].mean, truth.isp_s * k, 0.015);
    },
  ),

  test(
    'A 30 % fuel clog: at the filter the injector pressure falls; at the injector orifices it rises toward tank pressure',
    'Pressure drop across each restriction ∝ flow². Filter clog: PINJ-FU = Pc + 31·r². Injector clog: PINJ-FU = PT-FU − 87·r², where r = FM-FU / 57 and 31 and 87 psi are the injector and feed-line drops at nominal flow.',
    async (t) => {
      const results: Record<string, Readout['window']> = {};
      for (const location of ['filter', 'injector']) {
        const rig = new Rig(t, 29, 'burn');
        rig.add('clog', { side: 'fu', location, severity: 30 });
        rig.run(2);
        results[location] = (await rig.last(1)).window;
      }
      const f = results.filter;
      const j = results.injector;
      const r = (w: Readout['window']) => w[CH.MDOT_FU].mean / 57;
      t.relNear('filter: FM-FU ≈ 70 % of 57 g/s', f[CH.MDOT_FU].mean, 0.7 * 57, 0.02);
      t.near('filter: PINJ-FU = PC + 31·r² (psia)', f[CH.PINJ_FU].mean, f[CH.PC].mean + 31 * r(f) ** 2, 1);
      t.near('injector: PINJ-FU = PT-FU − 87·r² (psia)', j[CH.PINJ_FU].mean, j[CH.PTANK_FU].mean - 87 * r(j) ** 2, 1);
      t.isTrue('filter clog: PINJ-FU below its nominal 156 psia', f[CH.PINJ_FU].mean < 150, `${f[CH.PINJ_FU].mean.toFixed(1)} psia`);
      t.isTrue('injector clog: PINJ-FU above its nominal 156 psia', j[CH.PINJ_FU].mean > 180, `${j[CH.PINJ_FU].mean.toFixed(1)} psia`);
      t.isTrue('both: O/F over its 2.1 redline', f[CH.OF].exceedances > 0 && j[CH.OF].exceedances > 0, `${f[CH.OF].mean.toFixed(3)} / ${j[CH.OF].mean.toFixed(3)}`);
    },
  ),

  test(
    'Cavitation (ox, 80 %): ox flow drops 8–16 % and turns ragged (σ × 4 or more), and the accelerometer σ at least doubles',
    'Bubbles choke and modulate the flow and their collapse adds broadband crackle near 5.5 kHz. The checks compare the same burn before and after the fault.',
    async (t) => {
      const rig = new Rig(t, 30, 'burn');
      rig.run(2);
      const before = (await rig.last(1)).window;
      rig.add('cavitation', { side: 'ox', intensity: 80 });
      rig.run(1.5);
      const after = (await rig.last(1)).window;
      const drop = 1 - after[CH.MDOT_OX].mean / before[CH.MDOT_OX].mean;
      t.isTrue('FM-OX mean down 8–16 %', drop > 0.08 && drop < 0.16, `${(drop * 100).toFixed(1)} %`);
      t.isTrue('FM-OX σ ≥ 4 × before', after[CH.MDOT_OX].std >= 4 * before[CH.MDOT_OX].std, `${before[CH.MDOT_OX].std.toFixed(2)} → ${after[CH.MDOT_OX].std.toFixed(2)} g/s`);
      t.isTrue('ACC-X σ ≥ 2 × before', after[CH.ACC_X].std >= 2 * before[CH.ACC_X].std, `${before[CH.ACC_X].std.toFixed(2)} → ${after[CH.ACC_X].std.toFixed(2)} g`);
    },
  ),

  test(
    'Helium ingestion, bubbly (ox, 20 % gas): the flowmeter reads about normal while Pc, c* and Isp fall, O/F looks normal, and P-CELL does not rise',
    'Gas takes 20 % of the line’s volume, so only 80 % as much liquid oxidiser flows. The turbine meter measures volume, so it reads liquid ÷ 0.8 × (1 + 0.6 · 0.2²) ≈ nominal. Expected values use the √ΔP flow law with the tank pressures the GPU measured.',
    async (t) => {
      const rig = new Rig(t, 32, 'burn');
      rig.run(2);
      const before = (await rig.last(1)).window;
      rig.add('gas-ingestion', { side: 'ox', mode: 'bubbly', void: 20 });
      rig.run(2);
      const w = (await rig.last(1)).window;
      const a = 0.2;
      const oxLiquid = NOMINAL.ox_gps * (1 - a) * sqrtDrive(w[CH.PTANK_OX].mean);
      const fuLiquid = NOMINAL.fu_gps * sqrtDrive(w[CH.PTANK_FU].mean);
      const frac = (oxLiquid + fuLiquid) / (NOMINAL.ox_gps + NOMINAL.fu_gps);
      const pcExp = NOMINAL.pc_psia * frac;
      const fmOxExp = (oxLiquid / (1 - a)) * (1 + 0.6 * a * a);
      const cstarExp = (pcExp * ENGINE.psiToPa * ENGINE.throatArea_m2) / ((fmOxExp + fuLiquid) / 1000);
      t.note(`liquid ox = 94 × 0.8 × √((${w[CH.PTANK_OX].mean.toFixed(2)} − 125)/118) = ${oxLiquid.toFixed(2)} g/s; fuel = ${fuLiquid.toFixed(2)} g/s; Pc = 125 × ${(oxLiquid + fuLiquid).toFixed(2)} / 151.`);
      t.relNear('FM-OX reads liquid ÷ 0.8 × 1.024 (g/s), about nominal', w[CH.MDOT_OX].mean, fmOxExp, 0.015);
      t.relNear('FM-FU unchanged (g/s)', w[CH.MDOT_FU].mean, fuLiquid, 0.01);
      t.relNear('Pc = 125 × liquid flow / 151 (psia)', w[CH.PC].mean, pcExp, 0.01);
      t.relNear('c* from metered flow (m/s)', w[CH.CSTAR].mean, cstarExp, 0.02);
      t.isTrue('c* at least 8 % below nominal', w[CH.CSTAR].mean < 0.92 * truth.cstar_mps, `${w[CH.CSTAR].mean.toFixed(0)} vs ${truth.cstar_mps.toFixed(0)} m/s nominal`);
      t.isTrue('Isp at least 8 % below nominal', w[CH.ISP].mean < 0.92 * truth.isp_s, `${w[CH.ISP].mean.toFixed(1)} vs ${truth.isp_s.toFixed(1)} s nominal`);
      t.isTrue('O/F looks normal: within 4 % of 1.649 and no redline', Math.abs(w[CH.OF].mean / truth.of - 1) < 0.04 && w[CH.OF].exceedances === 0, `${w[CH.OF].mean.toFixed(3)}, ${w[CH.OF].exceedances} over redline`);
      t.isTrue('Pc σ ≥ 2 × before (low-frequency roughness)', w[CH.PC].std >= 2 * before[CH.PC].std, `${before[CH.PC].std.toFixed(2)} → ${w[CH.PC].std.toFixed(2)} psi`);
      t.near('P-CELL = 0.3 + 7 × liquid flow fraction (torr): lower, not higher', w[CH.P_CELL].mean, 0.3 + 7 * frac, 0.15);
      t.isTrue('P-CELL below the normal burn (a manifold leak would raise it)', w[CH.P_CELL].mean < before[CH.P_CELL].mean, `${before[CH.P_CELL].mean.toFixed(2)} → ${w[CH.P_CELL].mean.toFixed(2)} torr`);
    },
  ),

  test(
    'Helium ingestion, gas slugs (ox, 3 per s): brief Pc dropouts toward 125 · (0.15 · 94 + 57) / 151 = 58.8 psia, with flowmeter over-speed spikes',
    'A slug is 85 % gas for 20–60 ms. Oxidiser flow falls to 15 % while it passes, and the meter, which reads liquid ÷ 0.15 × (1 + 0.6 · 0.85²), spikes to about 1.43 × nominal.',
    async (t) => {
      const rig = new Rig(t, 33, 'burn');
      rig.run(2);
      const before = (await rig.last(1.5)).window;
      rig.add('gas-ingestion', { side: 'ox', mode: 'slug', rate: 3 });
      rig.run(2.5);
      const w = (await rig.last(2)).window;
      t.isTrue('before: Pc never below 115 psia', before[CH.PC].min > 115, `min ${before[CH.PC].min.toFixed(1)} psia`);
      t.isTrue('with slugs: Pc dips below 80 psia', w[CH.PC].min < 80, `min ${w[CH.PC].min.toFixed(1)} psia`);
      t.isTrue('with slugs: Pc mean still above 110 psia (the dropouts are brief)', w[CH.PC].mean > 110, `mean ${w[CH.PC].mean.toFixed(1)} psia`);
      t.isTrue('with slugs: FM-OX spikes above 120 g/s (1.43 × 94 = 134.7)', w[CH.MDOT_OX].max > 120, `max ${w[CH.MDOT_OX].max.toFixed(1)} g/s`);
    },
  ),

  test(
    'Ox regulator fails open (+60 psi): PT-OX crosses its 300 psia redline and ox flow follows 94 · √((PT-OX − 125) / 118)',
    'The flow law ties the two channels: with Pc at 125 psia, a normal firing has 118 psi across the ox side.',
    async (t) => {
      const rig = new Rig(t, 31, 'burn');
      rig.add('regulator', { side: 'ox', mode: 'creep', magnitude: 60 });
      rig.run(2);
      const w = (await rig.last(1)).window;
      t.isTrue('PT-OX over 300 psia redline', w[CH.PTANK_OX].exceedances > 0, `mean ${w[CH.PTANK_OX].mean.toFixed(1)} psia`);
      t.relNear('FM-OX = 94 · √((PT-OX − 125)/118) (g/s)', w[CH.MDOT_OX].mean, 94 * sqrtDrive(w[CH.PTANK_OX].mean), 0.01);
      t.relNear('FM-FU unchanged (g/s)', w[CH.MDOT_FU].mean, 57, 0.01);
    },
  ),

  test(
    'Main valve fails to close (stuck 30 % open): after cutoff FV-CMD is 0, yet flow and Pc continue at 30 %',
    'FV-CMD records the command, not the valve position. Flow = 30 % × nominal × the √ΔP law, and Pc = 125 × total flow / 151.',
    async (t) => {
      const rig = new Rig(t, 32, 'burn');
      rig.run(1);
      rig.add('valve', { mode: 'fail-close', position: 30 });
      rig.sim.setMode('coast');
      rig.run(2);
      const w = (await rig.last(1)).window;
      t.near('FV-CMD mean (commanded shut)', w[CH.VALVE].mean, 0, 1e-6);
      t.relNear('FM-OX = 0.30 · 94 · √((PT-OX − 125)/118)', w[CH.MDOT_OX].mean, 0.3 * 94 * sqrtDrive(w[CH.PTANK_OX].mean), 0.015);
      t.relNear('PC = 125 × (FM-OX + FM-FU) / 151', w[CH.PC].mean, (125 * (w[CH.MDOT_OX].mean + w[CH.MDOT_FU].mean)) / 151, 0.015);
    },
  ),

  test(
    'Chugging at 180 Hz, 15 % of Pc: Pc σ = 0.15 × 125 / √2 = 13.3 psia',
    'A sine of amplitude A has σ = A / √2. The 1 s window holds exactly 180 cycles; normal roughness adds about 1 psia in quadrature.',
    async (t) => {
      const rig = new Rig(t, 33, 'burn');
      rig.add('chug', { hz: 180, amplitude: 15 });
      rig.run(2);
      const w = (await rig.last(1)).window[CH.PC];
      t.relNear('PC σ (psia)', w.std, (0.15 * 125) / Math.SQRT2, 0.03);
      t.relNear('PC mean unchanged (psia)', w.mean, 125, 0.01);
    },
  ),

  test(
    'Acoustic instability at 6,200 Hz: the GPU FFT peak lands within one bin of 6,200 Hz, the accelerometer trips ±25 g, and the wall overheats',
    'One FFT bin is 20,000 / 4,096 = 4.88 Hz. The 20 % mode adds 32 g of vibration and 300 °C of wall heating.',
    async (t) => {
      const rig = new Rig(t, 34, 'burn');
      rig.run(1.5);
      rig.add('acoustic', { hz: 6200, amplitude: 20 });
      rig.run(3);
      const r = await rig.last(1);
      t.near('FFT peak (Hz)', r.peak.hz, 6200, FS / 4096);
      t.isTrue('ACC-X over its ±25 g redline', r.window[CH.ACC_X].exceedances > 0, `${r.window[CH.ACC_X].exceedances} samples`);
      t.isTrue('TC-WALL over its 1,000 °C redline', r.window[CH.T_WALL].exceedances > 0, `max ${r.window[CH.T_WALL].max.toFixed(0)} °C`);
    },
  ),

  test(
    'Ignition failure: flows are normal, but Pc is 7 % of nominal (8.75 psia), the wall stays cold and Isp collapses to 7 %',
    'Unburnt propellant only cold-flows through the throat, so Pc and thrust fall by the same factor while the metered flow does not.',
    async (t) => {
      const rig = new Rig(t, 35, 'burn');
      rig.add('no-light', {}, { start: 'now' });
      rig.run(2);
      const w = (await rig.last(1)).window;
      t.relNear('FM-OX normal (g/s)', w[CH.MDOT_OX].mean, 94, 0.01);
      t.relNear('PC = 0.07 × 125 (psia)', w[CH.PC].mean, 0.07 * 125, 0.02);
      t.near('TC-WALL (°C)', w[CH.T_WALL].mean, 20, 2);
      t.relNear('Isp = 0.07 × nominal (s)', w[CH.ISP].mean, 0.07 * truth.isp_s, 0.03);
    },
  ),

  test(
    'Throat erosion of 4 %/s: after 2–3 s of firing Pc = 125 / 1.10 psia, but thrust stays at nominal',
    'F = Cf·Pc·At. The throat area grows from 8 % to 12 % over the window (10 % on average); Pc falls in proportion, so the product, the thrust, does not change.',
    async (t) => {
      const rig = new Rig(t, 36, 'burn');
      rig.run(1);
      rig.add('throat-erosion', { rate: 4 });
      rig.run(3);
      const w = (await rig.last(1)).window;
      t.relNear('PC = 125 / 1.10 (psia)', w[CH.PC].mean, 125 / 1.1, 0.01);
      t.relNear('LC-F = nominal thrust (N)', w[CH.THRUST].mean, truth.thrust_N, 0.01);
      t.relNear('c* (design throat area) falls with Pc (m/s)', w[CH.CSTAR].mean, truth.cstar_mps / 1.1, 0.015);
    },
  ),

  test(
    'Mysterious 781.25 Hz, 6 g tone with the engine off: the GPU FFT peak is 781.25 Hz at 6.00 g',
    '781.25 Hz is exactly bin 160 (160 × 20,000 / 4,096), so the Hann-windowed amplitude has no scalloping loss and must equal the injected 6 g.',
    async (t) => {
      const rig = new Rig(t, 37, 'prefire');
      rig.add('vibration', { hz: 781.25, amplitude: 6, axis: 'x', source: 'always', wander: 0 });
      rig.run(1);
      const r = await rig.last(1);
      t.near('FFT peak (Hz)', r.peak.hz, 781.25, 1e-3);
      t.near('FFT peak amplitude (g)', r.peak.amplitude, 6, 0.06);
    },
  ),

  test(
    'Vacuum pump trip during a burn: P-CELL climbs over 20 torr and thrust = Cf·Pc·At − (P-CELL − normal)·Ae',
    'Normal cell pressure while firing is 0.3 + 7 × flow/151 torr. Back-pressure above that pushes on the 40 × At nozzle exit.',
    async (t) => {
      const rig = new Rig(t, 38, 'burn');
      rig.run(1);
      rig.add('vacuum-pump');
      rig.run(2);
      const w = (await rig.last(1)).window;
      const normal = 0.3 + (7 * (w[CH.MDOT_OX].mean + w[CH.MDOT_FU].mean)) / 151;
      const expected =
        NOMINAL.cf * w[CH.PC].mean * ENGINE.psiToPa * ENGINE.throatArea_m2 - (w[CH.P_CELL].mean - normal) * 133.322 * 40 * ENGINE.throatArea_m2;
      t.isTrue('P-CELL over its 20 torr redline', w[CH.P_CELL].exceedances > 0, `mean ${w[CH.P_CELL].mean.toFixed(1)} torr`);
      t.relNear('LC-F (N)', w[CH.THRUST].mean, expected, 0.01);
      t.isTrue('thrust loss > 20 N', truth.thrust_N - w[CH.THRUST].mean > 20, `${(truth.thrust_N - w[CH.THRUST].mean).toFixed(1)} N`);
    },
  ),
]);
