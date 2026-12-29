import { suite, test } from '../harness';
import { ENGINE } from '../../shared/channels';

const g0 = ENGINE.g0; // 9.80665 m/s²
const At = ENGINE.throatArea_m2; // 2.8e-4 m²
const PSI = ENGINE.psiToPa; // 6894.757 Pa

export const derivedSuite = suite('2 · Derived engine performance (per sample)', 'src/hotfire/gpu/kernels/derived.ts (shader generated from the biprop spec)', [
  test(
    'Specific impulse: Isp = F / (ṁ·g0). 444.82 N at 94 + 57 = 151 g/s gives 300.4 s',
    'Isp is the headline efficiency number of a hot-fire test.',
    async (t) => {
      const [r] = await t.gpu.derived([{ pc: 125, thrust: 444.82, ox: 94, fu: 57 }]);
      t.relNear('Isp (s)', r.isp, 444.82 / (0.151 * g0), 1e-5); // 300.38 s
    },
  ),

  test(
    'Mixture ratio: O/F = ṁ_ox / ṁ_fuel. 94 g/s ÷ 57 g/s = 1.6491',
    'O/F drives combustion temperature and efficiency; it is redlined on the stand.',
    async (t) => {
      const [r] = await t.gpu.derived([{ pc: 125, thrust: 444.82, ox: 94, fu: 57 }]);
      t.relNear('O/F', r.of, 94 / 57, 1e-6);
    },
  ),

  test(
    'Characteristic velocity: c* = Pc·At / ṁ. 125 psia, At = 2.8 cm², 151 g/s gives 1598.2 m/s',
    'c* measures combustion efficiency independent of the nozzle. Checks the psia → Pa and g/s → kg/s conversions.',
    async (t) => {
      const [r] = await t.gpu.derived([{ pc: 125, thrust: 444.82, ox: 94, fu: 57 }]);
      t.relNear('c* (m/s)', r.cstar, (125 * PSI * At) / 0.151, 1e-5);
    },
  ),

  test(
    'Engine off: below 10 g/s of either propellant, O/F, Isp and c* are 0. No division by zero, no NaN or ∞',
    'Between pulses the flowmeters read ~0. A ratio of two noisy near-zero flows would spike, and a NaN or ∞ would poison every statistic and chart that includes it.',
    async (t) => {
      const rows = [
        { pc: 0.2, thrust: 0.4, ox: 0.5, fu: 0.4 }, // both flows ~0 (valve closed, meter noise)
        { pc: 3.0, thrust: 2.0, ox: 50, fu: 0 }, // fuel completely starved
        { pc: 9.0, thrust: 30.0, ox: 15, fu: 9.9 }, // just below the threshold on fuel
        { pc: 3.0, thrust: 2.0, ox: 0, fu: 30 }, // ox completely starved
      ];
      const out = await t.gpu.derived(rows);
      out.forEach((r, i) => {
        t.equal(`row ${i + 1}: O/F`, r.of, 0);
        t.equal(`row ${i + 1}: Isp`, r.isp, 0);
        t.equal(`row ${i + 1}: c*`, r.cstar, 0);
      });
    },
  ),

  test(
    'Derived values land in the same ring slot as their inputs, including across the wrap-around point',
    'If derived channels are offset by even one sample from Pc and thrust, transients show up as false spikes.',
    async (t) => {
      // capacity 4, head at slot 2: samples go to slots 2, 3, 0, 1
      const rows = [10, 20, 30, 40].map((f) => ({ pc: 100, thrust: f * 10, ox: f, fu: f }));
      const out = await t.gpu.derived(rows, { capacity: 4, head: 2 });
      out.forEach((r, i) => {
        const mdot = (2 * rows[i].ox) / 1000;
        t.relNear(`sample ${i} Isp`, r.isp, rows[i].thrust / (mdot * g0), 1e-5);
      });
    },
  ),
]);
