import { suite, test, type TestTools } from '../harness';
import { ADC_MAX, CH, CHANNELS, evalCal } from '../../shared/channels';
import { NOMINAL, nominalPerformance } from '../../shared/operating-point';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import { HotFireSimulator } from '../../gamemaster/sim/hotfire';
import { DEFAULT_SEQUENCE, POST_PURGE_S, type FireSequence } from '../../gamemaster/sim/console';
import { defaultSpec, type FaultKind, type FaultTiming, type ParamValue } from '../../gamemaster/sim/faults';

/**
 * The Game Master's operator console drives the simulated stand the way an operator
 * drives a real one: set up the plumbing, turn the key, ARM, FIRE. These tests run the
 * simulator with the console in control and check the controller's rules sample by
 * sample: when the main valve opens and for how long, what the purge does, which
 * commands it refuses, and when a redline shuts the engine down. Expected numbers come
 * from the rules themselves (written out in each test), not from a previous run.
 */
const FS = 20_000;
const CHUNK = 1000;
const NOW: FaultTiming = { start: 'now', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: false };
const truth = nominalPerformance();

/** A simulator under the console, recording every sample of the valve channel and the DAQ readings. */
class Bench {
  readonly sim: HotFireSimulator;
  /** Main-valve command per sample (FV-CMD at full scale = open). */
  readonly valve: number[] = [];
  /** Calibrated readings per sample of the channels asked for. */
  readonly eu = new Map<number, number[]>();
  constructor(seed: number, watch: number[] = [], private engine?: TelemetryEngine, private t?: TestTools) {
    this.sim = new HotFireSimulator(FS, seed);
    for (const ch of watch) this.eu.set(ch, []);
  }
  /** Samples generated so far; the next sample has this index. */
  get n(): number {
    return this.valve.length;
  }
  run(seconds: number): void {
    for (let left = Math.round(seconds * FS); left > 0; left -= CHUNK) {
      const n = Math.min(CHUNK, left);
      const counts = this.sim.generate(n);
      for (let i = 0; i < n; i++) this.valve.push(counts[CH.VALVE * n + i] === ADC_MAX ? 1 : 0);
      for (const [ch, out] of this.eu) for (let i = 0; i < n; i++) out.push(evalCal(CHANNELS[ch].cal, counts[ch * n + i]));
      if (this.engine && this.t) {
        const enc = this.t.gpu.device.createCommandEncoder();
        this.engine.ingest(enc, Float32Array.from(counts), n, 'counts');
        this.t.gpu.ctx.submit(enc);
      }
    }
  }
  /** Take control, turn the key, confirm the cell is clear, load a sequence. */
  ready(seq: Partial<FireSequence> = {}): void {
    this.sim.setMode('console');
    this.sim.console({ cmd: 'key', on: true });
    this.sim.console({ cmd: 'area-clear', on: true });
    this.sim.console({ cmd: 'sequence', seq: { ...DEFAULT_SEQUENCE, ...seq } });
  }
  fault(kind: FaultKind, params: Record<string, ParamValue> = {}, timing: Partial<FaultTiming> = {}): void {
    const d = defaultSpec(kind);
    this.sim.addFault({ kind, params: { ...d.params, ...params }, timing: { ...NOW, ...timing } });
  }
  /** Index of the first open sample at or after `from`, or −1. */
  firstOpen(from = 0): number {
    return this.valve.indexOf(1, from);
  }
  openCount(from = 0): number {
    let c = 0;
    for (let i = from; i < this.valve.length; i++) c += this.valve[i];
    return c;
  }
  /** Sample indices where the valve goes from shut to open. */
  rises(from = 0): number[] {
    const r: number[] = [];
    for (let i = Math.max(1, from); i < this.valve.length; i++) if (this.valve[i] === 1 && this.valve[i - 1] === 0) r.push(i);
    return r;
  }
  mean(ch: number, from: number, to: number): number {
    const a = this.eu.get(ch)!;
    let s = 0;
    for (let i = from; i < to; i++) s += a[i];
    return s / (to - from);
  }
  get state(): string {
    return this.sim.stand.state;
  }
  get lastEvent(): string {
    const e = this.sim.stand.events;
    return e[e.length - 1]?.text ?? '';
  }
}

