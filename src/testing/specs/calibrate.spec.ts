import { suite, test } from '../harness';
import { ADC_MAX, CHANNELS, CH, evalCal, euToCounts, linearCal, quadraticCal } from '../../shared/channels';

export const calibrateSuite = suite('1 · Calibration: ADC counts → engineering units', 'src/hotfire/gpu/shaders/calibrate.wgsl', [
  test(
    'A 0–300 psia transducer reads 0 at 0 counts, mid-scale at 32,768 counts and 300 at 65,535 counts',
    'If the end points of the scale are wrong, every pressure on the stand is wrong.',
    async (t) => {
      const ring = await t.gpu.calibrate([[0, 32768, 65535]], [linearCal(0, 300)]);
      t.near('0 counts', ring[0][0], 0, 1e-4);
      t.near('32,768 counts', ring[0][1], (32768 * 300) / 65535, 1e-3); // = 150.00229 psia
      t.near('65,535 counts', ring[0][2], 300, 1e-3);
    },
  ),

  test(
    'A non-linear (quadratic) thermocouple calibration matches the float64 polynomial at 17 points across the ADC range',
    'The GPU evaluates c0 + c1·x + c2·x² + c3·x³ in float32. This shows the error stays far below a sensor resolution of ~0.02 °C.',
    async (t) => {
      const cal = quadraticCal(-50, 1400);
      const counts = Array.from({ length: 17 }, (_, i) => Math.min(ADC_MAX, i * 4096));
      const ring = await t.gpu.calibrate([counts], [cal]);
      t.allNear('°C at counts 0, 4096, … 65535', ring[0].slice(0, 17), counts.map((x) => evalCal(cal, x)), 2e-3);
      t.near('full scale (65,535 counts) = 1400 °C', ring[0][16], 1400, 2e-3);
    },
  ),

  test(
    'Each channel uses its own coefficients: the same raw reading of 1000 counts means different things on different channels',
    'A channel-indexing bug (reading the neighbour’s coefficients) is a classic DAQ error that silently corrupts data.',
    async (t) => {
      const cals = [linearCal(0, 300), linearCal(-200, 1000), linearCal(0, 50)];
      const ring = await t.gpu.calibrate([[1000], [1000], [1000]], cals);
      t.near('channel 0 (0–300 psia)', ring[0][0], (1000 * 300) / 65535, 1e-4);
      t.near('channel 1 (−200–1000 N)', ring[1][0], -200 + (1000 * 1200) / 65535, 1e-3);
      t.near('channel 2 (0–50 torr)', ring[2][0], (1000 * 50) / 65535, 1e-5);
    },
  ),

  test(
    'A chunk that runs past the end of the ring buffer wraps around to slot 0',
    'The ring holds the newest ~26 s of data and is overwritten forever; a wrap bug corrupts memory or drops samples.',
    async (t) => {
      // capacity 8, write head at slot 6, four samples → slots 6, 7, 0, 1
      const ring = await t.gpu.calibrate([[10, 11, 12, 13]], [[0, 1, 0, 0]], { capacity: 8, head: 6 });
      t.allNear('ring slots 0..7', ring[0], [12, 13, 0, 0, 0, 0, 10, 11], 0);
    },
  ),

  test(
    'Round trip: physical value → ADC counts (simulator) → GPU calibration recovers the value to within half an ADC step',
    'Ties the simulator’s sensor model to the GPU calibration, using the production channel table.',
    async (t) => {
      const cases: Array<[number, number]> = [
        [CH.PC, 125.0],
        [CH.THRUST, 444.8],
        [CH.T_WALL, 873.2],
        [CH.MDOT_OX, 94.0],
      ];
      const raw = cases.map(([ch, eu]) => [euToCounts(CHANNELS[ch].cal, eu)]);
      const ring = await t.gpu.calibrate(raw, cases.map(([ch]) => CHANNELS[ch].cal));
      cases.forEach(([ch, eu], k) => {
        const c = CHANNELS[ch];
        // worst-case slope of the calibration curve × half a count
        const step = (evalCal(c.cal, ADC_MAX) - evalCal(c.cal, ADC_MAX - 1)) / 2;
        t.near(`${c.tag} ${eu} ${c.unit}`, ring[k][0], eu, step + 1e-3);
      });
    },
  ),
]);
