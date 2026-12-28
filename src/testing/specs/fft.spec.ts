import { suite, test } from '../harness';
import { refAmplitudeSpectrum } from '../reference';
import { hannWindow } from '../../hotfire/gpu/kernels/fft';
import { Rng } from '../../gamemaster/sim/random';

const N = 4096;
const FS = 20_000;
const sine = (n: number, amp: number, bin: number, phase = 0) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * bin * i) / n + phase));

export const fftSuite = suite('5 · Vibration spectrum (FFT)', 'src/hotfire/gpu/shaders/fft.wgsl', [
  test(
    `A 3 g sine exactly on bin 205 (${((205 * FS) / N).toFixed(2)} Hz at 20 kHz, N = 4096) reads 3.000 g at bin 205 and ~0 everywhere else`,
    'The amplitude scaling means the spectrum reads in the sensor’s units (g), not arbitrary FFT units.',
    async (t) => {
      const { amp } = await t.gpu.spectrum(sine(N, 3, 205), 'rect');
      t.near('bin 205 amplitude (g)', amp[205], 3, 1e-4);
      const others = Array.from(amp).filter((_, k) => k !== 205);
      t.near('largest other bin (g)', Math.max(...others), 0, 1e-3);
    },
  ),

  test(
    'With a Hann window, the same sine still reads 3 g, and the two neighbouring bins read exactly half (1.5 g)',
    'A textbook property of the Hann window. Confirms the window table and the coherent-gain correction.',
    async (t) => {
      const { amp } = await t.gpu.spectrum(sine(N, 3, 205, 0.3), 'hann');
      t.near('bin 205', amp[205], 3, 1e-4);
      t.near('bin 204', amp[204], 1.5, 1e-4);
      t.near('bin 206', amp[206], 1.5, 1e-4);
    },
  ),

  test(
    'A constant 2.5 g offset appears only in bin 0 (DC), with amplitude 2.5',
    'Checks the DC bin is scaled ×1 (not ×2 like the other bins).',
    async (t) => {
      const { amp } = await t.gpu.spectrum(new Float32Array(N).fill(2.5), 'rect');
      t.near('bin 0', amp[0], 2.5, 1e-5);
      t.near('largest of bins 1…2048', Math.max(...amp.slice(1)), 0, 1e-5);
    },
  ),

  test(
    'Random noise, N = 1024: every bin of the GPU FFT matches a textbook O(N²) DFT computed in float64',
    'An independent check of the whole Stockham FFT (indexing, twiddles, stage ordering) against the definition of the DFT.',
    async (t) => {
      const rng = new Rng(3);
      const x = Float32Array.from({ length: 1024 }, () => rng.gauss());
      const { amp } = await t.gpu.spectrum(x, 'hann');
      const ref = refAmplitudeSpectrum(x, hannWindow(1024));
      t.allNear('amplitude, bins 0…512', amp, ref, 1e-5);
    },
  ),

  test(
    'Peak finder: tones of 2 g at bin 100 and 5 g at bin 431, plus a 10 g DC offset, give a peak at bin 431 (2104.5 Hz) of 5 g',
    'The dashboard’s "dominant vibration frequency". DC is excluded because a sensor offset is not a vibration.',
    async (t) => {
      const a = sine(N, 2, 100);
      const b = sine(N, 5, 431, 1.1);
      const x = a.map((v, i) => v + b[i] + 10);
      const { peak } = await t.gpu.spectrum(x, 'rect');
      t.equal('peak bin', peak.bin, 431);
      t.near('peak amplitude (g)', peak.amplitude, 5, 1e-3);
      t.near('peak frequency (Hz) = 431 · 20,000 / 4096', peak.hz, (431 * FS) / N, 1e-3); // 2104.49 Hz
    },
  ),

  test(
    'The FFT reads its input correctly from a window that wraps around the end of the ring',
    'In production the FFT input is the newest 4096 samples of the ring, which usually wrap.',
    async (t) => {
      const x = sine(N, 1.25, 512);
      const { amp } = await t.gpu.spectrum(x, 'rect', { capacity: 8192, start: 6000 });
      t.near('bin 512', amp[512], 1.25, 1e-4);
    },
  ),
]);
