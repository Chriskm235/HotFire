/**
 * Hot-fire stand simulator: the stand-in for a real DAQ.
 *
 * Models a ~100 lbf (445 N) MMH / MON-3 bipropellant thruster on a vacuum
 * test stand and produces 16 channels of raw 16-bit ADC counts at a fixed
 * sample rate. Physics is simplified but shaped like real hot-fire data:
 * valve lag, chamber-pressure rise time, combustion roughness and chug,
 * load-cell ringing at the stand's natural frequency, water hammer on valve
 * close, slow thermocouple response, structural vibration resonances, and
 * vacuum-cell back-pressure.
 *
 * Everything downstream of `generate()` (calibration, derived values,
 * statistics, plotting, FFT) happens on the GPU.
 */
import { CH, CHANNELS, ENGINE, NUM_RAW, euToCounts } from '../config/channels';
import { Rng } from './random';

/** Nominal steady-state operating point. */
export const NOMINAL = {
  pc_psia: 125,
  ox_gps: 94,
  fu_gps: 57,
  /** Vacuum thrust coefficient used to turn Pc into thrust. */
  cf: 1.84,
} as const;

/** Ground truth at the nominal point, for checking the GPU's derived values. */
export function nominalPerformance() {
  const mdot = (NOMINAL.ox_gps + NOMINAL.fu_gps) / 1000;
  const pcPa = NOMINAL.pc_psia * ENGINE.psiToPa;
  const thrust = NOMINAL.cf * pcPa * ENGINE.throatArea_m2;
  return {
    thrust_N: thrust,
    of: NOMINAL.ox_gps / NOMINAL.fu_gps,
    isp_s: thrust / (mdot * ENGINE.g0),
    cstar_mps: (pcPa * ENGINE.throatArea_m2) / mdot,
  };
}

export type Anomaly = 'hard-start' | 'fuel-starvation';

interface Phase {
  name: string;
  until: number;
  valve: (t: number) => 0 | 1;
}

/** One 14-second test sequence, repeated forever. */
const SEQUENCE: Phase[] = [
  { name: 'PRE-FIRE · tanks pressurised', until: 1.5, valve: () => 0 },
  { name: 'STEADY-STATE BURN', until: 4.5, valve: () => 1 },
  { name: 'COAST', until: 6.5, valve: () => 0 },
  { name: 'PULSE MODE · 50 ms on / 100 ms off', until: 9.5, valve: (t) => (((t - 6.5) % 0.15) < 0.05 ? 1 : 0) },
  { name: 'PURGE · cool-down', until: 14, valve: () => 0 },
];
export const SEQUENCE_PERIOD_S = 14;