export const consoleSuite = suite('12 · Game Master operator console', 'src/gamemaster/sim/console.ts · src/gamemaster/sim/hotfire.ts', [
  test(
    'ARM is refused until every permissive is met, and the plumbing locks while armed',
    'An operator must not be able to arm a stand that is not ready. The console lists what is missing, refuses, and once armed it will not move a valve.',
    async (t) => {
      const b = new Bench(31);
      b.run(0.5);
      b.sim.setMode('console');
      b.run(0.2);
      t.equal('state after taking control', b.state, 'safe');
      b.sim.console({ cmd: 'arm' });
      t.equal('state after ARM with key off and cell not cleared', b.state, 'safe');
      t.isTrue('refusal names both missing permissives', /Arm key switch ON; Test cell clear of personnel/.test(b.lastEvent), b.lastEvent);

      b.sim.console({ cmd: 'key', on: true });
      b.sim.console({ cmd: 'area-clear', on: true });
      b.sim.stand.daqLinked = false;
      b.sim.console({ cmd: 'arm' });
      t.equal('state after ARM with no HotFire viewer recording', b.state, 'safe');
      t.isTrue('refusal names the DAQ', /DAQ recording/.test(b.lastEvent), b.lastEvent);

      b.sim.stand.daqLinked = true;
      b.sim.console({ cmd: 'arm' });
      t.equal('state after ARM with every permissive met', b.state, 'armed');

      b.sim.console({ cmd: 'valve', valve: 'vent-ox', open: true });
      t.equal('ox vent after an OPEN command while armed', String(b.sim.stand.valves['vent-ox']), 'false');
      t.isTrue('refusal says valves are locked out', /locked out/.test(b.lastEvent), b.lastEvent);
      b.sim.console({ cmd: 'disarm' });
      t.equal('state after DISARM', b.state, 'safe');
      b.run(0.2);
      t.equal('main valve open samples in all of this', b.openCount(), 0);
    },
  ),

  test(
    'Steady burn: the valve opens on the exact sample at T−0, stays open for the loaded 2 s, and HotFire sees a nominal burn',
    'FIRE starts a 3 s countdown counted in samples: 3 × 20,000 = 60,000 samples after FIRE the valve opens, and a 2 s burn is 40,000 open samples. The data goes through the GPU pipeline as HotFire would receive it.',
    async (t) => {
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: FS, capacity: 1 << 18, maxChunk: CHUNK, fftSize: 4096 });
      const b = new Bench(32, [], engine, t);
      b.run(1);
      b.ready({ profile: 'steady', burnS: 2, countdownS: 3 });
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      const fire = b.n;
      t.equal('state after FIRE', b.state, 'countdown');
      b.run(3 + 1.5); // 1.5 s into the burn
      t.equal('first open sample − FIRE sample', b.firstOpen() - fire, 3 * FS);
      t.equal('state 1.5 s into the burn', b.state, 'firing');

      const enc = t.gpu.device.createCommandEncoder();
      engine.analyze(enc, FS, 1000, 512); // the last second: 0.5–1.5 s into the burn
      t.gpu.ctx.submit(enc);
      await engine.afterSubmit();
      const w = engine.latest!.window;
      t.relNear('GPU: PC mean over 0.5–1.5 s of the burn (psia)', w[CH.PC].mean, NOMINAL.pc_psia, 0.01);
      t.relNear('GPU: thrust mean (N)', w[CH.THRUST].mean, truth.thrust_N, 0.02);
      t.relNear('GPU: O/F mean', w[CH.OF].mean, truth.of, 0.01);

      b.run(1);
      t.equal('open samples in the whole run = 2 s × 20,000', b.openCount(), 2 * FS);
      t.equal('valve openings', b.rises().length, 1);
      t.equal('state after the burn', b.state, 'postfire');
    },
  ),

  test(
    'After the burn the controller purges the injector for 3 s, then returns the stand to SAFE',
    'With the main valve shut and the GN₂ purge open, the injector manifolds read the purge pressure, 35 psia. After POST_PURGE_S the purge closes and they fall back to 0.',
    async (t) => {
      const b = new Bench(33, [CH.PINJ_OX, CH.PINJ_FU]);
      b.run(1);
      b.ready({ profile: 'steady', burnS: 1, countdownS: 3 });
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(3 + 1 + 0.5);
      const shut = b.firstOpen() + FS; // first shut sample after a 1 s burn
      t.equal('state 0.5 s after shutdown', b.state, 'postfire');
      t.equal('purge commanded by the controller', String(b.sim.stand.purgeOpen), 'true');
      b.run(POST_PURGE_S);
      t.near('PINJ-OX mean, 1–2.5 s after shutdown (psia)', b.mean(CH.PINJ_OX, shut + FS, shut + 2.5 * FS), 35, 0.5);
      t.near('PINJ-FU mean, 1–2.5 s after shutdown (psia)', b.mean(CH.PINJ_FU, shut + FS, shut + 2.5 * FS), 35, 0.5);
      t.equal('state 3.5 s after shutdown', b.state, 'safe');
      b.run(0.5);
      t.near('PINJ-OX mean once SAFE, purge closed (psia)', b.mean(CH.PINJ_OX, b.n - 0.2 * FS, b.n), 0, 0.5);
    },
  ),

  test(
    'Pulse sequence: 5 pulses of 50 ms every 150 ms',
    'A pulse train is counted in samples: each pulse 0.050 × 20,000 = 1,000 samples open, each start 0.150 × 20,000 = 3,000 samples after the last.',
    async (t) => {
      const b = new Bench(34);
      b.run(1);
      b.ready({ profile: 'pulse', pulseOnMs: 50, pulseOffMs: 100, pulses: 5, countdownS: 3 });
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(3 + 1.5);
      const r = b.rises();
      t.equal('valve openings', r.length, 5);
      t.equal('open samples in total = 5 × 1,000', b.openCount(), 5000);
      t.equal('samples between the first and last opening = 4 × 3,000', r[4] - r[0], 12000);
      t.equal('state after the train', b.state, 'postfire');
    },
  ),

  test(
    'Hard start: the Pc redline (160 psia, 0.5 ms) aborts the firing and shuts the valve within milliseconds',
    'A hard-start fault puts a 140 psi spike on Pc 6 ms after the valve opens. The spike is over within a few milliseconds, so the Pc redline needs only 0.5 ms (10 samples) over 160 psia to abort and close the valve on the next sample.',
    async (t) => {
      const b = new Bench(35, [CH.PC]);
      b.run(1);
      b.ready({ profile: 'steady', burnS: 3, countdownS: 3 });
      b.fault('hard-start', { spike: 140, delay: 6 }, { start: 'next-ignition' });
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(3 + 1);
      const open = b.firstOpen();
      const pc = b.eu.get(CH.PC)!;
      let over = open;
      while (pc[over] <= 160) over++;
      const shut = b.valve.indexOf(0, open);
      t.equal('state', b.state, 'abort');
      t.isTrue('abort reason is the PC HI redline', /REDLINE PC >/.test(b.sim.stand.abortReason ?? ''), b.sim.stand.abortReason ?? 'none');
      t.near('first sample over 160 psia, ms after the valve opened', ((over - open) / FS) * 1000, 6, 1);
      t.equal('samples from the first over-limit sample to the valve shutting = 0.5 ms persistence', shut - over, 0.0005 * FS);
      t.equal('open samples in total (the 3 s burn was cut short)', b.openCount(), shut - open);
      t.equal('redline marked as the one that tripped', String(b.sim.stand.snapshot(b.sim.t).redlines.find((r) => r.id === 'pc-hi')!.tripped), 'true');
    },
  ),

  test(
    'No ignition: the low-Pc redline aborts 0.3 s + 50 ms after the valve opens',
    'With no light Pc stays near 7 % of nominal. Low Pc is watched only once the valve has been open 0.3 s (start-up is not a failure), and must persist 50 ms: 6,000 + 1,000 = 7,000 open samples.',
    async (t) => {
      const b = new Bench(36);
      b.run(1);
      b.ready({ profile: 'steady', burnS: 3, countdownS: 3 });
      b.fault('no-light');
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(3 + 1);
      t.equal('state', b.state, 'abort');
      t.isTrue('abort reason is the low-PC redline', /REDLINE PC </.test(b.sim.stand.abortReason ?? ''), b.sim.stand.abortReason ?? 'none');
      t.near('open samples before the abort', b.openCount(), 0.35 * FS, 2);
    },
  ),

  test(
    'A burnt-out throat thermocouple aborts a healthy firing after 100 ms, until its redline is inhibited',
    'The controller only knows what the DAQ reports. TC-THR failed open reads full scale, 1,400 °C, over its 1,250 °C redline: the firing aborts after the 100 ms persistence (2,000 samples). With that redline inhibited the same firing runs to the end.',
    async (t) => {
      const b = new Bench(37);
      b.run(1);
      b.ready({ profile: 'steady', burnS: 1, countdownS: 3 });
      b.fault('sensor-open', { channel: String(CH.T_THROAT), rail: 'high' });
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(3 + 1.5);
      t.equal('state', b.state, 'abort');
      t.isTrue('abort reason is the TC-THR redline', /REDLINE TC-THR/.test(b.sim.stand.abortReason ?? ''), b.sim.stand.abortReason ?? 'none');
      t.near('open samples before the abort', b.openCount(), 0.1 * FS, 1);

      b.sim.console({ cmd: 'reset' });
      b.sim.console({ cmd: 'redline', id: 'tc-thr-hi', enabled: false });
      b.run(6); // the short firing raised the cell pressure; wait for the pumps to bring it under the 1 torr permissive
      const from = b.n;
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(3 + 1.5);
      t.equal('state with the redline inhibited', b.state, 'postfire');
      t.equal('open samples in the second firing = the full 1 s', b.openCount(from), FS);
    },
  ),

  test(
    'Venting a tank drops it to atmosphere and blocks ARM; closing the vent lets the regulator refill it at 60 psi/s',
    'The ox vent blows the tank down toward 14.7 psia with a 1.5 s time constant: after 6 s, 14.7 + (250 − 14.7)·e^−4 = 19.0 psia. The regulator then fills it at its 60 psi/s limit.',
    async (t) => {
      const b = new Bench(38, [CH.PTANK_OX]);
      b.run(1);
      b.ready();
      b.sim.console({ cmd: 'valve', valve: 'vent-ox', open: true });
      b.run(6);
      t.near('PT-OX after 6 s venting (psia)', b.mean(CH.PTANK_OX, b.n - 200, b.n), 14.7 + (250 - 14.7) * Math.exp(-4), 0.5);
      b.sim.console({ cmd: 'arm' });
      t.equal('state after ARM with the tank vented', b.state, 'safe');
      t.isTrue('refusal names the ox tank and the vent', /Ox tank at setpoint.*Tank vents closed/.test(b.lastEvent), b.lastEvent);

      b.sim.console({ cmd: 'valve', valve: 'vent-ox', open: false });
      const start = b.n;
      b.run(3);
      const at = (s: number) => b.mean(CH.PTANK_OX, start + s * FS - 100, start + s * FS + 100);
      t.near('PT-OX rise from 1 s to 2 s after closing the vent (psi)', at(2) - at(1), 60, 0.5);
      b.run(2);
      t.near('PT-OX once refilled (psia)', b.mean(CH.PTANK_OX, b.n - 2000, b.n), 250, 0.2);
      b.sim.console({ cmd: 'arm' });
      t.equal('state after ARM with the tank back at setpoint', b.state, 'armed');
    },
  ),

  test(
    'HOLD stops the countdown clock; losing a permissive recycles the countdown; ABORT and RESET',
    'A 2 s hold during a 3 s countdown moves T−0 2 s later. If the DAQ stops recording during a countdown the stand is safed at once. ABORT before T−0 means the valve never opens, and the stand stays in ABORT until RESET.',
    async (t) => {
      const b = new Bench(39);
      b.run(1);
      b.ready({ profile: 'steady', burnS: 0.5, countdownS: 3 });
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      const fire = b.n;
      b.run(1);
      b.sim.console({ cmd: 'hold' });
      b.run(2);
      t.equal('clock while held', b.sim.stand.clock(b.sim.t), 'T−2.0 s');
      b.sim.console({ cmd: 'resume' });
      b.run(3);
      t.equal('first open sample − FIRE sample = (3 s + 2 s hold) × 20,000', b.firstOpen(fire) - fire, 5 * FS);
      b.run(3);
      t.equal('state after the burn and purge', b.state, 'safe');
      b.run(8); // the pumps bring the cell back under the 1 torr permissive

      const from = b.n;
      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(1);
      b.sim.stand.daqLinked = false;
      b.run(0.01);
      t.equal('state once the DAQ stops recording mid-countdown', b.state, 'safe');
      t.isTrue('event explains the recycle', /Permissive lost: DAQ recording.*Countdown recycled/.test(b.sim.stand.events.at(-1)!.text), b.sim.stand.events.at(-1)!.text);
      b.sim.stand.daqLinked = true;

      b.sim.console({ cmd: 'arm' });
      b.sim.console({ cmd: 'fire' });
      b.run(1);
      b.sim.console({ cmd: 'abort' });
      b.run(4);
      t.equal('open samples since the first of these countdowns', b.openCount(from), 0);
      t.equal('state 4 s after ABORT', b.state, 'abort');
      b.sim.console({ cmd: 'arm' });
      t.equal('ARM refused while in ABORT', b.state, 'abort');
      b.sim.console({ cmd: 'reset' });
      t.equal('state after RESET', b.state, 'safe');
    },
  ),
]);
