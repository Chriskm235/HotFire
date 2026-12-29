/**
 * Writes public/examples/solid-98mm.csv: a 7 s static fire of the example 98 mm solid motor
 * (src/shared/spec/examples/solid-motor.hotfire.json), sampled at 1 kHz in engineering units.
 *
 * It is a made-up but physically consistent trace, so the example spec has data to show:
 * an igniter command, an ignition pressure spike, a slightly progressive-then-regressive burn,
 * tail-off, thrust from Pc through a thrust coefficient of about 1.45, case and nozzle heating,
 * and accelerometers with a 180 Hz radial tone during the burn.
 *
 *   node scripts/solid-recording.mjs
 *
 * It also writes public/examples/pc-line-broken.csv: the same firing, but the chamber pressure
 * transducer's line breaks just before the igniter fires, so PC reads ambient through the burn.
 * The solid motor's failure library calls that "no ignition", then rules out the igniter and the
 * firing circuit by the thrust and leaves the Pc transducer as the likely cause.
 *
 * The random noise is seeded, so the files are the same every run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 1000;
const SECONDS = 7;
const AT = 0.00034; // throat area, m² (as in the spec)
const PSI_TO_PA = 6894.757293168;
const P_AMB_KPA = 101.3;
const P_AMB_PSI = P_AMB_KPA * 0.1450377377;

// mulberry32 plus Box-Muller: seeded Gaussian noise
let seed = 0x5eed98;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());

const IGN_ON = 1.5; // igniter command latches on
const IGNITION = 1.56; // propellant lights
const BURNOUT = 4.7; // web burnout: tail-off starts
const PC_LINE_BREAKS = 1.45; // the broken-line recording's PC reads ambient from here
const CMD_OFF = 5.2; // command released after tail-off

/** Chamber pressure above ambient, psi. */
function pcGauge(t) {
  if (t < IGNITION) return 0;
  const rise = 1 - Math.exp(-(t - IGNITION) / 0.012);
  const spike = 260 * Math.exp(-((t - IGNITION - 0.05) ** 2) / (2 * 0.02 ** 2)); // ignition overshoot
  const u = Math.min(1, (t - IGNITION) / (BURNOUT - IGNITION));
  const curve = 735 + 110 * Math.sin(Math.PI * u * 0.9) - 40 * u; // progressive, then regressive
  const tail = t < BURNOUT ? 1 : Math.exp(-(t - BURNOUT) / 0.11);
  return (curve * rise + spike) * tail;
}

/** Thrust coefficient: a little higher at higher Pc (better expansion), as a real nozzle. */
const cf = (pg) => (pg < 30 ? 1.2 : 1.38 + 0.09 * Math.min(1, pg / 900));

const cols = ['t', 'PC', 'LC_F', 'TC_FWD', 'TC_AFT', 'TC_NOZ', 'ACC_AX', 'ACC_RAD', 'P_AMB', 'IGN_CMD'];
const lines = [cols.join(',')];
const broken = [cols.join(',')];
let tcFwd = 22, tcAft = 22, tcNoz = 22;
for (let i = 0; i < RATE * SECONDS; i++) {
  const t = i / RATE;
  const pg = pcGauge(t);
  const burning = t >= IGNITION && pg > 20;
  const gPc = gauss();
  const gRough = burning ? gauss() : 0; // drawn in the same order as before, so the healthy file is unchanged
  const pc = P_AMB_PSI + pg + 0.6 * gPc + 0.006 * pg * gRough;
  const thrust = cf(pg) * pg * PSI_TO_PA * AT + 4 * gauss();
  // first-order heating towards a burn temperature, slow cooling after
  const dt = 1 / RATE;
  tcFwd += ((burning ? 140 : 22) - tcFwd) * dt / (burning ? 9 : 60);
  tcAft += ((burning ? 260 : 22) - tcAft) * dt / (burning ? 6 : 50);
  tcNoz += ((burning ? 1050 : 22) - tcNoz) * dt / (burning ? 2.2 : 25);
  const level = pg / 800;
  const tone = burning ? 4 * level * Math.sin(2 * Math.PI * 180 * t) : 0;
  const accAx = (burning ? 1.5 * level : 0.05) * gauss() + (burning ? 0.8 * level * Math.sin(2 * Math.PI * 62 * t) : 0);
  const accRad = (burning ? 1.2 * level : 0.05) * gauss() + tone;
  const ign = t >= IGN_ON && t < CMD_OFF ? 1 : 0;
  const row = [
    t.toFixed(3), pc.toFixed(2), thrust.toFixed(1),
    (tcFwd + 0.3 * gauss()).toFixed(2), (tcAft + 0.3 * gauss()).toFixed(2), (tcNoz + 0.8 * gauss()).toFixed(1),
    accAx.toFixed(3), accRad.toFixed(3), (P_AMB_KPA + 0.02 * gauss()).toFixed(3), ign,
  ];
  lines.push(row.join(','));
  if (t >= PC_LINE_BREAKS) row[1] = (P_AMB_PSI + 0.6 * gPc).toFixed(2);
  broken.push(row.join(','));
}

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples');
mkdirSync(dir, { recursive: true });
for (const [name, rows] of [['solid-98mm.csv', lines], ['pc-line-broken.csv', broken]]) {
  writeFileSync(join(dir, name), rows.join('\n') + '\n');
  console.log(`wrote ${rows.length - 1} samples × ${cols.length - 1} channels to ${join(dir, name)}`);
}