/** Second-order resonator (RBJ band-pass biquad), used to colour vibration noise. */
class BandPass {
  private b0: number; private b2: number; private a1: number; private a2: number;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(f0: number, q: number, fs: number) {
    const w = (2 * Math.PI * f0) / fs;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w)) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  step(x: number): number {
    const y = this.b0 * x + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

export class HotFireSimulator {
  readonly dt: number;
  /** Simulated time since start, seconds. */
  t = 0;
  private rng: Rng;

  // state
  private valvePos = 0;
  private lastCmd = 0;
  private oxFlow = 0;
  private fuFlow = 0;
  private pc = 0;
  private lcPos = 0;
  private lcVel = 0;
  private tWall = 20;
  private tThroat = 20;
  private tOxFeed = 21;
  private tFuFeed = 22;
  private pCell = 0.3;
  private hammerAmp = 0;
  private hammerT0 = 0;
  private hardStartT0 = -1;
  private readonly vib: BandPass[][];

  // anomaly flags (apply to the next firing)
  private pending = new Set<Anomaly>();
  private active = new Set<Anomaly>();

  constructor(readonly sampleRate: number, seed = 42) {
    this.dt = 1 / sampleRate;
    this.rng = new Rng(seed);
    this.vib = [0, 1].map(() => [
      new BandPass(2100, 12, sampleRate),
      new BandPass(3650, 18, sampleRate),
      new BandPass(420, 6, sampleRate),
    ]);
  }

  /** Arm an anomaly; it fires on the next valve-open. */
  inject(a: Anomaly): void {
    this.pending.add(a);
  }

  get armed(): Anomaly[] {
    return [...this.pending, ...this.active];
  }

  phase(t = this.t): string {
    const tm = t % SEQUENCE_PERIOD_S;
    return SEQUENCE.find((p) => tm < p.until)!.name;
  }

  private valveCmd(t: number): 0 | 1 {
    const tm = t % SEQUENCE_PERIOD_S;
    return SEQUENCE.find((p) => tm < p.until)!.valve(tm);
  }

  /**
   * Advance `n` samples. Returns raw ADC counts, channel-major:
   *   out[ch * n + i]  for ch in 0..15, i in 0..n-1
   */
  generate(n: number): Uint32Array {
    const out = new Uint32Array(NUM_RAW * n);
    const dt = this.dt;
    const g = () => this.rng.gauss();
    const lag = (x: number, target: number, tau: number) => x + (target - x) * (1 - Math.exp(-dt / tau));
    const write = (ch: number, i: number, eu: number) => {
      out[ch * n + i] = euToCounts(CHANNELS[ch].cal, eu);
    };

    for (let i = 0; i < n; i++) {
      const t = this.t;
      const cmd = this.valveCmd(t);

      // valve edges: arm anomalies on open, water hammer on close
      if (cmd === 1 && this.lastCmd === 0) {
        if (this.pending.size) {
          this.active = new Set(this.pending);
          this.pending.clear();
        }
        if (this.active.has('hard-start')) this.hardStartT0 = t + 0.006;
      }
      if (cmd === 0 && this.lastCmd === 1) {
        this.hammerAmp = 18;
        this.hammerT0 = t;
        // anomalies last for one firing (one burn, or one pulse train)
        if (this.phase(t + 0.2).startsWith('PURGE') || this.phase(t).startsWith('COAST')) this.active.clear();
      }
      this.lastCmd = cmd;

      // valve: first-order, 2.5 ms
      this.valvePos = lag(this.valvePos, cmd, 0.0025);
      const v = this.valvePos;

      // flows: meter lag 4 ms
      const fuNom = this.active.has('fuel-starvation') ? NOMINAL.fu_gps * 0.72 : NOMINAL.fu_gps;
      this.oxFlow = lag(this.oxFlow, NOMINAL.ox_gps * v, 0.004);
      this.fuFlow = lag(this.fuFlow, fuNom * v, 0.004);
      const flowFrac = (this.oxFlow + this.fuFlow) / (NOMINAL.ox_gps + NOMINAL.fu_gps);

      // chamber pressure follows total flow (6 ms), plus roughness and 420 Hz chug
      this.pc = lag(this.pc, NOMINAL.pc_psia * flowFrac, 0.006);
      let pc = this.pc * (1 + 0.008 * g()) + 0.9 * flowFrac * Math.sin(2 * Math.PI * 420 * t);
      if (this.hardStartT0 >= 0 && t >= this.hardStartT0) {
        const age = t - this.hardStartT0;
        pc += 140 * Math.exp(-age / 0.0035) * (1 + 0.3 * Math.sin(2 * Math.PI * 900 * age));
        if (age > 0.05) this.hardStartT0 = -1;
      }
      const hardStartKick = this.hardStartT0 >= 0 ? Math.exp(-(t - this.hardStartT0) / 0.004) : 0;

      // thrust: F = Cf·Pc·At, seen through a load cell that rings at 110 Hz (ζ = 0.12)
      const thrustTrue = NOMINAL.cf * Math.max(0, pc) * ENGINE.psiToPa * ENGINE.throatArea_m2;
      const wn = 2 * Math.PI * 110;
      this.lcVel += (wn * wn * (thrustTrue - this.lcPos) - 2 * 0.12 * wn * this.lcVel) * dt;
      this.lcPos += this.lcVel * dt;

      // feed system
      const hammer = this.hammerAmp * Math.exp(-(t - this.hammerT0) / 0.08) * Math.sin(2 * Math.PI * 35 * (t - this.hammerT0));
      if (t - this.hammerT0 > 0.6) this.hammerAmp = 0;
      const pInjOx = (pc + 38 * v * v) * Math.min(1, v * 4) + 0.3 * g();
      const pInjFu = (pc + 31 * v * v) * Math.min(1, v * 4) + 0.3 * g();
      const pTankOx = 250 - 7 * flowFrac + hammer + 0.25 * g();
      const pTankFu = 248 - 5 * flowFrac - 0.8 * hammer + 0.25 * g();

      // thermal
      const firing = flowFrac > 0.05;
      this.tWall = lag(this.tWall, firing ? 20 + 940 * flowFrac : 20, firing ? 1.3 : 5);
      this.tThroat = lag(this.tThroat, firing ? 20 + 1130 * flowFrac : 20, firing ? 1.1 : 5);
      this.tOxFeed = lag(this.tOxFeed, 21 - 1.6 * flowFrac, 1.0);
      this.tFuFeed = lag(this.tFuFeed, 22 - 1.1 * flowFrac, 1.2);

      // vibration: white noise coloured by structural resonances, scaled by firing intensity
      const vibGain = 0.04 + 9 * flowFrac + 30 * hardStartKick;
      const acc = this.vib.map(([r1, r2, r3]) => {
        const w = g();
        return vibGain * (r1.step(w) * 1.0 + r2.step(w) * 0.6 + r3.step(w) * 0.5) + 0.02 * g();
      });

      // vacuum cell: rises while firing, pumped down slowly
      this.pCell = lag(this.pCell, 0.3 + 7 * flowFrac, firing ? 0.45 : 3);

      write(CH.PC, i, pc);
      write(CH.PINJ_OX, i, pInjOx);
      write(CH.PINJ_FU, i, pInjFu);
      write(CH.PTANK_OX, i, pTankOx);
      write(CH.PTANK_FU, i, pTankFu);
      write(CH.MDOT_OX, i, this.oxFlow * (1 + 0.006 * g()) + 0.15 * g());
      write(CH.MDOT_FU, i, this.fuFlow * (1 + 0.006 * g()) + 0.15 * g());
      write(CH.THRUST, i, this.lcPos + 0.6 * g());
      write(CH.T_WALL, i, this.tWall + 0.4 * g());
      write(CH.T_THROAT, i, this.tThroat + 0.4 * g());
      write(CH.T_OX_FEED, i, this.tOxFeed + 0.03 * g());
      write(CH.T_FU_FEED, i, this.tFuFeed + 0.03 * g());
      write(CH.ACC_X, i, acc[0]);
      write(CH.ACC_Y, i, acc[1]);
      write(CH.P_CELL, i, this.pCell + 0.01 * g());
      write(CH.VALVE, i, cmd);

      this.t += dt;
    }
    return out;
  }
}
