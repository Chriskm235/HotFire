# GPU compute-shader test report

- Environment: Node v26.13.1, Dawn: nvidia blackwell nvidia-geforce-rtx-5070-ti D3D12 driver version 32.0.16.1088
- Date: 2027-01-02T04:39:55.972Z
- Result: **185 / 185 tests passed** (1385 individual checks)

## 1 · Calibration: ADC counts → engineering units

Subject: `src/hotfire/gpu/shaders/calibrate.wgsl`

### ✅ A 0–300 psia transducer reads 0 at 0 counts, mid-scale at 32,768 counts and 300 at 65,535 counts

_If the end points of the scale are wrong, every pressure on the stand is wrong._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| 0 counts | 0 | 0 | ± 1.0000e-4 | PASS |
| 32,768 counts | 150.00229 | 150.00229 | ± 0.001 | PASS |
| 65,535 counts | 300 | 300 | ± 0.001 | PASS |

### ✅ A non-linear (quadratic) thermocouple calibration matches the float64 polynomial at 17 points across the ADC range

_The GPU evaluates c0 + c1·x + c2·x² + c3·x³ in float32. This shows the error stays far below a sensor resolution of ~0.02 °C._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| °C at counts 0, 4096, … 65535 (17 values) | CPU float64 reference | worst error 8.9930e-5 at [12] | ± 0.002 | PASS |
| full scale (65,535 counts) = 1400 °C | 1,400 | 1,400 | ± 0.002 | PASS |

### ✅ Each channel uses its own coefficients: the same raw reading of 1000 counts means different things on different channels

_A channel-indexing bug (reading the neighbour’s coefficients) is a classic DAQ error that silently corrupts data._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| channel 0 (0–300 psia) | 4.5777066 | 4.5777063 | ± 1.0000e-4 | PASS |
| channel 1 (−200–1000 N) | -181.68917 | -181.68918 | ± 0.001 | PASS |
| channel 2 (0–50 torr) | 0.76295109 | 0.76295108 | ± 1.0000e-5 | PASS |

### ✅ A chunk that runs past the end of the ring buffer wraps around to slot 0

_The ring holds the newest ~26 s of data and is overwritten forever; a wrap bug corrupts memory or drops samples._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| ring slots 0..7 (8 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |

### ✅ Round trip: physical value → ADC counts (simulator) → GPU calibration recovers the value to within half an ADC step

_Ties the simulator’s sensor model to the GPU calibration, using the production channel table._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC 125 psia | 125 | 124.99886 | ± 0.0032888533 | PASS |
| LC-F 444.8 N | 444.8 | 444.79742 | ± 0.010155413 | PASS |
| TC-WALL 873.2 °C | 873.2 | 873.20398 | ± 0.013169053 | PASS |
| FM-OX 94 g/s | 94 | 93.998627 | ± 0.0026021973 | PASS |

## 2 · Derived engine performance (per sample)

Subject: `src/hotfire/gpu/kernels/derived.ts (shader generated from the biprop spec)`

### ✅ Specific impulse: Isp = F / (ṁ·g0). 444.82 N at 94 + 57 = 151 g/s gives 300.4 s

_Isp is the headline efficiency number of a hot-fire test._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| Isp (s) | 300.39084 | 300.39081 | ± 0.001 % | PASS |

### ✅ Mixture ratio: O/F = ṁ_ox / ṁ_fuel. 94 g/s ÷ 57 g/s = 1.6491

_O/F drives combustion temperature and efficiency; it is redlined on the stand._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| O/F | 1.6491228 | 1.6491228 | ± 1.0000e-4 % | PASS |

### ✅ Characteristic velocity: c* = Pc·At / ṁ. 125 psia, At = 2.8 cm², 151 g/s gives 1598.2 m/s

_c* measures combustion efficiency independent of the nozzle. Checks the psia → Pa and g/s → kg/s conversions._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| c* (m/s) | 1598.1226 | 1598.1226 | ± 0.001 % | PASS |

### ✅ Engine off: below 10 g/s of either propellant, O/F, Isp and c* are 0. No division by zero, no NaN or ∞

_Between pulses the flowmeters read ~0. A ratio of two noisy near-zero flows would spike, and a NaN or ∞ would poison every statistic and chart that includes it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| row 1: O/F | 0 | 0 | exact | PASS |
| row 1: Isp | 0 | 0 | exact | PASS |
| row 1: c* | 0 | 0 | exact | PASS |
| row 2: O/F | 0 | 0 | exact | PASS |
| row 2: Isp | 0 | 0 | exact | PASS |
| row 2: c* | 0 | 0 | exact | PASS |
| row 3: O/F | 0 | 0 | exact | PASS |
| row 3: Isp | 0 | 0 | exact | PASS |
| row 3: c* | 0 | 0 | exact | PASS |
| row 4: O/F | 0 | 0 | exact | PASS |
| row 4: Isp | 0 | 0 | exact | PASS |
| row 4: c* | 0 | 0 | exact | PASS |

### ✅ Derived values land in the same ring slot as their inputs, including across the wrap-around point

_If derived channels are offset by even one sample from Pc and thrust, transients show up as false spikes._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| sample 0 Isp | 509.85811 | 509.85809 | ± 0.001 % | PASS |
| sample 1 Isp | 509.85811 | 509.85809 | ± 0.001 % | PASS |
| sample 2 Isp | 509.85811 | 509.85803 | ± 0.001 % | PASS |
| sample 3 Isp | 509.85811 | 509.85809 | ± 0.001 % | PASS |

## 3 · Window statistics and redline detection

Subject: `src/hotfire/gpu/shaders/stats.wgsl`

### ✅ The numbers 1, 2, …, 1000: n = 1000, mean = 500.5, min = 1, max = 1000, variance = (1000² − 1)/12

_Closed-form answers anyone can check by hand._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| n | 1,000 | 1,000 | exact | PASS |
| mean | 500.5 | 500.5 | ± 1.0000e-4 % | PASS |
| min | 1 | 1 | exact | PASS |
| max | 1,000 | 1,000 | exact | PASS |
| variance | 83333.25 | 83333.25 | ± 0.001 % | PASS |

### ✅ Textbook example {2, 4, 4, 4, 5, 5, 7, 9}: mean 5, population standard deviation exactly 2

_Confirms the population (÷n) definition is used, not the sample (÷(n−1)) one._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean | 5 | 5 | ± 1.0000e-6 | PASS |
| standard deviation | 2 | 2 | ± 1.0000e-6 | PASS |

### ✅ Numerical stability: a 1 psi ripple on a 1,000,000 offset keeps its variance of ~1 in float32

_GPUs work in float32. The naive formula E[x²] − E[x]² cancels catastrophically when the mean is large compared with the noise. The shader avoids this in two ways: Welford/Chan updates, and accumulating x − K where K is the window’s first sample ("shifted data"). Without the shift, float32 can only resolve the running mean to 0.0625 at 10⁶, which costs ~0.4 % here._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean | 1000000 | 1,000,000 | ± 1.0000e-5 % | PASS |
| variance | 1.0072605 | 1.0072606 | ± 0.001 % | PASS |
| naive float32 formula is badly wrong here (> 50 % error) | true | naive = 255852544 | — | PASS |

> True variance 1.00726. GPU (shifted Welford/Chan) 1.00726. Naive float32 E[x²]−E[x]² gives 255852544.

### ✅ Half a million samples (524,288 = 2¹⁹, a full ring) agree with a float64 CPU reference

_Exercises the multi-pass reduction: 128 workgroups produce partial results, which a second pass merges._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| n | 524,288 | 524,288 | exact | PASS |
| mean | 49.964677 | 49.964676 | ± 0.001 | PASS |
| variance | 3336.0261 | 3336.0264 | ± 0.01 % | PASS |
| min | -49.999863 | -49.999863 | exact | PASS |
| max | 149.99968 | 149.99968 | exact | PASS |

### ✅ Workgroup edge cases: windows of 1, 255, 256, 257, 4095, 4096, 4097 and 8193 samples give the exact count and the right mean

_Off-by-one errors in parallel code hide at multiples of the workgroup size (256) and chunk size (4096)._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| n = 1: count | 1 | 1 | exact | PASS |
| n = 1: mean = (n+1)/2 | 1 | 1 | ± 1.0000e-4 % | PASS |
| n = 255: count | 255 | 255 | exact | PASS |
| n = 255: mean = (n+1)/2 | 128 | 128 | ± 1.0000e-4 % | PASS |
| n = 256: count | 256 | 256 | exact | PASS |
| n = 256: mean = (n+1)/2 | 128.5 | 128.5 | ± 1.0000e-4 % | PASS |
| n = 257: count | 257 | 257 | exact | PASS |
| n = 257: mean = (n+1)/2 | 129 | 129 | ± 1.0000e-4 % | PASS |
| n = 4095: count | 4,095 | 4,095 | exact | PASS |
| n = 4095: mean = (n+1)/2 | 2,048 | 2,048 | ± 1.0000e-4 % | PASS |
| n = 4096: count | 4,096 | 4,096 | exact | PASS |
| n = 4096: mean = (n+1)/2 | 2048.5 | 2048.5 | ± 1.0000e-4 % | PASS |
| n = 4097: count | 4,097 | 4,097 | exact | PASS |
| n = 4097: mean = (n+1)/2 | 2,049 | 2,049 | ± 1.0000e-4 % | PASS |
| n = 8193: count | 8,193 | 8,193 | exact | PASS |
| n = 8193: mean = (n+1)/2 | 4,097 | 4,097 | ± 1.0000e-4 % | PASS |

### ✅ Many channels in one dispatch: each channel’s result comes only from its own samples

_Production runs all 19 channels in one dispatch. Cross-talk between channels would be a serious bug._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| channel 0: mean | 3 | 3 | exact | PASS |
| channel 0: variance | 0 | 0 | exact | PASS |
| channel 1: mean | -7 | -7 | exact | PASS |
| channel 1: variance | 0 | 0 | exact | PASS |
| channel 2: mean | 10,000 | 10,000 | exact | PASS |
| channel 2: variance | 0 | 0 | exact | PASS |
| channel 3: mean | 0.25 | 0.25 | exact | PASS |
| channel 3: variance | 0 | 0 | exact | PASS |

### ✅ Redlines: with limits [0, 10], the samples 12, 15 and −2 are exceedances, the first at index 2. Values exactly on a limit are not

_Redline exceedances are how a test conductor (or an automatic abort) learns something went wrong._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| exceedance count | 3 | 3 | exact | PASS |
| first exceedance index | 2 | 2 | exact | PASS |

### ✅ The first exceedance is found exactly even when it is far into a 500,000-sample window (index 300,000; another at 400,000)

_The "first" index has to survive the merge across workgroups. The earliest one must win, not the last one written._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| exceedance count | 2 | 2 | exact | PASS |
| first exceedance index | 300,000 | 300,000 | exact | PASS |

### ✅ A window that wraps around the end of the ring gives the same answer as the same data stored contiguously

_The live window almost always straddles the ring’s wrap point._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean | 12.8 | 12.8 | exact | PASS |
| variance | 135.56 | 135.56 | exact | PASS |
| min | 1 | 1 | exact | PASS |
| max | 42 | 42 | exact | PASS |

### ✅ An empty window reports n = 0 and no exceedances

_Right after start-up there is no data. Readouts must show "no data", not garbage._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| n | 0 | 0 | exact | PASS |
| exceedances | 0 | 0 | exact | PASS |
| first exceedance | none | none | exact | PASS |

## 4 · Plot decimation (min/max envelope)

Subject: `src/hotfire/gpu/shaders/decimate.wgsl`

### ✅ 12 samples into 4 screen columns: each column holds the min and max of its 3 samples

_This is the basic contract the chart relies on._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| column 0: min | 1 | 1 | exact | PASS |
| column 0: max | 4 | 4 | exact | PASS |
| column 1: min | 1 | 1 | exact | PASS |
| column 1: max | 9 | 9 | exact | PASS |
| column 2: min | 2 | 2 | exact | PASS |
| column 2: max | 6 | 6 | exact | PASS |
| column 3: min | 3 | 3 | exact | PASS |
| column 3: max | 8 | 8 | exact | PASS |

### ✅ Uneven split, 10 samples into 4 columns: columns cover samples [0,2) [2,5) [5,7) [7,10). Every sample is in exactly one column

_Gaps or overlaps between columns would hide or duplicate data._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| column 0: min is sample 0 | 10 | 10 | exact | PASS |
| column 0: max is sample 1 | 20 | 20 | exact | PASS |
| column 1: min is sample 2 | 30 | 30 | exact | PASS |
| column 1: max is sample 4 | 50 | 50 | exact | PASS |
| column 2: min is sample 5 | 60 | 60 | exact | PASS |
| column 2: max is sample 6 | 70 | 70 | exact | PASS |
| column 3: min is sample 7 | 80 | 80 | exact | PASS |
| column 3: max is sample 9 | 100 | 100 | exact | PASS |

### ✅ A single-sample spike is never lost: 500,000 samples into 1,000 columns, spike at index 123,457 shows in column 246

_This is why the viewer uses min/max decimation. A 50 µs pressure spike must be visible at any zoom. Keeping every 500th sample would miss it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| column 246 max | 1,000 | 1,000 | exact | PASS |
| largest value over all columns | 1,000 | 1,000 | exact | PASS |
| naive "every 500th sample" decimation would miss it | true | sample 123,500 = -0.829 | — | PASS |

### ✅ Fewer samples than columns: 3 samples into 6 columns gives 10, 10, 20, 20, 30, 30

_Zoomed in, the chart stretches samples rather than leaving empty columns._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| column minimums (6 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| column maximums (6 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |

### ✅ Wrapped window, 2,000 random samples into 37 columns: identical to the CPU reference

_Same rule, arbitrary sizes, starting near the end of the ring so the window wraps._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| column minimums (37 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| column maximums (37 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |

### ✅ Empty window: every column is marked empty (min > max), so nothing is drawn

_At start-up the chart must stay blank, not draw a line at zero._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| all 8 columns empty | true | [3.0000000054977558e+38,-3.0000000054977558e+38] | — | PASS |

## 5 · Vibration spectrum (FFT)

Subject: `src/hotfire/gpu/shaders/fft.wgsl`

### ✅ A 3 g sine exactly on bin 205 (1000.98 Hz at 20 kHz, N = 4096) reads 3.000 g at bin 205 and ~0 everywhere else

_The amplitude scaling means the spectrum reads in the sensor’s units (g), not arbitrary FFT units._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| bin 205 amplitude (g) | 3 | 3 | ± 1.0000e-4 | PASS |
| largest other bin (g) | 0 | 2.3842e-7 | ± 0.001 | PASS |

### ✅ With a Hann window, the same sine still reads 3 g, and the two neighbouring bins read exactly half (1.5 g)

_A textbook property of the Hann window. Confirms the window table and the coherent-gain correction._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| bin 205 | 3 | 3 | ± 1.0000e-4 | PASS |
| bin 204 | 1.5 | 1.5 | ± 1.0000e-4 | PASS |
| bin 206 | 1.5 | 1.5 | ± 1.0000e-4 | PASS |

### ✅ A constant 2.5 g offset appears only in bin 0 (DC), with amplitude 2.5

_Checks the DC bin is scaled ×1 (not ×2 like the other bins)._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| bin 0 | 2.5 | 2.5 | ± 1.0000e-5 | PASS |
| largest of bins 1…2048 | 0 | 0 | ± 1.0000e-5 | PASS |

### ✅ Random noise, N = 1024: every bin of the GPU FFT matches a textbook O(N²) DFT computed in float64

_An independent check of the whole Stockham FFT (indexing, twiddles, stage ordering) against the definition of the DFT._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| amplitude, bins 0…512 (513 values) | CPU float64 reference | worst error 3.0978e-8 at [247] | ± 1.0000e-5 | PASS |

### ✅ Peak finder: tones of 2 g at bin 100 and 5 g at bin 431, plus a 10 g DC offset, give a peak at bin 431 (2104.5 Hz) of 5 g

_The dashboard’s "dominant vibration frequency". DC is excluded because a sensor offset is not a vibration._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| peak bin | 431 | 431 | exact | PASS |
| peak amplitude (g) | 5 | 4.9999995 | ± 0.001 | PASS |
| peak frequency (Hz) = 431 · 20,000 / 4096 | 2104.4922 | 2104.4922 | ± 0.001 | PASS |

### ✅ The FFT reads its input correctly from a window that wraps around the end of the ring

_In production the FFT input is the newest 4096 samples of the ring, which usually wrap._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| bin 512 | 1.25 | 1.25 | ± 1.0000e-4 | PASS |

## 6 · Finishing math for display (per channel)

Subject: `src/hotfire/gpu/shaders/finalize.wgsl`

### ✅ mean = K + mean(x − K), variance = M2 / n, σ = √variance. For {2,4,4,4,5,5,7,9}: K = 2, mean(x−K) = 3, M2 = 32 gives mean 5, variance 4, σ 2

_The last step of the statistics, done on the GPU. The inputs are exactly what stats.wgsl produces for this textbook data set._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean | 5 | 5 | exact | PASS |
| variance | 4 | 4 | exact | PASS |
| standard deviation | 2 | 2 | exact | PASS |
| min (passed through) | 2 | 2 | exact | PASS |
| max (passed through) | 9 | 9 | exact | PASS |

### ✅ Large offset: K = 1,000,000 plus mean(x − K) = 0.25 gives exactly 1,000,000.25

_Adding the shift back is the one place the mean meets a large number. 1,000,000.25 is exactly representable in float32, so there is no rounding here._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean | 1000000.3 | 1000000.3 | exact | PASS |
| variance | 1 | 1 | exact | PASS |

> In general the result is rounded once to float32: a relative error of at most 2⁻²⁴ ≈ 6·10⁻⁸, about 0.03 at 10⁶. That is far below any sensor’s resolution.

### ✅ Empty window (n = 0): mean, variance and σ are 0, not 0 / 0 = NaN. The axis defaults to [−1, 1]

_At start-up every channel is empty. A NaN here would break the readouts and the chart scaling._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean | 0 | 0 | exact | PASS |
| variance | 0 | 0 | exact | PASS |
| standard deviation | 0 | 0 | exact | PASS |
| axis bottom | -1 | -1 | exact | PASS |
| axis top | 1 | 1 | exact | PASS |
| time since first exceedance | none | none | exact | PASS |

### ✅ Chart autoscale: data from 100 to 140 is centred on 120 with 10 % headroom, giving an axis of 98 to 142

_c = (min + max) / 2 = 120, h = 1.1 · max((max − min) / 2, minHalfSpan) = 1.1 · 20 = 22. The strip-chart shader draws with these same numbers, so the trace and the axis labels cannot disagree._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| axis bottom | 98 | 98 | ± 1.0000e-4 | PASS |
| axis top | 142 | 142 | ± 1.0000e-4 | PASS |

### ✅ Flat signal: min = max = 125 with a minimum half-span of 2 gives an axis of 122.8 to 127.2, not a zero-height axis

_Without a floor on the span, a quiet channel would divide by zero, or blow pure ADC noise up to full chart height._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| axis bottom | 122.8 | 122.8 | ± 1.0000e-4 | PASS |
| axis top | 127.2 | 127.2 | ± 1.0000e-4 | PASS |

### ✅ Redline height: on an axis of 95 to 205, a 160 psia redline sits (160 − 95) / 110 = 0.5909 of the way up. Off-scale or unset limits are not drawn

_The dashed redline in the chart and its text label are both placed from this value._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| axis bottom | 95 | 95 | ± 1.0000e-4 | PASS |
| axis top | 205 | 205 | ± 1.0000e-4 | PASS |
| HI redline 160, height fraction | 0.59090909 | 0.59090906 | ± 1.0000e-6 | PASS |
| LO redline unset: not drawn | none | none | exact | PASS |
| LO redline 50 below the axis: not drawn | none | none | exact | PASS |
| HI redline 300 above the axis: not drawn | none | none | exact | PASS |

### ✅ Timing: 200,000 samples at 20 kHz is a 10 s window. A first exceedance at index 150,000 happened (200,000 − 150,000) / 20,000 = 2.5 s ago

_The redline monitor reports when a limit was first crossed, relative to the newest sample._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| window length (s) | 10 | 10 | exact | PASS |
| exceedances (passed through) | 7 | 7 | exact | PASS |
| first exceedance index (passed through) | 150,000 | 150,000 | exact | PASS |
| first exceedance, seconds ago | 2.5 | 2.5 | exact | PASS |

### ✅ 70 channels in one dispatch (more than one 64-thread workgroup): channel k reports mean k

_The second workgroup must cover channels 64 to 69. An indexing slip there would show one channel’s numbers on another channel’s chart._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| mean of each channel (70 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |

### ✅ Hover tooltip: in a 10 s window shown as 1,000 columns, the mouse at the left edge reads column 0, centred 9.995 s ago; at the right edge, column 999, 0.005 s ago

_The tooltip gives the time and value range under the cursor. Column b is centred (1 − (b + ½) / 1000) · 10 s before the newest sample._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| left edge: min (column 0) | 0 | 0 | exact | PASS |
| left edge: max (column 0) | 0.5 | 0.5 | exact | PASS |
| left edge: seconds ago | 9.995 | 9.9950008 | ± 1.0000e-5 | PASS |
| right edge: min (column 999) | 999 | 999 | exact | PASS |
| right edge: seconds ago | 0.005 | 0.0049996381 | ± 1.0000e-5 | PASS |

### ✅ Hover over an empty column (no data yet) reports "no data" rather than a value

_An empty column is stored as min > max. The tooltip must not show the sentinel numbers._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| valid | false | false | exact | PASS |

## 7 · End to end: simulator → GPU pipeline

Subject: `src/hotfire/gpu/engine.ts`

### ✅ In the steady-state burn, the GPU’s 1-second averages of thrust, O/F, Isp and c* match the simulator’s ground truth within 1 %

_The full pipeline on realistic data: the Game Master’s simulation of the example biprop in, then derived values and the windowed reduction._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| window size (samples) | 20,000 | 20,000 | exact | PASS |
| mean thrust (N) | 444.02237 | 444.0809 | ± 1 % | PASS |
| mean O/F | 1.6491228 | 1.649254 | ± 1 % | PASS |
| mean Isp (s) | 299.85219 | 299.89151 | ± 1 % | PASS |
| mean c* (m/s) | 1598.1226 | 1598.131 | ± 1 % | PASS |
| Pc redline exceedances (nominal run) | 0 | 0 | exact | PASS |

> Simulated time 4.000 s; phase "STEADY-STATE BURN". Window = last 1.0 s (3.0 – 4.0 s).

### ✅ An injected hard start pushes chamber pressure over its 160 psia redline, and the GPU flags it

_The anomaly path end to end: simulator spike, then the redline count and first-exceedance index._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| Pc exceedances > 0 | true | 11 samples above 160 psia | — | PASS |
| peak Pc > 160 psia | true | 198.7 psia | — | PASS |
| time of first exceedance (s) | 1.51 | 1.5062 | ± 0.01 | PASS |

### ✅ Holding PULSE MODE (50 ms on, 100 ms off): over 3.0 s, the GPU mean of the valve-command channel is 1/3

_The test-mode drop-down holds the stand in one phase. A 3 s window covers exactly 20 pulse periods, so the duty cycle must come out at 50 / 150 = 1/3._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| phase | PULSE MODE · 50 ms on / 100 ms off · held | PULSE MODE · 50 ms on / 100 ms off · held | exact | PASS |
| valve duty cycle (mean of FV-CMD) | 0.33333333 | 0.33166668 | ± 0.002 | PASS |

### ✅ Holding STEADY-STATE BURN: fuel starvation injected mid-burn trips the O/F redline within 50 ms, then ends after 3 s

_In a held burn the valve never re-opens, so an injected fault has to start straight away. It must also end on its own, or the stand would stay in alarm._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| before injection: O/F exceedances | 0 | 0 | exact | PASS |
| during: O/F exceedances > 0 | true | 19882 samples above 2.1 | — | PASS |
| during: first exceedance within 50 ms of injection | true | 5.4 ms | — | PASS |
| during: mean O/F = 94 / (0.72 · 57) = 2.29 | 2.2904483 | 2.2892678 | ± 0.03 | PASS |
| after 3 s: O/F exceedances (anomaly ended) | 0 | 0 | exact | PASS |
| after: O/F back to nominal 94 / 57 | 1.6491228 | 1.6491126 | ± 1 % | PASS |

## 8 · Game Master faults: simulator → GPU pipeline

Subject: `src/shared/spec/examples/biprop-100lbf/ (simulation, symptoms) · src/gamemaster/sim/spec-sim.ts`

### ✅ Fault timing: armed until the next ignition, ramps in over 1 s, ends after 2 s

_The Game Master can delay a fault, start it at ignition, grow it gradually and end it automatically. This checks those rules on the simulator alone._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| t = 0.4 s: clog state | armed | armed | exact | PASS |
| t = 0.4 s: vibration (0.5 s delay) state | armed | armed | exact | PASS |
| t = 0.6 s: vibration state | active | active | exact | PASS |
| t = 1.6 s: clog state (valve opened at 1.5 s) | active | active | exact | PASS |
| t = 1.6 s: clog active for (s) | 0.1 | 0.1 | ± 0.001 | PASS |
| t = 1.6 s: clog strength = 0.1 s / 1 s ramp | 0.1 | 0.1 | ± 0.001 | PASS |
| t = 3.6 s: clog state | ended | ended | exact | PASS |
| t = 3.6 s: clog lasted (s) | 2 | 2 | ± 0.001 | PASS |
| t = 3.6 s: vibration still active (until cleared) | active | active | exact | PASS |
| after Clear: vibration state | ended | ended | exact | PASS |

### ✅ Sensor open circuit on TC-WALL: the channel pins at full scale (1,400 °C), flat, and every sample is over the 1,000 °C redline

_A burnt-out thermocouple reads full scale. The pipeline must show it as exactly what it is: the top of the calibration range, σ = 0._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| min (°C) | 1,400 | 1,400 | ± 0.01 | PASS |
| max (°C) | 1,400 | 1,400 | ± 0.01 | PASS |
| σ (°C) | 0 | 0 | ± 0.001 | PASS |
| exceedances = every sample | 20,000 | 20,000 | exact | PASS |

### ✅ Frozen sensor on PC during a burn: σ is exactly 0, while the thrust channel keeps moving

_No real sensor is perfectly flat. σ = 0 on one channel, with live data on the others, is the tell-tale._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC σ (psia) | 0 | 0 | ± 1.0000e-4 | PASS |
| PC max − min (psia) | 0 | 0 | ± 1.0000e-4 | PASS |
| PC frozen near its burn value (psia) | 125 | 125 | ± 3 % | PASS |
| LC-F σ > 1 N (thrust still live) | true | σ = 1.18 N | — | PASS |

### ✅ Sensor drift of +5 psi/s on PT-OX: over seconds 1–2 the mean reads 250 + 5 × 1.5 = 257.5 psia

_The tank sits at 250 psia with the engine off. A linear drift averaged over [1 s, 2 s] adds rate × 1.5 s._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PT-OX mean (psia) | 257.5 | 257.5 | ± 0.05 | PASS |
| PT-OX max − min ≈ 5 psi/s × 1 s | 5 | 6.3456726 | ± 1.5 | PASS |

### ✅ Calibration error of +10 % on FM-OX: the ox flow reads 10 % high, and the GPU’s O/F follows it, while true Pc is unchanged

_A sensor fault fools every derived value that uses it. O/F = FM-OX / FM-FU, so it reads 1.10 × 94 / 57 = 1.814._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FM-OX mean = 1.10 × 94 g/s | 103.4 | 103.40165 | ± 1 % | PASS |
| O/F mean = 1.10 × 94 / 57 | 1.8140351 | 1.8141134 | ± 1 % | PASS |
| PC mean unchanged (psia) | 125 | 124.99018 | ± 1 % | PASS |

### ✅ Ground loop on LC-F (2 % of its 1,200 N span): mean thrust unchanged, σ = 24 N × √(½ + ½·0.35² + 0.4²) = 20.4 N

_The pickup is a 60 Hz sine of amplitude a = 24 N, its 3rd harmonic at 0.35 a, and Gaussian noise of 0.4 a. Their variances add. The 1 s window holds exactly 60 cycles._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| LC-F mean (N), engine off | 0 | 0.10530198 | ± 1 | PASS |
| LC-F σ (N) | 20.382345 | 20.366785 | ± 2 % | PASS |

### ✅ Intermittent connector on TC-THR (10 glitches/s): the GPU envelope catches both rails, but the glitches are under 5 % of samples

_Each glitch lasts 1–20 ms at full scale or zero. The min/max reduction must keep single glitches that a mean would hide._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| max = full scale (°C) | 1,400 | 1,400 | ± 0.01 | PASS |
| min = zero counts (°C) | -50 | -50 | ± 0.01 | PASS |
| 0 < samples over 1,250 °C redline < 5 % | true | 1642 of 40000 | — | PASS |

### ✅ Feed-line ox leak of 12 g/s with the valve shut: FM-OX reads 12 g/s, PT-OX sags 0.8 psi per g/s, P-CELL rises to 0.3 + 7 × 12/151 torr

_The leak is downstream of the flowmeter and upstream of the main valve, so it shows with the engine off: flow with no valve command is the giveaway._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FV-CMD mean (valve shut) | 0 | 0 | ± 1.0000e-6 | PASS |
| FM-OX mean (g/s) | 12 | 11.999201 | ± 0.2 | PASS |
| PT-OX mean = 250 − 0.8 × 12 (psia) | 240.4 | 240.39873 | ± 0.2 | PASS |
| P-CELL mean (torr) | 0.85629139 | 0.85602933 | ± 0.02 | PASS |

### ✅ Fuel leak of 12 g/s at the injector manifold: flowmeters read normal, but Pc and the GPU’s Isp drop by 139/151

_The leak is downstream of the meter, so the chamber gets 139 of the 151 g/s the meters report. Pc ∝ chamber flow, and Isp = F / (metered ṁ · g0) drops with it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FM-FU mean, normal (g/s) | 57 | 56.993629 | ± 1 % | PASS |
| PC mean = 125 × 139/151 (psia) | 115.06623 | 115.05339 | ± 1 % | PASS |
| Isp mean = nominal × 139/151 (s) | 276.02288 | 276.04684 | ± 1.5 % | PASS |

### ✅ A 30 % fuel clog: at the filter the injector pressure falls; at the injector orifices it rises toward tank pressure

_Pressure drop across each restriction ∝ flow². Filter clog: PINJ-FU = Pc + 31·r². Injector clog: PINJ-FU = PT-FU − 87·r², where r = FM-FU / 57 and 31 and 87 psi are the injector and feed-line drops at nominal flow._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| filter: FM-FU ≈ 70 % of 57 g/s | 39.9 | 39.993202 | ± 2 % | PASS |
| filter: PINJ-FU = PC + 31·r² (psia) | 126.43914 | 126.44375 | ± 1 | PASS |
| injector: PINJ-FU = PT-FU − 87·r² (psia) | 200.72244 | 200.72925 | ± 1 | PASS |
| filter clog: PINJ-FU below its nominal 156 psia | true | 126.4 psia | — | PASS |
| injector clog: PINJ-FU above its nominal 156 psia | true | 200.7 psia | — | PASS |
| both: O/F over its 2.1 redline | true | 2.358 / 2.358 | — | PASS |

### ✅ Cavitation (ox, 80 %): ox flow drops 8–16 % and turns ragged (σ × 4 or more), and the accelerometer σ at least doubles

_Bubbles choke and modulate the flow and their collapse adds broadband crackle near 5.5 kHz. The checks compare the same burn before and after the fault._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FM-OX mean down 8–16 % | true | 11.8 % | — | PASS |
| FM-OX σ ≥ 4 × before | true | 0.58 → 3.07 g/s | — | PASS |
| ACC-X σ ≥ 2 × before | true | 1.68 → 5.11 g | — | PASS |

### ✅ Helium ingestion, bubbly (ox, 20 % gas): the flowmeter reads about normal while Pc, c* and Isp fall, O/F looks normal, and P-CELL does not rise

_Gas takes 20 % of the line’s volume, so only 80 % as much liquid oxidiser flows. The turbine meter measures volume, so it reads liquid ÷ 0.8 × (1 + 0.6 · 0.2²) ≈ nominal. Expected values use the √ΔP flow law with the tank pressures the GPU measured._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FM-OX reads liquid ÷ 0.8 × 1.024 (g/s), about nominal | 96.603225 | 96.666618 | ± 1.5 % | PASS |
| FM-FU unchanged (g/s) | 57.146428 | 57.148014 | ± 1 % | PASS |
| Pc = 125 × liquid flow / 151 (psia) | 109.78286 | 109.78929 | ± 1 % | PASS |
| c* from metered flow (m/s) | 1378.4703 | 1378.1161 | ± 2 % | PASS |
| c* at least 8 % below nominal | true | 1378 vs 1598 m/s nominal | — | PASS |
| Isp at least 8 % below nominal | true | 258.5 vs 299.9 s nominal | — | PASS |
| O/F looks normal: within 4 % of 1.649 and no redline | true | 1.692, 0 over redline | — | PASS |
| Pc σ ≥ 1.6 × before (low-frequency roughness) | true | 1.19 → 2.15 psi | — | PASS |
| P-CELL = 0.3 + 7 × liquid flow fraction (torr): lower, not higher | 6.4478403 | 6.481544 | ± 0.15 | PASS |
| P-CELL below the normal burn (a manifold leak would raise it) | true | 6.99 → 6.48 torr | — | PASS |

> liquid ox = 94 × 0.8 × √((243.85 − 125)/118) = 75.47 g/s; fuel = 57.15 g/s; Pc = 125 × 132.62 / 151.

### ✅ Helium ingestion, gas slugs (ox, 3 per s): brief Pc dropouts toward 125 · (0.15 · 94 + 57) / 151 = 58.8 psia, with flowmeter over-speed spikes

_A slug is 85 % gas for 20–60 ms. Oxidiser flow falls to 15 % while it passes, and the meter, which reads liquid ÷ 0.15 × (1 + 0.6 · 0.85²), spikes to about 1.43 × nominal._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| before: Pc never below 115 psia | true | min 120.0 psia | — | PASS |
| with slugs: Pc dips below 80 psia | true | min 57.2 psia | — | PASS |
| with slugs: Pc mean still above 110 psia (the dropouts are brief) | true | mean 117.2 psia | — | PASS |
| with slugs: FM-OX spikes above 120 g/s (1.43 × 94 = 134.7) | true | max 138.5 g/s | — | PASS |

### ✅ Ox regulator fails open (+60 psi): PT-OX crosses its 300 psia redline and ox flow follows 94 · √((PT-OX − 125) / 118)

_The flow law ties the two channels: with Pc at 125 psia, a normal firing has 118 psi across the ox side._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PT-OX over 300 psia redline | true | mean 302.0 psia | — | PASS |
| FM-OX = 94 · √((PT-OX − 125)/118) (g/s) | 115.13566 | 115.14458 | ± 1 % | PASS |
| FM-FU unchanged (g/s) | 57 | 56.831425 | ± 1 % | PASS |

### ✅ Main valve fails to close (stuck 30 % open): after cutoff FV-CMD is 0, yet flow and Pc continue at 30 %

_FV-CMD records the command, not the valve position. Flow = 30 % × nominal × the √ΔP law, and Pc = 125 × total flow / 151._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FV-CMD mean (commanded shut) | 0 | 0 | ± 1.0000e-6 | PASS |
| FM-OX = 0.30 · 94 · √((PT-OX − 125)/118) | 28.77503 | 28.773642 | ± 1.5 % | PASS |
| PC = 125 × (FM-OX + FM-FU) / 151 | 38.180815 | 38.181931 | ± 1.5 % | PASS |

### ✅ Chugging at 180 Hz, 15 % of Pc: Pc σ = 0.15 × 125 / √2 = 13.3 psia

_A sine of amplitude A has σ = A / √2. The 1 s window holds exactly 180 cycles; normal roughness adds about 1 psia in quadrature._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC σ (psia) | 13.258252 | 13.232292 | ± 3 % | PASS |
| PC mean unchanged (psia) | 125 | 125.00014 | ± 1 % | PASS |

### ✅ Acoustic instability at 6,200 Hz: the GPU FFT peak lands within one bin of 6,200 Hz, the accelerometer trips ±25 g, and the wall overheats

_One FFT bin is 20,000 / 4,096 = 4.88 Hz. The 20 % mode adds 32 g of vibration and 300 °C of wall heating._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FFT peak (Hz) | 6,200 | 6201.1719 | ± 4.8828125 | PASS |
| ACC-X over its ±25 g redline | true | 8499 samples | — | PASS |
| TC-WALL over its 1,000 °C redline | true | max 1202 °C | — | PASS |

### ✅ Ignition failure: flows are normal, but Pc is 7 % of nominal (8.75 psia), the wall stays cold and Isp collapses to 7 %

_Unburnt propellant only cold-flows through the throat, so Pc and thrust fall by the same factor while the metered flow does not._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FM-OX normal (g/s) | 94 | 94.006592 | ± 1 % | PASS |
| PC = 0.07 × 125 (psia) | 8.75 | 8.7501526 | ± 2 % | PASS |
| TC-WALL (°C) | 20 | 20.002106 | ± 2 | PASS |
| Isp = 0.07 × nominal (s) | 20.989653 | 20.989731 | ± 3 % | PASS |

### ✅ Throat erosion of 4 %/s: after 2–3 s of firing Pc = 125 / 1.10 psia, but thrust stays at nominal

_F = Cf·Pc·At. The throat area grows from 8 % to 12 % over the window (10 % on average); Pc falls in proportion, so the product, the thrust, does not change._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC = 125 / 1.10 (psia) | 113.63636 | 113.66589 | ± 1 % | PASS |
| LC-F = nominal thrust (N) | 444.02237 | 444.09186 | ± 1 % | PASS |
| c* (design throat area) falls with Pc (m/s) | 1452.8387 | 1453.2284 | ± 1.5 % | PASS |

### ✅ Mysterious 781.25 Hz, 6 g tone with the engine off: the GPU FFT peak is 781.25 Hz at 6.00 g

_781.25 Hz is exactly bin 160 (160 × 20,000 / 4,096), so the Hann-windowed amplitude has no scalloping loss and must equal the injected 6 g._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| FFT peak (Hz) | 781.25 | 781.25 | ± 0.001 | PASS |
| FFT peak amplitude (g) | 6 | 6.0007539 | ± 0.06 | PASS |

### ✅ Vacuum pump trip during a burn: P-CELL climbs over 20 torr and thrust = Cf·Pc·At − (P-CELL − normal)·Ae

_Normal cell pressure while firing is 0.3 + 7 × flow/151 torr. Back-pressure above that pushes on the 40 × At nozzle exit._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| P-CELL over its 20 torr redline | true | mean 30.0 torr | — | PASS |
| LC-F (N) | 410.11381 | 410.10999 | ± 1 % | PASS |
| thrust loss > 20 N | true | 33.9 N | — | PASS |

## 9 · Engine schematic: sensor map and flow display

Subject: `src/shared/spec/examples/biprop-100lbf/ (schematic)`

### ✅ Every raw DAQ channel is drawn, on a part that lists it

_An operator clicking a part must see every sensor that sits on it. A channel missing from the drawing, or drawn on a part whose inspector omits it, would hide a reading._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| raw channels with no sensor bubble | none | none | exact | PASS |
| sensor bubbles drawn (ACC-X and ACC-Y share one) | 15 | 15 | exact | PASS |
| bubbles whose part does not list the channel | none | none | exact | PASS |
| bubbles with no live-value label | none | none | exact | PASS |
| DAQ inspector lists all raw channels | 16 | 16 | exact | PASS |

### ✅ Every GPU-derived value has a home part

_O/F, Isp and c* are not sensors; the inspector must still show them where they mean something (chamber, nozzle, GPU)._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| O/F is shown on at least one part | true | chamber, gpu | — | PASS |
| ISP is shown on at least one part | true | nozzle, stand, gpu | — | PASS |
| C* is shown on at least one part | true | chamber, gpu | — | PASS |
| O/F is shown on the chamber | true | PC, TC_WALL, OF, CSTAR | — | PASS |
| Isp is shown on the nozzle | true | TC_THR, PC, LC_F, ISP | — | PASS |

### ✅ Every part is drawn and clickable, and every connection is real

_A part with no shape on the drawing could never be inspected; a connection to a part that does not exist would be a dead link in the inspector._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| parts with no clickable shape | none | none | exact | PASS |
| lines to unknown parts | none | none | exact | PASS |
| parts connected to nothing | none | none | exact | PASS |
| oxidiser path: helium → regulator → tank → feed line → valve → injector → chamber | true | true | — | PASS |
| the valve feeds the injector with ox and fuel | fu, ox | fu, ox | exact | PASS |

### ✅ Every failure mode of the biprop spec can be simulated, and every one shows up at a part

_The inspector tells the operator which failures can start at a part, and the Game Master injects a failure from its mode’s symptom scripts. This checks that the spec has symptoms for every mode in its library, so the drill can produce each failure the operator is told about, and that no part names a failure that does not exist._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| modes with no symptoms (the Game Master cannot inject them) | none | none | exact | PASS |
| failure modes a part names that the library does not have | none | none | exact | PASS |
| failure modes with no part | none | none | exact | PASS |

### ✅ Explanations quote the stand’s design numbers

_The inspector text states set points and pressure drops. If the stand’s design numbers change and the spec’s text does not, the explanation would teach the wrong thing; this test reads the constants from the shared operating point that the simulator is also built on._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| ox regulator set point: “250 psia” | true | found | — | PASS |
| ox regulator droop: “7 psi” | true | found | — | PASS |
| ox tank while firing: “243 psia” | true | found | — | PASS |
| fuel regulator set point: “248 psia” | true | found | — | PASS |
| fuel regulator droop: “5 psi” | true | found | — | PASS |
| fuel tank while firing: “243 psia” | true | found | — | PASS |
| ox feed-line drop: “80 psi” | true | found | — | PASS |
| fuel feed-line drop: “87 psi” | true | found | — | PASS |
| ox nominal flow: “94 g/s” | true | found | — | PASS |
| fuel nominal flow: “57 g/s” | true | found | — | PASS |
| ox injector drop: “38 psi (oxidiser)” | true | found | — | PASS |
| fuel injector drop: “31 psi (fuel)” | true | found | — | PASS |
| leak sag: “0.8 psi” | true | found | — | PASS |
| nominal Pc: “125 psia” | true | found | — | PASS |
| thrust coefficient: “Cf ≈ 1.84” | true | found | — | PASS |
| O/F redline: “redline 2.1” | true | found | — | PASS |
| Pc and wall redlines: “TC-WALL redline: 1000 °C. Pc redline: 160 psia” | true | found | — | PASS |
| throat redline: “TC-THR redline: 1250 °C” | true | found | — | PASS |
| cell redline: “P-CELL redline: 20 torr” | true | found | — | PASS |

### ✅ Flow animation speed is the measured flow as a fraction of nominal

_Line speed is the one number the schematic computes itself. It must be proportional to the GPU-measured flow, stop for a closed line despite sensor noise, and never run away on a bad reading._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| nominal ox flow (94 g/s) → 1 | 1 | 1 | ± 1.0000e-12 | PASS |
| half fuel flow (28.5 g/s) → 0.5 | 0.5 | 0.5 | ± 1.0000e-12 | PASS |
| starved fuel, 72 % of nominal (41.04 g/s) → 0.72 | 0.72 | 0.72 | ± 1.0000e-12 | PASS |
| 4 % of nominal (3.76 g/s) still moves → 0.04 | 0.04 | 0.04 | ± 1.0000e-12 | PASS |
| noise on a closed line (2.0 g/s, 2.1 %) → 0 | 0 | 0 | exact | PASS |
| negative reading (−0.6 g/s) → 0 | 0 | 0 | exact | PASS |
| open-circuit sensor at full scale (200 g/s) → capped at 1.5 | 1.5 | 1.5 | exact | PASS |
| NaN → 0 | 0 | 0 | exact | PASS |
| +∞ → 0 | 0 | 0 | exact | PASS |
| the spec’s oxNominal constant is the stand’s nominal ox flow | 94 | 94 | exact | PASS |
| the spec’s fuNominal constant is the stand’s nominal fuel flow | 57 | 57 | exact | PASS |
| the spec’s pcNominal constant is the stand’s nominal Pc | 125 | 125 | exact | PASS |

### ✅ Every part with a thermocouple glows with its heat, relative to its own expected range

_The orange glow tells the operator how hot a part is for that part, at a glance. Every part with a temperature sensor on it must have one, driven by that sensor. The engine glows from room temperature (dark) to its redline (full), so a full glow means a part is at its limit; a feed line's thermocouple bubble glows across the propellant temperature band, leaving the pipe its propellant colour._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| temperature sensors on the drawing | TC-OXF on feed-ox, TC-FUF on feed-fu, TC-WALL on chamber, TC-THR on nozzle | TC-OXF on feed-ox, TC-FUF on feed-fu, TC-WALL on chamber, TC-THR on nozzle | exact | PASS |
| of those, parts with no glow driven by their sensor | none | none | exact | PASS |
| glows missing from the drawing | none | none | exact | PASS |
| a feed line's heat shows on its thermocouple's bubble, not the pipe | TC-OXF on feed-ox, TC-FUF on feed-fu | TC-OXF on feed-ox, TC-FUF on feed-fu | exact | PASS |
| each heat fill is drawn inside its own sensor bubble | true | true | — | PASS |
| chamber range: room temperature to the TC-WALL redline | TC-WALL 20–1000 °C | TC-WALL 20–1000 °C | exact | PASS |
| nozzle range: room temperature to the TC-THR redline | TC-THR 20–1250 °C | TC-THR 20–1250 °C | exact | PASS |
| ox feed range: the propellant band | 10–30 °C | 10–30 °C | exact | PASS |
| fuel feed range: the propellant band | 10–30 °C | 10–30 °C | exact | PASS |
| chamber at room temperature, 20 °C → dark | 0 | 0 | exact | PASS |
| chamber wall in a steady burn, 960 °C → 0.85 × 940/980 = 0.8153 | 0.81530612 | 0.81530612 | ± 1.0000e-12 | PASS |
| chamber wall at its 1000 °C redline → full, 0.85 | 0.85 | 0.85 | exact | PASS |
| chamber wall past its redline, 1200 °C → still 0.85 | 0.85 | 0.85 | exact | PASS |
| feed line at 21 °C (idle) → 0.85 × 11/20 = 0.4675 | 0.4675 | 0.4675 | ± 1.0000e-12 | PASS |
| feed line at 19.4 °C (flowing) → 0.85 × 9.4/20 = 0.3995 | 0.3995 | 0.3995 | ± 1.0000e-12 | PASS |
| feed line at 10 °C → dark | 0 | 0 | exact | PASS |
| feed line at 35 °C → full, 0.85 | 0.85 | 0.85 | exact | PASS |
| the same 21 °C on the chamber wall → 0.85 × 1/980 = 0.00087, effectively dark | 8.6735e-4 | 8.6735e-4 | ± 1.0000e-12 | PASS |
| NaN (channel missing) → dark | 0 | 0 | exact | PASS |
| a range with no width → dark, not a division by zero | 0 | 0 | exact | PASS |

## 10 · Data ingest API: formats, streams and the HotFire / Game Master boundary

Subject: `src/hotfire/ingest/*.ts`

### ✅ CSV with a header and a time column: each column lands on its channel, and the sample rate comes from the time column

_CSV is the format most test software can export. HotFire must place every value on the right channel and work out the rate (3 rows 50 µs apart = 20 kHz) without being told._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| errors | none | none | exact | PASS |
| sample rate (Hz) | 20,000 | 20,000 | exact | PASS |
| channels matched | PC, PINJ-OX, FM-FU | PC, PINJ-OX, FM-FU | exact | PASS |
| channels the file does not have | 13 | 13 | exact | PASS |
| samples per channel | 3 | 3 | exact | PASS |
| PC (psia) | [125, 125.5, 126] | [125, 125.5, 126] | exact | PASS |
| PINJ-OX (psia) | [163, 163.5, 164] | [163, 163.5, 164] | exact | PASS |
| FM-FU (g/s) on channel 6, not column 3 | [57, 57.5, 58] | [57, 57.5, 58] | exact | PASS |
| an absent channel (PT-OX) reads 0, and HotFire shows it as "no data" | [0, 0, 0] | [0, 0, 0] | exact | PASS |
| units (CSV default) | eu | eu | exact | PASS |

### ✅ Channel names are matched however they are written, and O/F, Isp, c* and unknown names are ignored

_Sources name columns in their own style. A near-miss must still land on the right channel, and a value for a quantity the GPU derives must not be mistaken for a measurement._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| "PC" | PC | PC | exact | PASS |
| "pc" | PC | PC | exact | PASS |
| "Chamber pressure" | PC | PC | exact | PASS |
| "PC [psia]" | PC | PC | exact | PASS |
| "PC (psia)" | PC | PC | exact | PASS |
| "PINJ-OX" | PINJ-OX | PINJ-OX | exact | PASS |
| "PINJ_OX" | PINJ-OX | PINJ-OX | exact | PASS |
| "pinj ox" | PINJ-OX | PINJ-OX | exact | PASS |
| "Ox injector pressure" | PINJ-OX | PINJ-OX | exact | PASS |
| "PTANK_OX" (the code name) | PT-OX | PT-OX | exact | PASS |
| "MDOT_FU" (the code name) | FM-FU | FM-FU | exact | PASS |
| "VALVE" (the code name) | FV-CMD | FV-CMD | exact | PASS |
| "t" | time | time | exact | PASS |
| "time" | time | time | exact | PASS |
| "Time (s)" | time | time | exact | PASS |
| "timestamp" | time | time | exact | PASS |
| "O/F" | derived | derived | exact | PASS |
| "ISP" | derived | derived | exact | PASS |
| "C*" | derived | derived | exact | PASS |
| "PC2" | unknown | unknown | exact | PASS |

### ✅ An empty or non-numeric value holds the channel’s previous value: no NaN ever reaches the GPU

_One NaN in a window turns every mean, σ and redline check on that channel into NaN. Gaps must be filled, and counted so the operator can see it happened._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC: 125, empty, "n/a", 126 | [125, 125, 125, 126] | [125, 125, 125, 126] | exact | PASS |
| PT-OX: 250, 251, 252, empty | [250, 251, 252, 252] | [250, 251, 252, 252] | exact | PASS |
| values replaced | 3 | 3 | exact | PASS |
| every value is finite | true | checked 8 values | — | PASS |

### ✅ Tab and semicolon delimiters are found from the header; quoted names keep their commas; comment lines set rate, units and source

_Spreadsheets export TSV and, in many locales, semicolon-separated files. Metadata in comments lets a plain text file describe itself._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| TSV: PC | [120, 121] | [120, 121] | exact | PASS |
| semicolons with quoted names: PC | [125] | [125] | exact | PASS |
| semicolons with quoted names: thrust | [444] | [444] | exact | PASS |
| "# sample_rate = 1000 Hz" | 1,000 | 1,000 | exact | PASS |
| "# units = counts" | counts | counts | exact | PASS |
| "# source = Stand 3 DAQ" | Stand 3 DAQ | Stand 3 DAQ | exact | PASS |

### ✅ JSON columns, JSON records, NDJSON lines and JSON rows carrying the same numbers give the same samples

_Each JSON shape suits a different sender (a batch export, a database query, a log line per sample, a compact array). All must mean the same thing._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| document with columns | [125, 125.5, 126] | [125, 125.5, 126] | exact | PASS |
| document with records | [125, 125.5, 126] | [125, 125.5, 126] | exact | PASS |
| NDJSON records (rate from t) | 1,000 | 1,000 | exact | PASS |
| NDJSON records | [125, 125.5, 126] | [125, 125.5, 126] | exact | PASS |
| document with rows in a declared channel order | [125, 125.5, 126] | [125, 125.5, 126] | exact | PASS |

### ✅ Binary: interleaved float32 and planar uint16 holding the same numbers decode to the same samples; a short payload is refused

_Binary frames are how a real DAQ sends 320,000 samples/s without text overhead. Byte order is little-endian on every host, both layouts must agree, and a payload that does not fill whole samples is an error, not garbage._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| interleaved float32 | [0, 1, 10, 11, 20, 21] | [0, 1, 10, 11, 20, 21] | exact | PASS |
| planar uint16 | [0, 1, 10, 11, 20, 21] | [0, 1, 10, 11, 20, 21] | exact | PASS |
| int16 bytes FE FF 00 80 | [-2, -32768] | [-2, -32768] | exact | PASS |
| 5 values for 3 channels | 5 values do not divide into 3 channels | 5 values do not divide into 3 channels | exact | PASS |

### ✅ WAV: float32 and 16-bit PCM files give their sample rate, channel count and values

_WAV is the most widely supported multichannel binary format, and it describes itself. The files here are built byte by byte in the test._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| float32: sample rate | 48,000 | 48,000 | exact | PASS |
| float32: channels | 2 | 2 | exact | PASS |
| float32: encoding | float32 | float32 | exact | PASS |
| float32: channel 0 | [125, 125.5] | [125, 125.5] | exact | PASS |
| float32: channel 1 | [250, 251] | [250, 251] | exact | PASS |
| PCM16: encoding | pcm16 | pcm16 | exact | PASS |
| PCM16: values (stored integers) | [-32768, 0, 32767] | [-32768, 0, 32767] | exact | PASS |

### ✅ Every recording format the Game Master writes reads back in HotFire as the same data

_The Game Master’s downloads are the worked examples of each format in docs/API.md. Writing with one side and reading with the other checks that the two agree on the format, and not only with themselves._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| CSV: errors | none | none | exact | PASS |
| CSV: sample rate | 20,000 | 20,000 | exact | PASS |
| CSV: samples | 50 | 50 | exact | PASS |
| CSV: all 16 channels within 1e-5 relative (the text formats keep the sensor's decimals + 3) | true | worst 4.92e-6 | — | PASS |
| TSV: errors | none | none | exact | PASS |
| TSV: sample rate | 20,000 | 20,000 | exact | PASS |
| TSV: samples | 50 | 50 | exact | PASS |
| TSV: all 16 channels within 1e-5 relative (the text formats keep the sensor's decimals + 3) | true | worst 4.92e-6 | — | PASS |
| NDJSON (JSON Lines): errors | none | none | exact | PASS |
| NDJSON (JSON Lines): sample rate | 20,000 | 20,000 | exact | PASS |
| NDJSON (JSON Lines): samples | 50 | 50 | exact | PASS |
| NDJSON (JSON Lines): all 16 channels within 1e-5 relative (the text formats keep the sensor's decimals + 3) | true | worst 4.92e-6 | — | PASS |
| JSON (columns): errors | none | none | exact | PASS |
| JSON (columns): sample rate | 20,000 | 20,000 | exact | PASS |
| JSON (columns): samples | 50 | 50 | exact | PASS |
| JSON (columns): all 16 channels within 1e-5 relative (the text formats keep the sensor's decimals + 3) | true | worst 4.92e-6 | — | PASS |
| WAV (float32): errors | none | none | exact | PASS |
| WAV (float32): sample rate | 20,000 | 20,000 | exact | PASS |
| WAV (float32): samples | 50 | 50 | exact | PASS |
| WAV (float32): all 16 channels within 1e-5 relative (the text formats keep the sensor's decimals + 3) | true | worst 0.00e+0 | — | PASS |
| CSV in ADC counts: units | counts | counts | exact | PASS |
| CSV in ADC counts: PC counts, exactly its calibration inverted | [27403, 27473, 27118] | [27403, 27473, 27118] | exact | PASS |

### ✅ Stream rules: a repeated announcement changes nothing, a new stream takes over, and bad fields are refused with a message naming them

_Several sources may be open at once. The viewer must show exactly one, switch cleanly, and explain anything it refuses._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| after re-announcing A: still showing | a | a | exact | PASS |
| after re-announcing A: samples kept | 3 | 3 | exact | PASS |
| after B announces: showing | b | b | exact | PASS |
| after B announces: A’s samples cleared | 0 | 0 | exact | PASS |
| samples from A while showing B: queued | 0 | 0 | exact | PASS |
| samples from A while showing B: counted as ignored | 1 | 1 | exact | PASS |
| unknown stream | samples for unknown stream "zz"; send a "stream" message first | samples for unknown stream "zz"; send a "stream" message first | exact | PASS |
| sampleRate 0 | sampleRate must be between 1 and 1,000,000 Hz, got 0 | sampleRate must be between 1 and 1,000,000 Hz, got 0 | exact | PASS |
| units "volts" | units must be "eu" or "counts", got "volts" | units must be "eu" or "counts", got "volts" | exact | PASS |
| dtype "int8" | dtype must be one of float32, float64, int16, uint16, int32, uint32, got "int8" | dtype must be one of float32, float64, int16, uint16, int32, uint32, got "int8" | exact | PASS |
| still showing after the refusals | b | b | exact | PASS |

### ✅ Pacing: a live stream delivers everything that has arrived; a recording plays at its sample rate; over the live limit the oldest samples are dropped and counted

_Live data should appear as soon as it arrives, but a 14 s file should take 14 s to play, not one frame. If the viewer falls far behind a live source, it must say how much it dropped._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| live, 700 waiting, frame of 16 ms: samples to take | 700 | 700 | exact | PASS |
| live, 700 waiting, per-frame cap 500 | 500 | 500 | exact | PASS |
| replay at 1 kHz, frames of 16, 16, 16.5 and 17 ms: samples per frame | [16, 16, 16, 17] | [16, 16, 16, 17] | exact | PASS |
| replay: 65.5 ms of frames → samples taken (the 0.5 left over is carried to the next frame) | 65 | 65 | exact | PASS |
| live limit 1,000, 1,500 arrive: waiting | 1,000 | 1,000 | exact | PASS |
| live limit 1,000, 1,500 arrive: dropped | 500 | 500 | exact | PASS |
| the oldest were dropped: first value kept | 500 | 500 | exact | PASS |

### ✅ On the GPU: engineering units arrive unchanged, and ADC counts are calibrated with the stand’s own polynomials

_A third party usually sends engineering units, the Game Master sends counts. The GPU must apply the stand’s calibration to counts only, and derive O/F from either._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| EU: mean PC (psia) | 125 | 125 | ± 1.0000e-4 | PASS |
| EU: O/F = 94 / 57, derived on the GPU | 1.6491228 | 1.6491228 | ± 1.0000e-6 | PASS |
| counts: PC at 32,768 counts = 300 · 32768 / 65535 psia | 150.00229 | 150.00229 | ± 0.001 | PASS |
| counts: TC-WALL at 40,000 counts (quadratic calibration), °C | 800.5393 | 800.53931 | ± 0.002 | PASS |

### ✅ The Game Master’s live format (float32 engineering units, planar, columns by sensor id) gives HotFire exactly the samples the simulation made

_This is the path the drill uses: the simulation in the Game Master’s worker → BroadcastChannel → HotFire’s hub → GPU. The values are float32 both ends, so nothing may change on the way._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| errors | none | none | exact | PASS |
| units | eu | eu | exact | PASS |
| samples per channel | 1,000 | 1,000 | exact | PASS |
| values that differ from the simulator’s (of 16,000) | 0 | 0 | exact | PASS |

### ✅ The same stream by two routes is taken once: it belongs to the transport that announced it, until that one goes quiet

_With a relay server, a HotFire tab can hear the Game Master twice: directly on the BroadcastChannel and through the relay. Taking both copies would double every sample. If the owning route goes quiet (the relay stops), the other must take over so the run goes on._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| errors | none | none | exact | PASS |
| owner | BroadcastChannel | BroadcastChannel | exact | PASS |
| samples taken (3 blocks of 2, not 6 blocks) | 6 | 6 | exact | PASS |
| PC | [1, 1, 2, 2, 3, 3] | [1, 1, 2, 2, 3, 3] | exact | PASS |
| copies ignored (the re-announcement, 3 blocks, the status) | 5 | 5 | exact | PASS |
| status from the other route ignored | none | none | exact | PASS |
| owner after 2.5 s of quiet | WebSocket ws://relay/v1/live | WebSocket ws://relay/v1/live | exact | PASS |
| same stream, not a new one | true | gm-twice | — | PASS |
| samples after the takeover | [4, 4] | [4, 4] | exact | PASS |
| an end from the old route does not end it | none | none | exact | PASS |

### ✅ HotFire, the Game Master and the backend server never import each other: they meet only in src/shared/

_HotFire must work with any data source, the Game Master must be replaceable by a real DAQ, and the relay must pass on any source. This reads every import line of the three, so the separation cannot erode unnoticed._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| files found | true | 87 | — | PASS |
| imports that cross between HotFire, the Game Master and the relay (shared may import only shared) | none | none | exact | PASS |

> Read 87 files (47 HotFire, 12 Game Master, 9 backend server, 19 shared) and 280 relative imports.

## 11 · Timeline: the whole run as block summaries, and scrubbing back through it

Subject: `src/hotfire/gpu/shaders/history.wgsl`

### ✅ Every 256 samples (12.8 ms at 20 kHz) become one block summary holding exactly their count, mean, variance, min, max and redline exceedances

_The timeline can only show the past if the summaries are right. Each block is checked against a float64 reference over the same 256 samples._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| block size at 20 kHz (samples) | 256 | 256 | exact | PASS |
| complete blocks (the last 100 samples wait for the 51st) | 50 | 50 | exact | PASS |
| PC: samples per block (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: block mean (50 values) | CPU float64 reference | worst error 1.7881e-7 at [30] | ± 1.0000e-4 | PASS |
| PC: block variance (50 values) | CPU float64 reference | worst error 2.7669e-7 at [0] | ± 2.0000e-4 | PASS |
| PC: block min (exact) (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: block max (exact) (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: redline exceedances per block (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: first exceedance in each block (−1 = none) (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: samples per block (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: block mean (50 values) | CPU float64 reference | worst error 0 at [0] | ± 1.0000e-4 | PASS |
| PT-OX: block variance (50 values) | CPU float64 reference | worst error 3.8949e-10 at [19] | ± 2.0000e-4 | PASS |
| PT-OX: block min (exact) (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: block max (exact) (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: redline exceedances per block (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: first exceedance in each block (−1 = none) (50 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |

> The test data crosses the 160 psia Pc redline 0 times in 12,900 samples, spread over several blocks.

### ✅ Scrubbing back to a moment still in the ring gives exactly the numbers the screen showed live at that moment

_An operator who goes back to look at something must see what was on screen then, not an approximation of it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| view: the window came from full-rate samples | true | true | exact | PASS |
| view: not live | false | false | exact | PASS |
| PC mean, then vs. now | 151.98474 | 151.98474 | exact | PASS |
| PC σ, then vs. now | 4.3730903 | 4.3730903 | exact | PASS |
| PC min, then vs. now | 144.50233 | 144.50233 | exact | PASS |
| PC max, then vs. now | 159.48154 | 159.48154 | exact | PASS |
| PC exceedances, then vs. now | 0 | 0 | exact | PASS |
| PC "now" (last 50 ms), then vs. now | 156.26436 | 156.26436 | exact | PASS |
| PT-OX mean, then vs. now | 249.99998 | 249.99998 | exact | PASS |
| PT-OX σ, then vs. now | 0.058037233 | 0.058037233 | exact | PASS |
| PT-OX min, then vs. now | 249.90001 | 249.90001 | exact | PASS |
| PT-OX max, then vs. now | 250.09999 | 250.09999 | exact | PASS |
| PT-OX exceedances, then vs. now | 0 | 0 | exact | PASS |
| PT-OX "now" (last 50 ms), then vs. now | 249.99612 | 249.99612 | exact | PASS |
| Pc first exceedance (window index), then vs. now | none | none | exact | PASS |

> Live at 2.0 s (40,000 samples), then 1.0 s more data, then the playhead moved back to 2.0 s. Window = 1.0 s.

### ✅ After the samples have left the ring, the same window rebuilt from history blocks matches the full-rate numbers on all 19 channels, through a hard start

_Two engines get the same simulated run with a hard start. One still holds the window at full rate; the other has only the block summaries left. Their statistics must agree._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| full engine: from full-rate samples | true | true | exact | PASS |
| small engine: from history blocks | false | false | exact | PASS |
| small engine: spectrum still offered (it needs only the 4,096 samples before the playhead, which are in the ring) | true | true | exact | PASS |
| channels whose window size differs | 0 | 0 | exact | PASS |
| worst mean difference ≤ 1·10⁻⁵ (relative) | true | 1.11e-7 (TC-WALL) | — | PASS |
| worst σ difference ≤ 1·10⁻³ (relative) | true | 1.61e-7 | — | PASS |
| channels whose min or max differs | 0 | 0 | exact | PASS |
| channels whose exceedance count differs | 0 | 0 | exact | PASS |
| channels whose first exceedance differs | 0 | 0 | exact | PASS |
| the hard start is in the window (Pc over redline) | true | 11 samples, peak 199.3 psia | — | PASS |

> Full engine: ring holds all 60,000 samples. Small engine: ring holds the last 16,384 (from sample 43,616), so the window is rebuilt from blocks.

### ✅ When the store fills, neighbouring blocks merge in pairs: after two merges each block holds 1,024 samples and still equals the float64 statistics of those samples

_This is what lets the timeline keep the whole run, however long: the history gets coarser instead of being cut off. The merge uses the same exact Chan formula as the window reduction._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| compactions | 2 | 2 | exact | PASS |
| block size (samples) | 1,024 | 1,024 | exact | PASS |
| complete blocks | 39 | 39 | exact | PASS |
| PC: samples per block (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: block mean (39 values) | CPU float64 reference | worst error 4.6194e-7 at [35] | ± 1.0000e-4 | PASS |
| PC: block variance (39 values) | CPU float64 reference | worst error 1.1741e-6 at [14] | ± 2.0000e-4 | PASS |
| PC: block min (exact) (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: block max (exact) (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: redline exceedances per block (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PC: first exceedance in each block (−1 = none) (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: samples per block (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: block mean (39 values) | CPU float64 reference | worst error 0 at [0] | ± 1.0000e-4 | PASS |
| PT-OX: block variance (39 values) | CPU float64 reference | worst error 3.2226e-10 at [6] | ± 2.0000e-4 | PASS |
| PT-OX: block min (exact) (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: block max (exact) (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: redline exceedances per block (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |
| PT-OX: first exceedance in each block (−1 = none) (39 values) | CPU float64 reference | worst error 0 at [0] | ± 0 | PASS |

### ✅ A single 50 µs spike from long ago still shows in the strip chart and the redline count when the playhead goes back to it

_Old windows are drawn from block min/max, which keep every extreme, so a one-sample event is never averaged away, even after the store has merged blocks._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| window rebuilt from history blocks | false | false | exact | PASS |
| Pc max in the spike’s column | 175 | 175 | exact | PASS |
| Pc max in every other column | 140 | 140 | exact | PASS |
| Pc redline exceedances in the window | 1 | 1 | exact | PASS |
| Pc first exceedance (window index = sample index here) | 3,000 | 3,000 | exact | PASS |
| for contrast: one sample per column would miss it | true | max of every 2048th sample = 140 | — | PASS |

> After two merges, blocks hold 1024 samples. The spike at sample 3,000 left the ring long ago (it now starts at 7,232); it is in block 2, column 1.

### ✅ The readout says where its numbers came from: live or at the playhead, full rate or blocks, with or without a spectrum

_The screen has to say so when it is showing the past, or when an old window is at block resolution and has no spectrum. Block size follows the sample rate so a block lasts about 10–20 ms._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| block size at 20 kHz | 256 | 256 | exact | PASS |
| block size at 1 kHz | 8 | 8 | exact | PASS |
| block size at 100 Hz | 1 | 1 | exact | PASS |
| live: ends at the newest sample | 60,000 | 60,000 | exact | PASS |
| live: flags | true / true / true | true / true / true | exact | PASS |
| 0.5 s back (in the ring): live / full rate / spectrum | false / true / true | false / true / true | exact | PASS |
| 2 s back (left the ring): live / full rate / spectrum | false / false / false | false / false / false | exact | PASS |
| 2 s back: window size = whole blocks covering 4,000 samples (16 × 256) | 4,096 | 4,096 | exact | PASS |
| a playhead past the newest sample is held at it | 60,000 | 60,000 | exact | PASS |

## 12 · Game Master operator console

Subject: `src/gamemaster/sim/console.ts · src/gamemaster/sim/spec-sim.ts`

### ✅ ARM is refused until every permissive is met, and the plumbing locks while armed

_An operator must not be able to arm a stand that is not ready. The console lists what is missing, refuses, and once armed it will not move a valve._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state after taking control | safe | safe | exact | PASS |
| state after ARM with key off and cell not cleared | safe | safe | exact | PASS |
| refusal names both missing permissives | true | Refused: ARM. Permissives not met: Arm key switch ON; Test cell clear of personnel. | — | PASS |
| state after ARM with no HotFire viewer recording | safe | safe | exact | PASS |
| refusal names the DAQ | true | Refused: ARM. Permissives not met: DAQ recording. | — | PASS |
| state after ARM with every permissive met | armed | armed | exact | PASS |
| ox vent after an OPEN command while armed | false | false | exact | PASS |
| refusal says valves are locked out | true | Refused: valves are locked out while the stand is ARMED. | — | PASS |
| state after DISARM | safe | safe | exact | PASS |
| main valve open samples in all of this | 0 | 0 | exact | PASS |

### ✅ Steady burn: the valve opens on the exact sample at T−0, stays open for the loaded 2 s, and HotFire sees a nominal burn

_FIRE starts a 3 s countdown counted in scans: 3 × 4,000 = 12,000 scans (60,000 samples) after FIRE the valve opens, and a 2 s burn is 8,000 open scans, 40,000 samples. The data goes through the GPU pipeline as HotFire would receive it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state after FIRE | countdown | countdown | exact | PASS |
| first open sample − FIRE sample | 60,000 | 60,000 | exact | PASS |
| state 1.5 s into the burn | firing | firing | exact | PASS |
| GPU: PC mean over 0.5–1.5 s of the burn (psia) | 125 | 125.00647 | ± 1 % | PASS |
| GPU: thrust mean (N) | 444.02237 | 444.05951 | ± 2 % | PASS |
| GPU: O/F mean | 1.6491228 | 1.6491978 | ± 1 % | PASS |
| open samples in the whole run = 2 s × 20,000 | 40,000 | 40,000 | exact | PASS |
| valve openings | 1 | 1 | exact | PASS |
| state after the burn | postfire | postfire | exact | PASS |

### ✅ After the burn the controller purges the injector for 3 s, then returns the stand to SAFE

_With the main valve shut and the GN₂ purge open, the injector manifolds read the purge pressure, 35 psia. After POST_PURGE_S the purge closes and they fall back to 0._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state 0.5 s after shutdown | postfire | postfire | exact | PASS |
| purge commanded by the controller | true | true | exact | PASS |
| PINJ-OX mean, 1–2.5 s after shutdown (psia) | 35 | 35.000256 | ± 0.5 | PASS |
| PINJ-FU mean, 1–2.5 s after shutdown (psia) | 35 | 34.99916 | ± 0.5 | PASS |
| state 3.5 s after shutdown | safe | safe | exact | PASS |
| PINJ-OX mean once SAFE, purge closed (psia) | 0 | 0.1194272 | ± 0.5 | PASS |

### ✅ Pulse sequence: 5 pulses of 50 ms every 150 ms

_A pulse train is counted in scans: each pulse 0.050 × 4,000 = 200 scans (1,000 samples) open, each start 0.150 × 4,000 = 600 scans (3,000 samples) after the last._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| valve openings | 5 | 5 | exact | PASS |
| open samples in total = 5 × 1,000 | 5,000 | 5,000 | exact | PASS |
| samples between the first and last opening = 4 × 3,000 | 12,000 | 12,000 | exact | PASS |
| state after the train | postfire | postfire | exact | PASS |

### ✅ Hard start: the Pc redline (160 psia, 0.5 ms) aborts the firing and shuts the valve within milliseconds

_A hard-start fault puts a 140 psi spike on Pc 6 ms after the valve opens. The spike is over within a few milliseconds, so the Pc redline needs only 0.5 ms (two scans) over 160 psia to abort, and the valve closes from the next scan._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state | abort | abort | exact | PASS |
| abort reason is the PC HI redline | true | REDLINE PC > 160 psia: Chamber over-pressure (hard start) (198.6 psia for 0.5 ms) | — | PASS |
| first sample over 160 psia, ms after the valve opened | 6 | 6.2 | ± 1 | PASS |
| samples from the start of the first scan over the limit to the valve shutting = 0.5 ms persistence | 10 | 10 | exact | PASS |
| open samples in total (the 3 s burn was cut short) | 130 | 130 | exact | PASS |
| redline marked as the one that tripped | true | true | exact | PASS |

### ✅ No ignition: the low-Pc redline aborts 0.3 s + 50 ms after the valve opens

_With no light Pc stays near 7 % of nominal. Low Pc is watched only once the valve has been open 0.3 s (start-up is not a failure), and must persist 50 ms: 6,000 + 1,000 = 7,000 open samples, to within a scan._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state | abort | abort | exact | PASS |
| abort reason is the low-PC redline | true | REDLINE PC < 62.5 psia: Chamber pressure low (no light or starvation) (9.2 psia for 50 ms) | — | PASS |
| open samples before the abort | 7,000 | 7,005 | ± 5 | PASS |

### ✅ A burnt-out throat thermocouple aborts a healthy firing after 100 ms, until its redline is inhibited

_The controller only knows what the DAQ reports. TC-THR failed open reads full scale, 1,400 °C, over its 1,250 °C redline: the firing aborts after the 100 ms persistence (2,000 samples, to within a scan). With that redline inhibited the same firing runs to the end._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state | abort | abort | exact | PASS |
| abort reason is the TC-THR redline | true | REDLINE TC-THR > 1250 °C: Throat over-temperature (1400.0 °C for 100 ms) | — | PASS |
| open samples before the abort | 2,000 | 2,000 | ± 5 | PASS |
| state with the redline inhibited | postfire | postfire | exact | PASS |
| open samples in the second firing = the full 1 s | 20,000 | 20,000 | exact | PASS |

### ✅ Venting a tank drops it to atmosphere and blocks ARM; closing the vent lets the regulator refill it at 60 psi/s

_The ox vent blows the tank down toward 14.7 psia with a 1.5 s time constant: after 6 s, 14.7 + (250 − 14.7)·e^−4 = 19.0 psia. The regulator then fills it at its 60 psi/s limit._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PT-OX after 6 s venting (psia) | 19.00967 | 18.999357 | ± 0.5 | PASS |
| state after ARM with the tank vented | safe | safe | exact | PASS |
| refusal names the ox tank and the vent | true | Refused: ARM. Permissives not met: Ox tank at setpoint ±10 psi; Tank vents closed. | — | PASS |
| PT-OX rise from 1 s to 2 s after closing the vent (psi) | 60 | 59.982871 | ± 0.5 | PASS |
| PT-OX once refilled (psia) | 250 | 250.00458 | ± 0.2 | PASS |
| state after ARM with the tank back at setpoint | armed | armed | exact | PASS |

### ✅ HOLD stops the countdown clock; losing a permissive recycles the countdown; ABORT and RESET

_A 2 s hold during a 3 s countdown moves T−0 2 s later. If the DAQ stops recording during a countdown the stand is safed at once. ABORT before T−0 means the valve never opens, and the stand stays in ABORT until RESET._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| clock while held | T−2.0 s | T−2.0 s | exact | PASS |
| first open sample − FIRE sample = (3 s + 2 s hold) × 20,000 | 100,000 | 100,000 | exact | PASS |
| state after the burn and purge | safe | safe | exact | PASS |
| state once the DAQ stops recording mid-countdown | safe | safe | exact | PASS |
| event explains the recycle | true | Permissive lost: DAQ recording (no HotFire viewer is showing the stream). Countdown recycled. | — | PASS |
| open samples since the first of these countdowns | 0 | 0 | exact | PASS |
| state 4 s after ABORT | abort | abort | exact | PASS |
| ARM refused while in ABORT | abort | abort | exact | PASS |
| state after RESET | safe | safe | exact | PASS |

## 13 · Stand discretes: arm state and valves, sample by sample

Subject: `src/hotfire/ingest/sample-queue.ts · hub.ts · stand-log.ts · src/gamemaster/stream-chunks.ts`

### ✅ A state change leaves the queue with the sample it applies from, whatever the batch sizes

_Sources batch samples however they like and the frame loop takes them in other sizes. Pushing 1,000 samples, ARMED, 500 samples, FIRING, 2,000 samples, then draining in chunks of 300 must put ARMED on sample 1,000 and FIRING on sample 1,500._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| chunks of 300: state at sample 999 | safe | safe | exact | PASS |
| chunks of 300: state at sample 1,000 | armed | armed | exact | PASS |
| chunks of 300: state at sample 1,499 | armed | armed | exact | PASS |
| chunks of 300: state at sample 1,500 | firing | firing | exact | PASS |
| chunks of 300: FIRING began at | 1,500 | 1,500 | exact | PASS |
| chunks of 1: state at sample 999 | safe | safe | exact | PASS |
| chunks of 1: state at sample 1,000 | armed | armed | exact | PASS |
| chunks of 1: state at sample 1,499 | armed | armed | exact | PASS |
| chunks of 1: state at sample 1,500 | firing | firing | exact | PASS |
| chunks of 1: FIRING began at | 1,500 | 1,500 | exact | PASS |
| chunks of 7: state at sample 999 | safe | safe | exact | PASS |
| chunks of 7: state at sample 1,000 | armed | armed | exact | PASS |
| chunks of 7: state at sample 1,499 | armed | armed | exact | PASS |
| chunks of 7: state at sample 1,500 | firing | firing | exact | PASS |
| chunks of 7: FIRING began at | 1,500 | 1,500 | exact | PASS |
| chunks of 4096: state at sample 999 | safe | safe | exact | PASS |
| chunks of 4096: state at sample 1,000 | armed | armed | exact | PASS |
| chunks of 4096: state at sample 1,499 | armed | armed | exact | PASS |
| chunks of 4096: state at sample 1,500 | firing | firing | exact | PASS |
| chunks of 4096: FIRING began at | 1,500 | 1,500 | exact | PASS |
| samples dropped by the full queue | 600 | 600 | exact | PASS |
| after the drop, ARMED lands on the 200th sample taken (after the 200 kept from before it) | 200 | 200 | exact | PASS |

### ✅ The hub checks state messages, merges partial valve updates, and applies a stream’s state from its first sample shown

_A bad state field is refused with a message naming it. A message naming one valve keeps the others. A stream that reported its state before it was shown starts with that state on sample 0._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| unknown stand state is refused, naming the field | true | state.stand must be one of safe, armed, countdown, firing, postfire, abort, auto or null, got "launch" | — | PASS |
| non-boolean valve is refused, naming the valve | true | state.valves["HV-101"] must be true or false, got "open" | — | PASS |
| stand kept from the first message | safe | safe | exact | PASS |
| HV-101 kept from the first message | true | true | exact | PASS |
| VV-202 updated by the second | true | true | exact | PASS |
| unknown tag XV-999 ignored | false | false | exact | PASS |
| re-shown stream: state on sample 0 | safe | safe | exact | PASS |
| re-shown stream: VV-202 on sample 0 | true | true | exact | PASS |
| a source that never sends state: nothing reported | null | null | exact | PASS |

### ✅ The state log answers "what was the state at this sample" for the timeline

_Changes are kept in sample order; a query before the first one is unknown; several changes before the same sample keep the last; a full log forgets its oldest changes and says so._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| nothing reported yet | false | false | exact | PASS |
| state at sample 100 (the later of two changes there) | countdown | countdown | exact | PASS |
| COUNTDOWN began at (valve changes do not restart it) | 100 | 100 | exact | PASS |
| PG-401 at sample 199 | undefined | undefined | exact | PASS |
| PG-401 at sample 200 | true | true | exact | PASS |
| a full log (3 changes) forgets the oldest | 1 | 1 | exact | PASS |
| state before the first kept change is unknown | null | null | exact | PASS |
| still marked as reported | true | true | exact | PASS |

### ✅ Game Master → hub: ARMED lands on the command’s sample, FIRING on the first open sample, ABORT on the first shut one

_The biprop’s simulation runs a console firing with a hard start, its worker’s splitting turns every 20 ms block into messages, and they go through HotFire’s hub and queue into the state log. The state must change on exactly the samples where FV-CMD changes._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| automatic sequence before the console takes control | auto | auto | exact | PASS |
| state is ABORT after the hard start | abort | abort | exact | PASS |
| ARMED applies from the first sample after the command | 190,000 | 190,000 | exact | PASS |
| … and sample armAt−1 is still SAFE | safe | safe | exact | PASS |
| FIRING begins on the first open FV-CMD sample | 250,000 | 250,000 | exact | PASS |
| state on that sample | firing | firing | exact | PASS |
| state on the last open sample | firing | firing | exact | PASS |
| ABORT begins on the first shut FV-CMD sample | 250,130 | 250,130 | exact | PASS |
| PG-401 (purge) open from the abort | true | true | exact | PASS |
| PG-401 closed on the sample before | false | false | exact | PASS |
| countdown length, FIRE to the first open sample (3 s) | 60,000 | 60,000 | exact | PASS |

### ✅ The drawing, the Game Master and the protocol use the same valve tags

_The Game Master’s console, HotFire’s schematic and the spec’s stand valves must agree, or a reported valve would never be drawn. Every stand valve is drawn exactly once and listed by a part’s inspector._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| Game Master console valves = the spec’s stand valves | HV-101, PG-401, PV-201, PV-301, VP-501, VV-202, VV-302 | HV-101, PG-401, PV-201, PV-301, VP-501, VV-202, VV-302 | exact | PASS |
| HV-101 drawn once | 1 | 1 | exact | PASS |
| PG-401 drawn once | 1 | 1 | exact | PASS |
| PV-201 drawn once | 1 | 1 | exact | PASS |
| PV-301 drawn once | 1 | 1 | exact | PASS |
| VP-501 drawn once | 1 | 1 | exact | PASS |
| VV-202 drawn once | 1 | 1 | exact | PASS |
| VV-302 drawn once | 1 | 1 | exact | PASS |
| parts drawn as an unknown stand valve | none | none | exact | PASS |
| shared valves no part lists | none | none | exact | PASS |
| parts listing a valve that does not exist | none | none | exact | PASS |
| the DAQ and sequencer part shows the firing-control state | true | daq | — | PASS |
| new stand drawing is hidden for sources without discretes (class stand-only) | true | PG-401 markup | — | PASS |

## 14 · Failure detection: anomalies and their likely causes

Subject: `src/shared/spec/examples/biprop-100lbf/ (failures) · src/hotfire/detect/spec-detector.ts · src/hotfire/run-log.ts`

### ✅ The monitor window is the newest 100 ms at the live end, even while the timeline shows an older moment

_The detector must watch the stand now, whatever the operator is reviewing. This checks the GPU’s monitor statistics against a float64 reduction of the last 2,000 samples._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| view end (the timeline playhead) | 2,500 | 2,500 | exact | PASS |
| monitor end (the newest sample) | 6,000 | 6,000 | exact | PASS |
| monitor samples | 2,000 | 2,000 | exact | PASS |
| monitor mean Pc (psia) | 116.64175 | 116.64175 | ± 0.001 | PASS |
| monitor σ Pc (psia) | 14.289453 | 14.289454 | ± 0.001 | PASS |
| monitor min Pc | 93.755028 | 93.755028 | ± 1.0000e-4 | PASS |
| monitor max Pc | 139.56664 | 139.56664 | ± 1.0000e-4 | PASS |
| spectrum peak passed on while reviewing (it belongs to the view) | none | none | exact | PASS |

### ✅ A healthy stand raises no anomaly: auto sequence, a steady burn and pulse mode

_A detector that cries wolf gets ignored. Every rule must stay quiet through starts, stops, pulse trains and purges on a healthy stand._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| auto, 22 s: anomalies | none | none | exact | PASS |
| auto: a steady firing is logged | true | 9 milestones | — | PASS |
| auto: the pulse train is logged as one pulsed firing | true | 9 milestones | — | PASS |
| burn, 8 s: anomalies | none | none | exact | PASS |
| pulse, 8 s: anomalies | none | none | exact | PASS |

> Milestones: 1.5 Main valve opened: firing · 2.1 Steady firing: PC 125.0 psia, LC-F 443.9 N, O/F 1.649 · 4.5 Main valve closed: firing lasted 3.00 s, peak PC 130.1 psia · 6.5 Main valve pulsing · 6.5 Pulsed firing: 2.90 s at about 50 % duty, peak PC 131.5 psia · 15.5 Main valve opened: firing · 16.1 Steady firing: PC 125.0 psia, LC-F 444.0 N, O/F 1.649 · 18.5 Main valve closed: firing lasted 3.00 s, peak PC 130.4 psia · 20.5 Main valve pulsing

### ✅ Sensor faults: each raises its anomaly and the true cause comes out likely

_A broken sensor must not be mistaken for a broken engine. The detector checks each suspect channel against the channels that should agree with it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| sensor-open: anomaly "pinned:TC_WALL" raised | true | “TC-WALL pinned at full scale (1400.0 °C)” at T+ 0.50 s | — | PASS |
| sensor-open: verdict on “Sensor open circuit” | likely | likely | exact | PASS |
| sensor-stuck: anomaly "pc-low" raised | true | “No combustion: chamber pressure near zero with propellant flowing” at T+ 2.10 s | — | PASS |
| sensor-stuck: verdict on “Frozen sensor” | likely | likely | exact | PASS |
| sensor-drift: anomaly "tank-high:PT_OX" raised | true | “Ox run-tank pressure high” at T+ 2.20 s | — | PASS |
| sensor-drift: verdict on “Sensor drift on PT-OX” | likely | likely | exact | PASS |
| sensor-bias: anomaly "flow-high:FM_OX" raised | true | “Ox flow high” at T+ 2.10 s | — | PASS |
| sensor-bias: verdict on “Calibration error on FM-OX” | likely | likely | exact | PASS |
| sensor-noise: anomaly "noisy:LC_F" raised | true | “LC-F unusually noisy” at T+ 1.00 s | — | PASS |
| sensor-noise: verdict on “Ground loop / EMI pickup” | likely | likely | exact | PASS |
| sensor-intermittent: anomaly "glitch:TC_THR" raised | true | “TC-THR spikes to full scale and back” at T+ 1.10 s | — | PASS |
| sensor-intermittent: verdict on “Intermittent connector” | likely | likely | exact | PASS |

> sensor-open → pinned:TC_WALL: +sensor-open −sensor-stuck −sensor-intermittent · evidence: jumped from 20.0 °C straight to the rail and stays flat

> sensor-stuck → pc-low: ?no-light ?leak ?gas-ingestion ?throat-erosion +sensor-stuck ?sensor-bias@PC ?sensor-drift@PC −sensor-bias · evidence: Pc σ = 0 while firing

> sensor-drift → tank-high:PT_OX: −regulator +sensor-bias@PT-OX +sensor-drift@PT-OX · evidence: FM-OX stayed at nominal while firing

> sensor-bias → flow-high:FM_OX: −leak −regulator +sensor-bias@FM-OX +sensor-drift@FM-OX · evidence: Pc is nominal (125.0 psia), as if the flow had not changed

> sensor-noise → noisy:LC_F: ?loose-mount −chug +sensor-noise · evidence: only LC-F is noisy; PC are quiet

> sensor-intermittent → glitch:TC_THR: +sensor-intermittent ?sensor-open · evidence: brief spikes to the end of the range between normal readings

### ✅ Feed-system faults: leaks, clogs, cavitation, helium bubbles and slugs, regulator, and a valve that fails to close or closes slowly

_Each changes the flows and pressures in its own pattern; the detector tells them apart by which side moved and what the tank, Pc and cell pressure did. A slug of gas over-speeds its flowmeter at the moment Pc drops; a slow valve leaves Pc and the flow decaying for tens of milliseconds after cutoff._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| leak: anomaly "flow-shut:FM_OX" raised | true | “FM-OX reads 12.0 g/s with the main valve shut” at T+ 0.60 s | — | PASS |
| leak: verdict on “Propellant leak” | likely | likely | exact | PASS |
| clog: anomaly "flow-low:FM_FU" raised | true | “Fuel flow low” at T+ 2.10 s | — | PASS |
| clog: verdict on “Clog / partial blockage” | likely | likely | exact | PASS |
| cavitation: anomaly "flow-low:FM_OX" raised | true | “Ox flow low” at T+ 2.10 s | — | PASS |
| cavitation: verdict on “Cavitation” | likely | likely | exact | PASS |
| helium bubbles: anomaly "pc-low" raised | true | “Chamber pressure low for the metered flow” at T+ 2.10 s | — | PASS |
| helium bubbles: verdict on “Helium ingestion” | likely | likely | exact | PASS |
| helium slugs in the ox line: anomaly "pc-dropout" raised | true | “Chamber pressure drops out as the ox flowmeter spikes” at T+ 2.10 s | — | PASS |
| helium slugs in the ox line: verdict on “Helium ingestion” | likely | likely | exact | PASS |
| helium slugs in the fuel line: anomaly "pc-dropout" raised | true | “Chamber pressure drops out as the fuel flowmeter spikes” at T+ 2.10 s | — | PASS |
| helium slugs in the fuel line: verdict on “Helium ingestion” | likely | likely | exact | PASS |
| regulator: anomaly "flow-high:FM_OX" raised | true | “Ox flow high” at T+ 2.10 s | — | PASS |
| regulator: verdict on “Pressurant regulator failure” | likely | likely | exact | PASS |
| valve fails to close: anomaly "burning-shut" raised | true | “Combustion continues after cutoff” at T+ 0.60 s | — | PASS |
| valve fails to close: verdict on “Main valve malfunction” | likely | likely | exact | PASS |
| valve closes slowly (120 ms stroke): anomaly "slow-cutoff" raised | true | “Chamber pressure decays slowly after cutoff” at T+ 4.70 s | — | PASS |
| valve closes slowly (120 ms stroke): verdict on “Main valve malfunction” | likely | likely | exact | PASS |

> leak → flow-shut:FM_OX: +leak −valve −sensor-bias@FM-OX −sensor-drift@FM-OX · evidence: PT-OX sagging (240.4 psia)

> clog → flow-low:FM_FU: +clog −valve ?cavitation −regulator −sensor-bias@FM-FU −sensor-drift@FM-FU · evidence: only this side dropped, with its tank pressure normal

> cavitation → flow-low:FM_OX: ?clog −valve +cavitation −regulator −sensor-bias@FM-OX −sensor-drift@FM-OX · evidence: crackle at 5112 Hz in the vibration spectrum

> helium bubbles → pc-low: −no-light −leak +gas-ingestion −throat-erosion −sensor-stuck −sensor-bias@PC −sensor-drift@PC −sensor-bias · evidence: Pc (σ 1.5 psia) and the flow wander as bubbles pass

> helium slugs in the ox line → pc-dropout: +gas-ingestion −sensor-intermittent@PC −sensor-intermittent@FM-OX −sensor-intermittent@FM-FU −cavitation · evidence: FM-OX over-reads by 34 % at the moment Pc drops: gas, not liquid, is passing the meter

> helium slugs in the fuel line → pc-dropout: +gas-ingestion −sensor-intermittent@PC −sensor-intermittent@FM-OX −sensor-intermittent@FM-FU −cavitation · evidence: FM-FU over-reads by 34 % at the moment Pc drops: gas, not liquid, is passing the meter

> regulator → flow-high:FM_OX: −leak +regulator −sensor-bias@FM-OX −sensor-drift@FM-OX · evidence: PT-OX 300.1 psia vs 243 psia normal

> valve fails to close → burning-shut: +valve −sensor-stuck −sensor-bias@PC −sensor-drift@PC · evidence: 46.1 g/s still flowing

> valve closes slowly (120 ms stroke) → slow-cutoff: +valve −sensor-stuck@PC · evidence: the flowmeters still read up to 8.8 g/s 100 ms after the command: propellant keeps flowing while the valve closes

### ✅ In a pulse train, slow and stuck valves are told from a clog by each pulse’s impulse and O/F

_In a 50 ms pulse a valve with a 120 ms stroke never opens fully, so the pulses peak low, as they would with a clog. But a lag only spreads each pulse out: Pc averaged over the train still equals valve duty × full Pc, which a restriction cannot do. A valve stuck part-open does lower the average, but it throttles both propellants together, so the pulses keep their normal O/F; a clog restricts one side and moves O/F._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| slow valve: anomaly "pulse-short" raised | true | “Pulses fall short of full chamber pressure”: pulses peak at 88.3 psia; the tank pressures give 127.3 psia fully open (69 %) | — | PASS |
| slow valve: main valve malfunction | likely | likely | exact | PASS |
| slow valve: clog | ruled-out | ruled-out | exact | PASS |
| valve stuck 30 % open: anomaly "pulse-short" raised | true | pulses peak at 39.3 psia; the tank pressures give 128.1 psia fully open (31 %) | — | PASS |
| valve stuck 30 % open: main valve malfunction | likely | likely | exact | PASS |
| valve stuck 30 % open: clog | ruled-out | ruled-out | exact | PASS |
| fuel filter 60 % clogged: anomaly "pulse-short" raised | true | pulses peak at 101.0 psia; the tank pressures give 127.6 psia fully open (79 %) | — | PASS |
| fuel filter 60 % clogged: clog | likely | likely | exact | PASS |
| fuel filter 60 % clogged: main valve malfunction | ruled-out | ruled-out | exact | PASS |

> slow valve: +valve −clog −sensor-bias@PC −sensor-drift@PC · Pc averages 101 % of valve duty × full Pc: each pulse still delivers its full impulse, spread out in time, as a slow valve does

> valve stuck 30 % open: +valve −clog −sensor-bias@PC −sensor-drift@PC · both propellants fell together (30 % of full flow per unit of duty, O/F 1.66 as normal): something common to both lines throttles every pulse, a main valve that does not open fully

> fuel filter 60 % clogged: −valve +clog −sensor-bias@PC −sensor-drift@PC · the pulses' O/F is 4.15 (normally 1.65): the fuel side delivers less than its share

### ✅ At the viewer’s frame rate (an update every 16 ms) the stand stays quiet, and slow or stuck valves and gas slugs are still caught

_In the browser the monitor window slides forward about 16 ms per frame instead of 100 ms, so each transient is seen in many overlapping windows. The valve rules time the cutoff from the share of the window the valve was still open, so they must work at both rates._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| healthy auto, 22 s: anomalies | none | none | exact | PASS |
| healthy pulse, 6 s: anomalies | none | none | exact | PASS |
| valve closes slowly: anomaly "slow-cutoff" raised | true | “Chamber pressure decays slowly after cutoff” at T+ 4.62 s | — | PASS |
| valve closes slowly: verdict on “Main valve malfunction” | likely | likely | exact | PASS |
| helium slugs in the ox line: anomaly "pc-dropout" raised | true | “Chamber pressure drops out as the ox flowmeter spikes” at T+ 2.06 s | — | PASS |
| helium slugs in the ox line: verdict on “Helium ingestion” | likely | likely | exact | PASS |
| valve stuck 30 % open in a pulse train: anomaly "pulse-short" raised | true | pulses peak at 39.3 psia; the tank pressures give 128.1 psia fully open (31 %) | — | PASS |
| valve stuck 30 % open in a pulse train: verdict on “Main valve malfunction” | likely | likely | exact | PASS |

### ✅ Combustion faults: hard start, chug, acoustic instability, no light, throat erosion, film-cooling loss

_Rough or missing combustion must be told apart from sensor noise: the detector uses the vibration spectrum and the agreement between Pc, thrust and the injector pressures._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| hard-start: anomaly "hard-start" raised | true | “Pressure spike at ignition” at T+ 1.51 s | — | PASS |
| hard-start: verdict on “Hard start” | likely | likely | exact | PASS |
| chug: anomaly "noisy:PC" raised | true | “PC unusually noisy” at T+ 2.10 s | — | PASS |
| chug: verdict on “Chugging (low-frequency instability)” | likely | likely | exact | PASS |
| acoustic: anomaly "noisy:PC" raised | true | “PC unusually noisy” at T+ 2.10 s | — | PASS |
| acoustic: verdict on “Acoustic combustion instability” | likely | likely | exact | PASS |
| no-light: anomaly "pc-low" raised | true | “No combustion: chamber pressure near zero with propellant flowing” at T+ 2.10 s | — | PASS |
| no-light: verdict on “Ignition failure (no light)” | likely | likely | exact | PASS |
| throat-erosion: anomaly "thrust-high" raised | true | “Thrust high for the chamber pressure” at T+ 3.60 s | — | PASS |
| throat-erosion: verdict on “Throat erosion” | likely | likely | exact | PASS |
| cooling-loss: anomaly "temp-high:TC_WALL" raised | true | “TC-WALL high” at T+ 3.50 s | — | PASS |
| cooling-loss: verdict on “Loss of film cooling” | likely | likely | exact | PASS |

> hard-start → hard-start: +hard-start −sensor-intermittent · evidence: both injector manifold pressures spiked with Pc: the pressure spike was real

> chug → noisy:PC: +chug −acoustic −gas-ingestion −cavitation −sensor-noise · evidence: a 181 Hz tone in the vibration spectrum

> acoustic → noisy:PC: −chug +acoustic −gas-ingestion −cavitation −sensor-noise · evidence: a strong 6201 Hz peak with Pc rough

> no-light → pc-low: +no-light +leak −gas-ingestion ?throat-erosion −sensor-stuck ?sensor-bias@PC ?sensor-drift@PC −sensor-bias · evidence: TC-WALL still 20.0 °C after 2.9 s of flow

> throat-erosion → thrust-high: +throat-erosion −sensor-stuck ?sensor-bias@PC ?sensor-drift@PC −sensor-bias@LC-F −sensor-drift@LC-F · evidence: Pc is 89 % of what the metered flow gives, thrust is not

> cooling-loss → temp-high:TC_WALL: +cooling-loss −acoustic −sensor-open −sensor-bias@TC-WALL −sensor-drift@TC-WALL · evidence: Pc, flows and combustion are all normal: only the wall is too hot

### ✅ Stand and facility faults: loose thrust mount, mysterious vibration, vacuum pump trip

_Faults outside the engine show up in the load cell, the accelerometers and the cell pressure, not in the combustion numbers._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| loose-mount: anomaly "thrust-ringing" raised | true | “Thrust rings after a start or stop” at T+ 1.70 s | — | PASS |
| loose-mount: verdict on “Loose thrust-stand mount” | likely | likely | exact | PASS |
| vibration: anomaly "vib-tone" raised | true | “A strong tone on the accelerometers” at T+ 3.70 s | — | PASS |
| vibration: verdict on “Mysterious vibration” | likely | likely | exact | PASS |
| vacuum-pump: anomaly "cell-high" raised | true | “Vacuum cell pressure high” at T+ 2.20 s | — | PASS |
| vacuum-pump: verdict on “Vacuum pump trip” | likely | likely | exact | PASS |

> loose-mount → thrust-ringing: +loose-mount −hard-start −sensor-noise@LC-F ?valve · evidence: Pc is steady: the stand rings, not the engine

> vibration → vib-tone: +vibration −cavitation · evidence: a steady 781 Hz tone with Pc steady: it is not combustion

> vacuum-pump → cell-high: +vacuum-pump −leak −no-light −sensor-bias@P-CELL −sensor-drift@P-CELL · evidence: every other cause has been ruled out

### ✅ Causes are weighed as the stand changes state: a clog that starts as a burn ends is diagnosed at the next steady firing

_An anomaly seen at the end of a burn cannot be explained yet: the detector keeps it open through the shutdown and the pulse train, then eliminates causes when the next steady firing gives evidence._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| anomaly "Fuel flow low" raised during the first burn | true | T+ 4.30 s | — | PASS |
| clog: verdict | likely | likely | exact | PASS |
| clog: decided during the second burn (after 15.5 s), not during the shutdown | true | T+ 16.60 s | — | PASS |
| main valve malfunction: verdict | ruled-out | ruled-out | exact | PASS |
| regulator: verdict | ruled-out | ruled-out | exact | PASS |
| anomaly still open (the clog persists) | none | none | exact | PASS |

> Log for this anomaly: 4.30 Fuel flow low · 16.60 Likely cause of “Fuel flow low”: Clog / partial blockage · 16.60 Ruled out for “Fuel flow low”: Main valve malfunction · 16.60 Ruled out for “Fuel flow low”: Pressurant regulator failure · 16.60 Ruled out for “Fuel flow low”: Calibration error on FM-FU · 16.60 Ruled out for “Fuel flow low”: Sensor drift on FM-FU

### ✅ The run log keeps entries in time order and words the stand’s state changes

_The Log tab’s Go to button moves the timeline to an entry’s sample, so each entry must carry the right sample and sit in order even when it arrives late._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| order by sample | 100,200,300,300 | 100,200,300,300 | exact | PASS |
| same sample: order of arrival | c,d | c,d | exact | PASS |
| over the limit (4): the oldest goes | b,c,d,e | b,c,d,e | exact | PASS |
| first report: only what is on | Firing control: SAFE | HV-101 Helium isolation: OPEN | Firing control: SAFE | HV-101 Helium isolation: OPEN | exact | PASS |
| a change: only what changed | Firing control: ARMED | VV-202 Ox tank vent: OPEN | Firing control: ARMED | VV-202 Ox tank vent: OPEN | exact | PASS |

## 15 · Engine spec: any engine, from one bundle file

Subject: `src/shared/spec/ (types, validate, expr, channel-set) · src/hotfire/gpu/kernels/derived.ts`

### ✅ The example biprop spec reproduces the old hard-coded channel table exactly: 19 channels, calibrations, redlines, chart scales

_The biprop was converted to the spec format to be the worked example. If any number moved, every earlier test, recording and Game Master fault would be checked against a different stand._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| channels | 19 | 19 | exact | PASS |
| measured channels | 16 | 16 | exact | PASS |
| channels that differ from the old table | none | none | exact | PASS |
| CH constants that point at a different channel id | none | none | exact | PASS |
| firing command role | 15 | 15 | exact | PASS |
| spectrum role | 12 | 12 | exact | PASS |

### ✅ Both example specs pass every check; a broken spec is refused with a message naming the field at fault

_An imported bundle can come from anywhere. A bad one must be refused whole, with a message a test engineer can act on, never half-loaded into the GPU pipeline._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| biprop example: problems | none | none | exact | PASS |
| solid motor example: problems | none | none | exact | PASS |
| wrong format tag: refused, message mentions "format" | true | not a HotFire engine spec (its "format" must be "hotfire-engine-spec") | — | PASS |
| newer version: refused, message mentions "version" | true | spec version 99 is not supported (this HotFire reads version 1) | — | PASS |
| sensor id with a dash: refused, message mentions "sensors[3]" | true | sensors[3] (PT-OX): id "PT-OX" must start with a letter and use only letters, digits and _ (it is a name in formulas and scripts) (and 48 more) | — | PASS |
| two sensors with one id: refused, message mentions "PC" | true | sensors[1] (PC): id "PC" is already used by sensor sensors[0] (PC) (and 17 more) | — | PASS |
| range with lo above hi: refused, message mentions "range" | true | sensors[0] (PC): range.lo must be below range.hi | — | PASS |
| group that does not exist: refused, message mentions "nowhere" | true | sensors[0] (PC): group "nowhere" is not one of the spec's groups (derived, pressure, thrust, flow, temperature, vibration, facility) | — | PASS |
| formula naming an unknown id: refused, message mentions "FUEL" | true | derived[0] (OF): expression uses "FUEL", which is not a sensor, a constant or an earlier derived channel | — | PASS |
| formula with a syntax error: refused, message mentions "derived[0]" | true | derived[0] (OF): expression "FM_OX / ": the formula ends too soon (at character 9) | — | PASS |
| formula using a later derived channel: refused, message mentions "ISP" | true | derived[0] (OF): expression uses "ISP", which is not a sensor, a constant or an earlier derived channel | — | PASS |
| condition that is a number, not true/false: refused, message mentions "when" | true | derived[0] (OF): when must give true or false (a comparison) | — | PASS |
| formula that is true/false, not a number: refused, message mentions "derived[0]" | true | derived[0] (OF): expression must give a number | — | PASS |
| spectrum role on a derived channel: refused, message mentions "spectrum" | true | roles.spectrum: "ISP" is not a sensor id | — | PASS |
| headline id that does not exist: refused, message mentions "NOPE" | true | headline[1]: "NOPE" is not a sensor or derived id | — | PASS |
| 79 channels (over the 64 the GPU layout allows): refused | true | sensors: 79 channels in all; at most 64 are supported | — | PASS |

### ✅ Formulas: Lua operator precedence and semantics, evaluated in float64; unsupported syntax is refused

_Derived channels are written as Lua expressions, so a formula must mean what it means in Lua: ^ binds tighter than unary minus and is right-associative, % is floored, and/or/not are the logic words._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| 1 + 2 * 3 ^ 2 | 19 | 19 | ± 1.0000e-12 | PASS |
| 1 + 2 * 3 ^ 2: type | number | number | exact | PASS |
| 2 ^ 3 ^ 2 | 512 | 512 | ± 1.0000e-12 | PASS |
| 2 ^ 3 ^ 2: type | number | number | exact | PASS |
| -2 ^ 2 | -4 | -4 | ± 1.0000e-12 | PASS |
| -2 ^ 2: type | number | number | exact | PASS |
| (1 + 2) * 3 | 9 | 9 | ± 1.0000e-12 | PASS |
| (1 + 2) * 3: type | number | number | exact | PASS |
| b % a | 2 | 2 | ± 1.0000e-12 | PASS |
| b % a: type | number | number | exact | PASS |
| 7 % -3 | -2 | -2 | ± 1.0000e-12 | PASS |
| 7 % -3: type | number | number | exact | PASS |
| a / c | 1.5 | 1.5 | ± 1.0000e-12 | PASS |
| a / c: type | number | number | exact | PASS |
| math.max(a, b, c) + math.min(a, c) | 5 | 5 | ± 1.0000e-12 | PASS |
| math.max(a, b, c) + math.min(a, c): type | number | number | exact | PASS |
| math.sqrt(16) + math.abs(b) | 11 | 11 | ± 1.0000e-12 | PASS |
| math.sqrt(16) + math.abs(b): type | number | number | exact | PASS |
| math.floor(-2.5) + math.ceil(2.1) | 0 | 0 | ± 1.0000e-12 | PASS |
| math.floor(-2.5) + math.ceil(2.1): type | number | number | exact | PASS |
| a > c and b < 0 | true | true | exact | PASS |
| a > c and b < 0: type | boolean | boolean | exact | PASS |
| not (a == 3) or c ~= 2 | false | false | exact | PASS |
| not (a == 3) or c ~= 2: type | boolean | boolean | exact | PASS |
| 1e3 * 2.5e-1 | 250 | 250 | ± 1.0000e-12 | PASS |
| 1e3 * 2.5e-1: type | number | number | exact | PASS |
| a / (c - c) | 0 | 0 | ± 1.0000e-12 | PASS |
| a / (c - c): type | number | number | exact | PASS |
| a % 0 | 0 | 0 | ± 1.0000e-12 | PASS |
| a % 0: type | number | number | exact | PASS |
| math.pi | 3.1415927 | 3.1415927 | ± 0 | PASS |
| "a &&& b" is refused | true | "&" is not Lua: use not, and, or | — | PASS |
| "a -- a comment" is refused | true | comments are not allowed in a formula | — | PASS |
| "a | b" is refused | true | "|" is not Lua: use not, and, or | — | PASS |
| "!a" is refused | true | "!" is not Lua: use not, and, or | — | PASS |
| "a +" is refused | true | the formula ends too soon | — | PASS |
| "math.tan(a)" is refused | true | math.tan is not available (use math.sqrt, math.abs, math.exp, math.log, math.floor, math.ceil, math.min, math.max) | — | PASS |
| "(a" is refused | true | expected ")" | — | PASS |

### ✅ Biprop: the shader generated from the spec gives O/F, Isp and c* equal to the float64 reference, firing and off

_The derived shader is no longer hand-written: it is compiled from the spec's formulas. This checks the compiler against an independent float64 evaluation of the same formulas, including the "only where" condition that zeroes ratios of noise between pulses._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| O/F on the GPU vs float64 (2,048 values) | CPU float64 reference | worst error 2.2182e-7 at [1254] | ± 6.8157e-6 | PASS |
| ISP on the GPU vs float64 (2,048 values) | CPU float64 reference | worst error 1.1235e-4 at [903] | ± 0.001155155 | PASS |
| C* on the GPU vs float64 (2,048 values) | CPU float64 reference | worst error 3.9098e-4 at [290] | ± 0.0056737313 | PASS |
| below 10 g/s on either side: all three are exactly 0 | true | all zero | — | PASS |

### ✅ Solid motor: the generated shader derives the thrust coefficient Cf = F / ((Pc − Pa)·At) and thrust in lbf

_The second example has no propellant flow, so no O/F or Isp: it shows a spec deriving different quantities. 2601 N at 780 psia and sea level through a 3.4 cm² throat is Cf = 1.450._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| Cf at 780 psia, 2601 N | 1.4498012 | 1.4498012 | ± 0.001 % | PASS |
| Cf is the nominal 1.45 | 1.45 | 1.4498012 | ± 0.005 | PASS |
| thrust in lbf | 584.72806 | 584.72809 | ± 1.0000e-4 % | PASS |
| Cf on the GPU vs float64 (1,024 values) | CPU float64 reference | worst error 2.1685e-6 at [945] | ± 7.8346e-5 | PASS |
| F (lbf) on the GPU vs float64 (1,024 values) | CPU float64 reference | worst error 4.1772e-5 at [367] | ± 0.0017879323 | PASS |

### ✅ A user-written formula with every operator and function compiles to WGSL and matches float64, including a chain of derived channels

_Engineers will write their own formulas. Every operator the formula language has must compile to the same arithmetic on the GPU, and a derived channel must be able to build on an earlier one._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the spec passes the checks | none | none | exact | PASS |
| D1 on the GPU vs float64 (1,024 values) | CPU float64 reference | worst error 9.4297e-5 at [646] | ± 0.0090032412 | PASS |
| D2 on the GPU vs float64 (1,024 values) | CPU float64 reference | worst error 1.4659e-4 at [560] | ± 0.03928434 | PASS |
| D3 on the GPU vs float64 (1,024 values) | CPU float64 reference | worst error 2.0026e-4 at [193] | ± 0.01717002 | PASS |
| D4 on the GPU vs float64 (1,024 values) | CPU float64 reference | worst error 0 at [0] | ± 1.0000e-5 | PASS |
| a division by zero is exactly 0 on every sample | true | checked every sample | — | PASS |

### ✅ A bundle file round-trips: export, then import, gives the same spec and the same channels

_The bundle is how a spec moves between test stands. Exporting and importing it must not change a single field._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| biprop-100lbf: problems on import | none | none | exact | PASS |
| biprop-100lbf: re-exported text is identical | identical | identical | exact | PASS |
| biprop-100lbf: derived shader is identical | identical | identical | exact | PASS |
| solid-98mm: problems on import | none | none | exact | PASS |
| solid-98mm: re-exported text is identical | identical | identical | exact | PASS |
| solid-98mm: derived shader is identical | identical | identical | exact | PASS |
| expander-25kn: problems on import | none | none | exact | PASS |
| expander-25kn: re-exported text is identical | identical | identical | exact | PASS |
| expander-25kn: derived shader is identical | identical | identical | exact | PASS |
| a file that is not JSON is refused | true | not valid JSON: Expected property name or '}' in JSON at position 2 (line 1 column 3) | — | PASS |

### ✅ Solid motor end to end: CSV (columns in any order, by alias) → hub → GPU engine; window means equal a float64 reference

_The whole pipeline (column matching, calibration, the generated derived shader, the window statistics) must work for an engine that is not the biprop, sized from its spec._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| sample rate from the time column | 1,000 | 1,000 | exact | PASS |
| matched sensors | 5 | 5 | exact | PASS |
| PC found by its name | 4 | 4 | exact | PASS |
| samples queued | 2,000 | 2,000 | exact | PASS |
| PC window mean | 780.25847 | 780.25848 | ± 0.001 % | PASS |
| LC_F window mean | 2600.8917 | 2600.8918 | ± 0.001 % | PASS |
| TC_NOZ window mean | 171.95 | 171.95 | ± 0.001 % | PASS |
| P_AMB window mean | 101.29988 | 101.29988 | ± 0.001 % | PASS |
| CF window mean | 1.4495635 | 1.4495635 | ± 0.001 % | PASS |
| F_LBF window mean | 584.70372 | 584.70374 | ± 0.001 % | PASS |
| channels the engine reduced | 11 | 11 | exact | PASS |

> Cf over the firing window: 1.4496 (nominal 1.45).

## 16 · Engine spec schematics and draw.io

Subject: `src/shared/spec/schematic.ts, src/hotfire/schematic/drawio.ts`

### ✅ Both example specs carry a schematic that validates and draws every one of their sensors

_The schematic moved from code into the engine spec. Each shipped example must pass validation and put a bubble with a live-value label on the drawing for every measured channel, or the Schematic tab would hide a reading._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| 100 lbf MMH/MON-3 bipropellant thruster: validation errors | none | none | exact | PASS |
| 100 lbf MMH/MON-3 bipropellant thruster: sensors with no bubble | none | none | exact | PASS |
| 100 lbf MMH/MON-3 bipropellant thruster: bubbles with no live value | none | none | exact | PASS |
| 100 lbf MMH/MON-3 bipropellant thruster: derived channels no part shows | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): validation errors | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): sensors with no bubble | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): bubbles with no live value | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): derived channels no part shows | none | none | exact | PASS |
| solid motor: the plume belongs to the nozzle | nozzle | nozzle | exact | PASS |
| solid motor: Cf is shown on the nozzle | nozzle | nozzle | exact | PASS |
| solid motor: the load path, motor → load cell → thrust wall | motor (mech), stand (mech) | motor (mech), stand (mech) | exact | PASS |

### ✅ Validation names what is wrong in a schematic, and where

_A schematic typed by hand or imported from draw.io is checked before it is used: a line to a part that does not exist, a medium that is not defined, a formula over an unknown channel, a sensor that is not in the spec. Each message names the item so the user can find it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a line to a part that does not exist → “nowhere” | true | schematic.lines[0]: to "nowhere" is not a part id | — | PASS |
| a line in an undefined medium → “plasma” | true | schematic.lines[0]: medium "plasma" is not a medium id | — | PASS |
| a line with one point → “schematic.lines[0]” | true | schematic.lines[0]: a drawn line needs at least two points (or none, for a connection that is not drawn) | — | PASS |
| two parts with one id → “duplicate part id "he"” | true | schematic.parts[35] (he): duplicate part id "he" | — | PASS |
| a symbol that is not in the library → “teapot” | true | schematic.parts[0] (he): symbol "teapot" is not one of tank, bottle, regulator, valve, filter, flowmeter, pump, turbine, heat-exchanger, gearbox, injector, chamber, nozzle, plume, motor, igniter, loadcell, mount, box, enclosure, region, junction | — | PASS |
| a part turned 45° → “rotate” | true | schematic.parts[0] (he): rotate must be 0, 90, 180 or 270 | — | PASS |
| a shape that belongs to a shape → “is itself part of another part” | true | schematic.parts[33] (plume): partOf "valve-ox" is itself part of another part; name that one | — | PASS |
| a flow formula over an unknown channel → “"FM_XX"” | true | schematic.media[0] (ox): flow uses "FM_XX", which is not a channel, a constant or a stand valve (e.g. PG_401) | — | PASS |
| an open formula that is not a condition or number → “schematic.parts” | true | schematic.parts[31] (valve-ox): open "FV_CMD >": the formula ends too soon (at character 9) | — | PASS |
| a sensor that is not in the spec → “PT_NOPE” | true | schematic.sensors[0] (PT_NOPE): sensor "PT_NOPE" is not a channel id | — | PASS |
| a sensor on a part that does not exist → “ghost” | true | schematic.sensors[0] (PT_OX): part "ghost" is not a part id | — | PASS |
| a colour that is not #rrggbb → “color must be #rrggbb” | true | schematic.media[0] (ox): color must be #rrggbb | — | PASS |
| a stand valve that the stand does not have → “XV-999” | true | schematic.parts[13] (pump): standValve "XV-999" is not a stand valve (HV-101, PV-201, VV-202, PV-301, VV-302, PG-401, VP-501) | — | PASS |
| the shipped biprop schematic: no errors | none | none | exact | PASS |
| validateSpec reports schematic errors with the rest of the spec | true | schematic.lines[0]: to "nowhere" is not a part id | — | PASS |

### ✅ The display formulas reproduce the old drawing: flow speeds, valve state, plume brightness

_The live drawing used to compute its animation in code; now each line, valve and plume has a formula in the spec. At the stand’s nominal point the biprop’s propellant lines must run at nominal speed, the main valve must show open while FV-CMD is high, the plume must be full at nominal Pc, and the purge line must move only while the stand reports PG-401 open._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| oxidiser lines at nominal ox flow: pipe speed 70 | 70 | 70 | exact | PASS |
| fuel lines at nominal fuel flow: pipe speed 70 | 70 | 70 | exact | PASS |
| purge line with PG-401 closed: still | 0 | 0 | exact | PASS |
| purge line with PG-401 open: 30 | 30 | 30 | exact | PASS |
| ox lines at half ox flow: half speed | 35 | 35 | exact | PASS |
| valve-ox with FV-CMD = 1 | true | true | exact | PASS |
| valve-ox with FV-CMD = 0 | false | false | exact | PASS |
| a part with no open formula | null | null | exact | PASS |
| plume at nominal Pc | 1 | 1 | ± 1.0000e-12 | PASS |
| plume at 62.5 psia: half | 0.5 | 0.5 | ± 1.0000e-12 | PASS |
| plume above nominal: capped at 1 | 1 | 1 | ± 1.0000e-12 | PASS |
| plume at NaN Pc (channel missing): dark | 0 | 0 | ± 1.0000e-12 | PASS |
| solid: igniter circuit still while IGN-CMD is low | 0 | 0 | exact | PASS |
| solid: igniter circuit moves while IGN-CMD is high (dashed: 45) | 45 | 45 | exact | PASS |

### ✅ The inspector’s connections and channel lists come from the drawing’s lines and sensors

_Clicking a part lists what feeds it and what it feeds, by medium. Those lists are read off the spec’s lines (including connections that are not drawn, such as injector → chamber), with shapes folded into the part they belong to._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| chamber inputs (not drawn: the injector face is the chamber head) | injector (ox, fu) | injector (ox, fu) | exact | PASS |
| injector outputs: propellant to the chamber, its PINJ wires to the DAQ | chamber (ox, fu), daq (signal) | chamber (ox, fu), daq (signal) | exact | PASS |
| tank-ox inputs | reg-ox (he) | reg-ox (he) | exact | PASS |
| the valve’s two poppets fold into the valve: its inputs | feed-ox (ox), feed-fu (fu), driver (power) | feed-ox (ox), feed-fu (fu), driver (power) | exact | PASS |
| channels the chamber inspector shows | PC, TC_WALL, OF, CSTAR | PC, TC_WALL, OF, CSTAR | exact | PASS |
| where a P-CELL redline shows | cell | cell | exact | PASS |
| where an O/F redline shows (no bubble: the first part that lists it, as on the old drawing) | chamber | chamber | exact | PASS |

### ✅ A minimal XML reader that handles what draw.io writes

_HotFire reads draw.io files without a library, in the browser and in Node. It must decode entities (including &#10; line breaks inside labels), skip comments and the prolog, and refuse a broken file with a message rather than import half of it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| root element | a | a | exact | PASS |
| attribute with &amp; | 1 & 2 | 1 & 2 | exact | PASS |
| single-quoted attribute with &#10; and &#x41; | 
zA | 
zA | exact | PASS |
| children (self-closing and with text) | b,c | b,c | exact | PASS |
| text with an entity and CDATA | t < u<raw> | t < u<raw> | exact | PASS |
| an unclosed element is refused | true | </a> does not close <b> | — | PASS |
| a truncated file is refused | true | unclosed <b> | — | PASS |

### ✅ A schematic goes out to draw.io and comes back unchanged, plain or compressed

_Export writes every spec field as draw.io properties, so a drawing can be edited in draw.io and imported again without losing sensors, formulas or inspector text. draw.io saves pages compressed by default (deflate + base64), so both forms must read back to the same schematic._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| 100 lbf MMH/MON-3 bipropellant thruster: plain round trip, first difference | none | none | exact | PASS |
| 100 lbf MMH/MON-3 bipropellant thruster: compressed round trip | identical | identical | exact | PASS |
| 98 mm solid rocket motor (static fire): plain round trip, first difference | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): compressed round trip | identical | identical | exact | PASS |
| public/examples/solid-motor.drawio is the solid spec’s drawing | identical | identical | exact | PASS |

### ✅ A diagram drawn in draw.io with no HotFire properties imports by its looks

_Someone may draw their stand in draw.io from scratch. Shapes become parts with a symbol guessed from their style, edges become lines between the parts they join with the medium nearest their colour (or a new one), an elbow edge keeps its elbow, a circle labelled with a channel tag becomes that sensor tapped into the part it is joined to, text becomes text, and shapes inside a group keep their place on the page._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| parts and symbols | ox-mon-3:tank, part-v:valve, daq:box | ox-mon-3:tank, part-v:valve, daq:box | exact | PASS |
| a two-line label: label and sublabel | OX / MON-3 | OX / MON-3 | exact | PASS |
| moved so the drawing (with room for the PT-OX bubble at its top left) starts at (20, 20): the tank, from (100, 100) | 93, 83 | 93, 83 | exact | PASS |
| a shape in a group keeps its page position (group at 500, 300 + 10, 20 inside it, then moved by −7, −17) | 503, 303 | 503, 303 | exact | PASS |
| lines | 2 | 2 | exact | PASS |
| the blue edge joins tank → valve | ox-mon-3 → part-v | ox-mon-3 → part-v | exact | PASS |
| …in the oxidiser medium (nearest colour to #3399ee) | ox | ox | exact | PASS |
| …in right angles, as draw.io routes it: out of the tank’s right side, along, down into the valve’s top | [[153,133],[313,133],[313,223]] | [[153,133],[313,133],[313,223]] | exact | PASS |
| the magenta dashed edge makes a new medium | line-ff00ff-dashed (electrical, dashed) | line-ff00ff-dashed (electrical, dashed) | exact | PASS |
| …from the valve to open air | part-v → — | part-v → — | exact | PASS |
| …a straight edge, leaving the valve’s right side | [[333,233],[413,233]] | [[333,233],[413,233]] | exact | PASS |
| the circle “PT-OX” is sensor PT_OX on the tank it is joined to | PT_OX on ox-mon-3 | PT_OX on ox-mon-3 | exact | PASS |
| …its edge is the tap, ending on the tank’s outline | [40,40,[93,99.4]] | [40,40,[93,99.4]] | exact | PASS |
| text | [{"x":423,"y":237,"text":"to vent","size":"small","anchor":"start"}] | [{"x":423,"y":237,"text":"to vent","size":"small","anchor":"start"}] | exact | PASS |
| only the media in use are kept | ox, line-ff00ff-dashed | ox, line-ff00ff-dashed | exact | PASS |
| validation of the import | none | none | exact | PASS |
| the import explains its guesses | true | ox-mon-3: drawn as a tank (from its draw.io style). | part-v: drawn as a valve (from its draw.io style). | The circle “PT-OX” is sensor PT_OX. | New medium “line-ff00ff-dashed” for #ff00ff dashed lines: name it and set its kind in the media table. | — | PASS |
| page names | Cold flow | Cold flow | exact | PASS |

## 17 · Engine spec failure library and Lua detector

Subject: `src/shared/spec/failures.ts, src/hotfire/detect/lua-host.ts, src/hotfire/detect/spec-detector.ts`

### ✅ The failure library is validated with the rest of the spec, and each-rules expand per channel

_A library that names a mode, channel or part that does not exist would open anomalies no one can act on. Each mistake must be reported where it is, before anything runs._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the solid motor's library: no errors | none | none | exact | PASS |
| rules after expansion (8 rail + 2 frozen + 3 single) | 13 | 13 | exact | PASS |
| rail:PC: title with the tag filled in | PC pinned to a rail | PC pinned to a rail | exact | PASS |
| rail:PC: its channel and the sensor-open candidate's channel | PC / PC | PC / PC | exact | PASS |
| a candidate with an unknown mode → “mode "gremlins" is not a failure mode id” | true | failures.rules[3] (cf-high).candidates[0]: mode "gremlins" is not a failure mode id | — | PASS |
| a rule on an unknown channel → “"PC_TYPO" is not a channel id” | true | failures.rules[2] (hang-fire): channels: "PC_TYPO" is not a channel id | — | PASS |
| {ch} in a rule with no each list → “the id uses {ch} but the rule has no each list” | true | failures.rules[0] (rail:{ch}): vars needs an each list | failures.rules[0] (rail:{ch}): the id uses {ch} but the rule has no each list | failures.rules[0] (rail:{ch}): channels: "{ch}" uses {ch} but the rule has no each list | failures.rules[0] (rail:{ch}): trigger "{rail}": unexpected "{" | failures.rules[0] (rail:{ch}).candidates[0]: on: "{ch}" is not a channel id | — | PASS |
| an each rule without {ch} in its id → “an each rule needs {ch} in its id” | true | failures.rules[1] (frozen): duplicate rule id "frozen" (an each rule needs {ch} in its id) | — | PASS |
| a part not on the schematic → “is not a part of the schematic” | true | failures.rules[2] (hang-fire): part "launch-pad" is not a part of the schematic | — | PASS |
| a duplicate mode id → “duplicate failure mode id "sensor-open"” | true | failures.modes[9] (sensor-open): duplicate failure mode id "sensor-open" | — | PASS |
| a candidate without a because → “needs a because” | true | failures.rules[2] (hang-fire).candidates[0]: needs a because: how this failure would cause the anomaly | — | PASS |
| a negative persist time → “persist must be a number of seconds ≥ 0” | true | failures.rules[2] (hang-fire): persist must be a number of seconds ≥ 0 | — | PASS |
| an empty check → “needs a check” | true | failures.rules[4] (case-heating): needs a check (a Lua function body that returns a level) | — | PASS |
| an unknown category → “category must be one of” | true | failures.modes[0] (sensor-open): category must be one of Sensors & DAQ, Feed system, Combustion, Engine & stand hardware, Facility, Other | — | PASS |
| vars that leave out an each channel → “vars has nothing for "LC_F"” | true | failures.rules[1] (frozen:{ch}): vars has nothing for "LC_F" | — | PASS |
| a part filled in from vars, checked per channel → “part "test-cell" is not a part of the schematic” | true | failures.rules[1] (frozen:{ch}): part "test-cell" is not a part of the schematic | — | PASS |
| vars on a rule with no each list → “vars needs an each list” | true | failures.rules[2] (hang-fire): vars needs an each list | — | PASS |
| a needs channel that does not exist → “needs: "TC_NOWHERE" is not a channel id” | true | failures.rules[2] (hang-fire): needs: "TC_NOWHERE" is not a channel id | — | PASS |
| an episode steady list with an unknown channel → “failures.episodes.steady: no channel "THRUST"” | true | failures.episodes.steady: no channel "THRUST" | — | PASS |
| validateSpec reports failure-library errors with the rest of the spec | true | failures.rules[2] (hang-fire): channels: "NOPE" is not a channel id | — | PASS |
| a part naming a failure the library does not have → “"clog" is not a failure mode” | true | schematic.parts[5] (nozzle): faults: "clog" is not a failure mode of the failure library | — | PASS |

### ✅ Lua errors name the rule they are in

_Checks and tests are code someone typed in a browser. A syntax error must say which rule and line, and refuse the whole library; an error at run time must be logged, not stop the detector._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the solid motor's Lua compiles | none | none | exact | PASS |
| a syntax error in hang-fire's check names the rule and line 3 | true | failures.rules[2] (hang-fire) check:3: unexpected symbol near 'end' | — | PASS |
| a syntax error in a test names the candidate | true | failures.rules[3] (cf-high) candidates[1] test:1: unexpected symbol near <eof> | — | PASS |
| a syntax error in the library names it | true | failures.library:2: <name> or '...' expected near <eof> | — | PASS |
| a library with a compile error gives no detector | none | none | exact | PASS |
| a run-time error is reported once (not every window) | 1 | 1 | exact | PASS |
| … naming the rule and the missing channel | true | failures.rules[4] (case-heating) check:1: no channel "TC_AFTT" | — | PASS |
| … and the other rules keep running (nothing opened on a healthy motor) | 0 | 0 | exact | PASS |

### ✅ A healthy firing raises nothing and is logged from the firing command

_The firing command (the spec's roles.firingCommand) drives the stand state the rules see, for any engine. A healthy run must open no anomalies, and the log must show it start, settle and end._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| anomalies over rest, a 4 s burn and rest | none | none | exact | PASS |
| burnout with the fire command still on: anomalies | none | none | exact | PASS |
| milestones | IGN-CMD on: firing | Steady firing: PC 780 psia, LC-F 2600 N, F (lbf) 585 lbf | IGN-CMD off: firing lasted 4.00 s, peak PC 788 psia | IGN-CMD on: firing | Steady firing: PC 780 psia, LC-F 2600 N, F (lbf) 585 lbf | IGN-CMD off: firing lasted 4.00 s, peak PC 788 psia | exact | PASS |
| … in the spec's own words | Igniter fired: firing | Steady firing: F (lbf) 585 lbf, PC 780 psia | Igniter safed: firing lasted 4.00 s, peak PC 788 psia | Igniter fired: firing | Steady firing: F (lbf) 585 lbf, PC 780 psia | Igniter safed: firing lasted 4.00 s, peak PC 788 psia | exact | PASS |

### ✅ A pinned sensor: the anomaly opens, the DAQ is ruled out, the sensor is left as the cause, and it clears

_The detector's bookkeeping: a check holds `persist` before an anomaly opens, a verdict holds `hold` (0.5 s) before it changes, the one cause left standing becomes likely, and the anomaly closes after `clear` (1 s) of healthy data._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| two windows pinned (0.1 s apart): not yet open | not yet | not yet | exact | PASS |
| a third window, 0.2 s after the first: open (persist 0.2 s) | open | open | exact | PASS |
| severity and title | error · PC pinned at the top of its range | error · PC pinned at the top of its range | exact | PASS |
| channels and part | PC · motor | PC · motor | exact | PASS |
| verdicts at once | ?sensor-open@PC ?daq-fault | ?sensor-open@PC ?daq-fault | exact | PASS |
| verdicts after the hold | +sensor-open@PC −daq-fault | +sensor-open@PC −daq-fault | exact | PASS |
| the DAQ is ruled out by a live channel | true | LC-F on the same DAQ is reading live (σ 2.000 N) | — | PASS |
| the sensor is the last cause standing | every other cause has been ruled out | every other cause has been ruled out | exact | PASS |
| 0.9 s back to normal: still open (clear 1 s) | open | open | exact | PASS |
| after 1 s: cleared | cleared | cleared | exact | PASS |
| events in order | opened, ruled-out, likely, cleared | opened, ruled-out, likely, cleared | exact | PASS |

### ✅ Tests weigh the other channels: no ignition, a Pc transducer reading low, a load cell reading high, throat erosion

_Each candidate's test is evidence from other channels. The same symptom must point at different causes depending on what thrust, Pc and their history say._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| fire command on, no Pc and no thrust | ?igniter ?firing-circuit −sensor-bias@PC | ?igniter ?firing-circuit −sensor-bias@PC | exact | PASS |
| fire command on, no Pc but full thrust | −igniter −firing-circuit +sensor-bias@PC | −igniter −firing-circuit +sensor-bias@PC | exact | PASS |
| … with the thrust as the evidence | true | thrust reads 2600.0 N: the motor is burning and PC does not see it | — | PASS |
| Cf high from a load cell reading 3300 N with Pc in its band | −throat-erosion +loadcell@LC-F −sensor-bias@PC | −throat-erosion +loadcell@LC-F −sensor-bias@PC | exact | PASS |
| Cf high as Pc sags with thrust steady | +throat-erosion ?loadcell@LC-F ?sensor-bias@PC | +throat-erosion ?loadcell@LC-F ?sensor-bias@PC | exact | PASS |
| … with the Pc history as the evidence | true | PC fell 8 % in 2 s, steadily, while Cf rose | — | PASS |

### ✅ Rules on a channel the source does not send are skipped

_A source that sends a subset of the spec's sensors must not raise anomalies from the zeros where the rest would be._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC absent, reading 0: anomalies | none | none | exact | PASS |
| PC sent, reading 0: anomalies | rail:PC | rail:PC | exact | PASS |

### ✅ The biprop example's library is valid and quotes the stand's datasheet numbers

_The biprop thruster's detector is Lua in its spec, ported from HotFire's original TypeScript rules. Its numbers are typed into the library text, so this test reads them back and compares them with the operating point the Game Master's simulator is built on: if the stand's design changes, the library must change with it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the biprop library: no errors | none | none | exact | PASS |
| its Lua compiles | none | none | exact | PASS |
| failure modes | 21 | 21 | exact | PASS |
| rules after expansion | 83 | 83 | exact | PASS |
| flow-low:FM_FU: title and part filled in from its vars | Fuel flow low · feed-fu | Fuel flow low · feed-fu | exact | PASS |
| … and a candidate's because | debris or frozen propellant restricts the fuel side | debris or frozen propellant restricts the fuel side | exact | PASS |
| NOMINAL: Pc, ox and fuel flow | 125 / 94 / 57 | 125 / 94 / 57 | exact | PASS |
| THRUST_PER_PSIA: nominal thrust ÷ nominal Pc | 3.552179 | 3.552179 | ± 1.0000e-9 | PASS |
| SIDES: tank set and firing pressure, psia | Ox 250/243, Fuel 248/243 | Ox 250/243, Fuel 248/243 | exact | PASS |

### ✅ One Lua call per window is fast enough to run live

_The detector runs once per 100 ms monitor window on the main thread. All of a window's rules run in one call into Lua; it must take a small part of a frame._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the solid motor: under 2 ms per window | true | 0.068 ms | — | PASS |
| the biprop: under 2 ms per window | true | 0.323 ms | — | PASS |

> 0.068 ms per window for 13 rules and 11 channels

> 0.323 ms per window for the biprop's 83 rules and 19 channels

## 18 · Game Master simulation from an engine spec

Subject: `src/shared/spec/simulation.ts, src/gamemaster/sim/spec-sim.ts, src/gamemaster/sim/sim-prelude.lua`

### ✅ The simulation and each failure’s symptoms are validated with the rest of the spec

_A model or a symptom that names a sensor the spec does not have, or a knob with no sensible default, would make the Game Master inject something no one can find. Each mistake must be reported where it is._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the solid motor: problems | none | none | exact | PASS |
| failure modes with symptoms | 9 | 9 | exact | PASS |
| the example biprop: problems | none | none | exact | PASS |
| the biprop: failure modes with symptoms (all of its library) | 21 of 21 | 21 of 21 | exact | PASS |
| the biprop: its presets and console | hard-start, fuel-starvation; console with 7 valves | hard-start, fuel-starvation; console with 7 valves | exact | PASS |
| a sample rate that is not a whole multiple of the model rate → “whole multiple of the model rate” | true | simulation.sampleRate: must be a whole multiple of the model rate (1000 steps per second) | — | PASS |
| no phases → “must list at least one phase” | true | simulation.phases: must list at least one phase | — | PASS |
| two phases with one id → “duplicate phase id "pad"” | true | simulation.phases[1] (pad): duplicate phase id "pad" | — | PASS |
| a phase of no length → “seconds must be a number above 0” | true | simulation.phases[0] (pad): seconds must be a number above 0 | — | PASS |
| a pulse with no off time → “pulse must give on and off times” | true | simulation.phases[1] (fire): pulse must give on and off times in seconds, both above 0 | — | PASS |
| an empty model → “needs Lua that defines step()” | true | simulation.model: needs Lua that defines step() | — | PASS |
| a symptom with neither script → “needs a physics or a sensors script” | true | failures.modes[4] (igniter).symptoms: needs a physics or a sensors script (or both) | — | PASS |
| a symptom without clues → “needs clues” | true | failures.modes[4] (igniter).symptoms: needs clues: what an operator should be able to spot | — | PASS |
| a sensor knob naming no sensor → “"TC_NOWHERE" is not a sensor id” | true | failures.modes[0] (sensor-open).symptoms.params[0] (channel): "TC_NOWHERE" is not a sensor id | — | PASS |
| a number knob whose default is out of its range → “default must be between min and max” | true | failures.modes[6] (throat-erosion).symptoms.params[0] (rate): default must be between min and max | — | PASS |
| a choice knob whose default is not an option → “default must be one of the options” | true | failures.modes[0] (sensor-open).symptoms.params[1] (rail): default must be one of the options | — | PASS |
| an unknown start → “start must be now, next-ignition or firing” | true | failures.modes[4] (igniter).symptoms.timing: start must be now, next-ignition or firing | — | PASS |
| an empty phase label → “label must be text” | true | simulation.phases[0] (pad): label must be text | — | PASS |
| an operator console naming a valve the stand does not have → “"HV-101" is not one of the stand's valves (stand.valves: none)” | true | simulation.console.valves[0]: "HV-101" is not one of the stand's valves (stand.valves: none) | — | PASS |
| a console permissive naming a channel that does not exist → “ok uses "PX", which is not a channel, a constant, a stand valve or a setpoint” | true | simulation.console.permissives[0] (p): ok uses "PX", which is not a channel, a constant, a stand valve or a setpoint | — | PASS |
| a console redline on a channel with no redline of its own, and no limit → “P_AMB has no hi redline of its own: give a limit” | true | simulation.console.redlines[0]: P_AMB has no hi redline of its own: give a limit | — | PASS |
| a preset of a mode that does not exist → “mode "meltdown" is not a failure mode with symptoms” | true | simulation.presets[0] (x): mode "meltdown" is not a failure mode with symptoms | — | PASS |
| a preset setting a knob its mode does not have → “mode loadcell has no knob "colour"” | true | simulation.presets[0] (x): mode loadcell has no knob "colour" | — | PASS |

### ✅ Lua errors in the model and in symptom scripts name their place; an error at run time is reported once

_The model and the symptoms are code someone typed. A syntax error must say where and refuse the simulation; an error while it runs must be reported, not stop the data._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the solid motor’s Lua compiles | none | none | exact | PASS |
| the biprop’s Lua compiles | none | none | exact | PASS |
| a syntax error in the model names simulation.model | true | simulation.model:36: <name> or '...' expected near 'if' | — | PASS |
| a model without step() is refused | true | simulation.model: it must define a function step() | — | PASS |
| a syntax error in a symptom names the mode, the script and line 3 | true | failures.modes[6] (throat-erosion).symptoms.physics:3: unexpected symbol near 'end' | — | PASS |
| a run-time error is reported once (not every step) | 1 | 1 | exact | PASS |
| … naming the mode and the sensor | true | failures.modes[7] (loadcell).symptoms.sensors:1: no sensor "LC_X" | — | PASS |
| … and the data keeps coming | true | 4500 values | — | PASS |

### ✅ The sequence and the samples: the firing command on its exact sample, readings in range, tones at their frequency, the same run from the same seed

_The Game Master writes the firing command from the spec’s phases and fills in the samples between model steps. The command must change on the sample its phase starts, a reading must never leave its transducer’s range, a tone must come out at its frequency, and a run must be reproducible._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| IGN_CMD first on: sample (1.5 s × 5 kHz) | 7500 | 7500 | exact | PASS |
| … and exactly 1 for the whole 3.7 s fire phase | true | true | — | PASS |
| … then 0 | 0 | 0 | exact | PASS |
| samples outside their sensor’s range | 0 | 0 | exact | PASS |
| ACC_RAD in the burn: a tone at 180 Hz (amplitude about 4 g) | true | 4.08 g | — | PASS |
| … and not at 200 Hz | true | 0.02 g | — | PASS |
| the same seed gives the same samples | true | identical | — | PASS |

### ✅ A failure starts and ends when its timing says

_The Game Master can start a failure now, when the engine is firing, or at the next ignition, after a delay, ramp it in, and end it after a time or at shutdown. The lifecycle runs in Lua, step by step, so the start lands on the model step the firing command turns on._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| at 1 s, next ignition: armed | armed | armed | exact | PASS |
| active since the command came on: 0.5 s | 0.5 | 0.5 | ± 1.0000e-9 | PASS |
| a 2 s ramp, 0.5 s in: level 0.25 | 0.25 | 0.25 | ± 1.0000e-9 | PASS |
| lasting 1 s: ended after 1 s | ended | ended | exact | PASS |
| ending at shutdown: ended when the command went off | ended | ended | exact | PASS |
| … after 1.699 s (from 3.501 s to 5.2 s) | 1.699 | 1.699 | ± 1.0000e-6 | PASS |
| clear all: none left live | none | none | exact | PASS |

### ✅ Two healthy firings raise no anomaly in the detector

_The model alone, simulated from the spec through the GPU into the spec’s failure library, must look healthy to it: two passes of the sequence, a fresh motor each, with the thermocouples still warm from the first._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| anomalies | none | none | exact | PASS |
| Lua errors | none | none | exact | PASS |
| firings logged | 2 | 2 | exact | PASS |

> Milestones: IGN-CMD on: firing · Steady firing: PC 789 psia, LC-F 2647 N, F (lbf) 595 lbf · IGN-CMD off: firing lasted 3.70 s, peak PC 999 psia · IGN-CMD on: firing · Steady firing: PC 789 psia, LC-F 2647 N, F (lbf) 595 lbf · IGN-CMD off: firing lasted 3.70 s, peak PC 998 psia

### ✅ Every failure the Game Master injects is found, and its cause judged, by the spec’s own rules

_This closes the loop the spec promises: the symptoms the Game Master produces are what the failure library looks for. Each failure is injected into a simulated run; the rule must open, and the true cause must come out likely, or, where the sensors cannot tell it from another, possible and never ruled out._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| TC-NOZ open circuit (burn-out to full scale): rail:TC_NOZ opens, sensor-open@TC-NOZ is | likely | likely | exact | PASS |
| P-AMB open circuit to the bottom of its range: rail:P_AMB opens, sensor-open@P-AMB is | likely | likely | exact | PASS |
| PC frozen in the burn: frozen:PC opens, sensor-frozen@PC is | likely | likely | exact | PASS |
| the DAQ stalls in the burn: frozen:LC_F opens, daq-fault is | likely | likely | exact | PASS |
| the DAQ drops out: rail:TC_FWD opens, daq-fault is | likely | likely | exact | PASS |
| … and the log’s peak PC is the igniter’s pop, not a burn | true | IGN-CMD off: firing lasted 3.70 s, peak PC 41 psia | — | PASS |
| a dud igniter: hang-fire opens, igniter is | likely | likely | exact | PASS |
| an open firing circuit: hang-fire opens, firing-circuit is | possible | possible | exact | PASS |
| … and nothing else is judged likely | true | ?igniter ?firing-circuit −sensor-bias@PC | — | PASS |
| a PC transducer reading 98 % low: hang-fire opens, sensor-bias@PC is | likely | likely | exact | PASS |
| a load cell reading 30 % high: cf-high opens, loadcell@LC-F is | likely | likely | exact | PASS |
| throat erosion: cf-high opens, throat-erosion is | likely | likely | exact | PASS |
| an insulation breach in the burn: case-heating opens, insulation-breach is | likely | likely | exact | PASS |

> TC-NOZ open circuit (burn-out to full scale): +sensor-open@TC-NOZ −daq-fault (every other cause has been ruled out)

> P-AMB open circuit to the bottom of its range: +sensor-open@P-AMB −daq-fault (every other cause has been ruled out)

> PC frozen in the burn: +sensor-frozen@PC −daq-fault (every other cause has been ruled out)

> the DAQ stalls in the burn: −sensor-frozen@LC-F +daq-fault (every other cause has been ruled out)

> the DAQ drops out: −sensor-open@TC-FWD +daq-fault (every other cause has been ruled out)

> a dud igniter: +igniter −firing-circuit −sensor-bias@PC (PC rose to 41.0 psia after the command: the igniter fired but did not light the grain)

> an open firing circuit: ?igniter ?firing-circuit −sensor-bias@PC

> a PC transducer reading 98 % low: −igniter −firing-circuit +sensor-bias@PC (thrust reads 282.6 N: the motor is burning and PC does not see it)

> a load cell reading 30 % high: −throat-erosion +loadcell@LC-F −sensor-bias@PC (thrust reads 3258.5 N, over its 3050.0 N band, with PC in its band)

> throat erosion: +throat-erosion ?loadcell@LC-F ?sensor-bias@PC (PC fell 26 % in 2 s, steadily, while Cf rose)

> an insulation breach in the burn: +insulation-breach −sensor-bias@TC-AFT (PC dropped 11 % in 1 s: gas is escaping)

### ✅ The model’s helpers: bandnoise() wanders with unit σ, and scale() multiplies everything a sensor reports

_bandnoise(hz, q) is the model’s source of slow random wander (the biprop’s cavitation flicker and helium bubbles), and scale(id, k) is how a gain error reaches a sensor’s noise, tones and resonances as well as its value. Both are measured on the solid motor’s simulation._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| PC mean over 40 s (500 + 10 × wander) | 500 | 500.00215 | ± 1.5 | PASS |
| PC σ = 10 × the wander’s unit σ | 10 | 9.8494034 | ± 4 % | PASS |
| ACC_RAD scaled ×2: largest |scaled − 2 × plain| over a second of the burn (g) | 0 | 0 | ± 0.001 | PASS |

### ✅ The simulation runs far faster than real time

_The Game Master runs in a worker and streams live. A second of the solid motor (9 channels at 5 kHz, 1,000 Lua model steps) must take a small part of a second to make, and a second of the biprop well under one._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| under 100 ms per simulated second | true | 8.7 ms | — | PASS |
| the biprop: under 300 ms per simulated second | true | 66.1 ms | — | PASS |

> 8.7 ms of work per simulated second

> The biprop (16 channels at 20 kHz, 4,000 Lua model steps a second): 66.1 ms of work per simulated second

## 19 · Failure library and simulation editor

Subject: `src/hotfire/library/scripts-panel.ts, library-edit.ts`

### ✅ Every script of the three examples compiles, and a syntax error is named on the line Lua reports

_The editor lists every Lua script in the spec and checks each as it is typed. All of the examples' scripts must be listed and compile; a broken one must be reported with its line, as Lua 5.4 itself reports it, so the person can find it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| 100 lbf MMH/MON-3 bipropellant thruster: 176 scripts listed, those that do not compile | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): 37 scripts listed, those that do not compile | none | none | exact | PASS |
| 25 kN LOX/LH2 expander-cycle engine: 101 scripts listed, those that do not compile | none | none | exact | PASS |
| if x then⏎  y = 1⏎ | line 3: 'end' expected (to close 'if' at line 1) near <eof> | line 3: 'end' expected (to close 'if' at line 1) near <eof> | exact | PASS |
| x = = 1 | line 1: unexpected symbol near '=' | line 1: unexpected symbol near '=' | exact | PASS |
| return 1⏎x = 2 | line 2: <eof> expected near 'x' | line 2: <eof> expected near 'x' | exact | PASS |
| for i = 1 do end | line 1: ',' expected near 'do' | line 1: ',' expected near 'do' | exact | PASS |
| local function (a) end | line 1: <name> expected near '(' | line 1: <name> expected near '(' | exact | PASS |
| a script that compiles | compiles | compiles | exact | PASS |

### ✅ The live note names the same line and error as the spec checks, for every kind of script

_The editor checks a script as it is typed; the spec checks, the detector and the Game Master compile it again. They must agree, or the person is sent to a line that is not the one at fault. A missing end is the case that used to differ: wrapped in a function, Lua reported it on the wrapper's closing line, one past the script's last. Each case is a broken check, test or symptom; the spec checks' message, after its place, must equal the note._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| check, missing end: if command == 'on' then⏎  return 2 | line 2: 'end' expected (to close 'if' at line 1) near <eof> | line 2: 'end' expected (to close 'if' at line 1) near <eof> | exact | PASS |
| symptom, missing end | line 2: 'end' expected (to close 'if' at line 1) near <eof> | line 2: 'end' expected (to close 'if' at line 1) near <eof> | exact | PASS |
| check, only a function refuses ...: return select('#', ...) | line 1: cannot use '...' outside a vararg function near '...' | line 1: cannot use '...' outside a vararg function near '...' | exact | PASS |
| symptom, only a function refuses ... | line 1: cannot use '...' outside a vararg function near '...' | line 1: cannot use '...' outside a vararg function near '...' | exact | PASS |
| check, a bad expression: local x = = 1⏎return 0 | line 1: unexpected symbol near '=' | line 1: unexpected symbol near '=' | exact | PASS |
| symptom, a bad expression | line 1: unexpected symbol near '=' | line 1: unexpected symbol near '=' | exact | PASS |
| check, return not last: return 0⏎return 1 | line 2: <eof> expected near 'return' | line 2: <eof> expected near 'return' | exact | PASS |
| symptom, return not last | line 2: <eof> expected near 'return' | line 2: <eof> expected near 'return' | exact | PASS |

### ✅ The editor marks an error where Lua names it, and warns of names nothing defines, stray globals, unused locals and unknown channels

_A wavy line in the editor must sit on the fault. Lua reports a line and the token it stopped at but no column, so the token is marked only where the line has it once. luacheck then reads a script that compiles, knowing the API, the spec's constants and what the shared library or the model defines, so a typo'd name or a channel the spec lacks is caught before the script runs. Every script of the three examples must give no warning at all: a warning has to mean something._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| missing end: the last character | 'end' expected (to close 'if' at line 1) near <eof> @ "1" | 'end' expected (to close 'if' at line 1) near <eof> @ "1" | exact | PASS |
| a token the line has once | <eof> expected near 'x' @ "x" | <eof> expected near 'x' @ "x" | exact | PASS |
| a token the line has twice: the whole line | unexpected symbol near '=' @ "x = = 1" | unexpected symbol near '=' @ "x = = 1" | exact | PASS |
| 100 lbf MMH/MON-3 bipropellant thruster: warnings | none | none | exact | PASS |
| 98 mm solid rocket motor (static fire): warnings | none | none | exact | PASS |
| 25 kN LOX/LH2 expander-cycle engine: warnings | none | none | exact | PASS |
| a typo in an API name | accessing undefined variable 'mm' @ "mm" | accessing undefined variable 'mm' @ "mm" | exact | PASS |
| a global set by mistake, on line 1 (the hidden function header does not shift it) | setting non-standard global variable 'peakSeen' @ "peakSeen" | setting non-standard global variable 'peakSeen' @ "peakSeen" | exact | PASS |
| a local never used | unused variable 'spare' @ "spare" | unused variable 'spare' @ "spare" | exact | PASS |
| a channel the spec does not have | no channel "PCC" in this spec @ "PCC" | no channel "PCC" in this spec @ "PCC" | exact | PASS |
| … but not a word in a string or a comment | none | none | exact | PASS |
| the library's helpers, the API, constants and ch: none | none | none | exact | PASS |
| a check redefining an argument it cannot see: none | none | none | exact | PASS |

> 266 scripts read, none with a warning.

### ✅ Completions offer what the script can use: its arguments, the API of its side, the spec's channels, constants and knobs

_A detector script and a Game Master script see different APIs; inside a string the useful word is a channel id; after p. it is one of the failure's knobs. Offering the other side's names, or derived channels to out(), would invite a script that fails when it runs._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a check: the arguments and a few of the detector's names | ch, now, m, slope, likely | ch, now, m, slope, likely | exact | PASS |
| … in a string: channel ids, the derived OF among them | true | true | exact | PASS |
| … after cutoff. | ago, onFor, before | ago, onFor, before | exact | PASS |
| … after math.fl | abs, ceil, exp, floor, fmod, huge, log, max, maxinteger, min, mininteger, modf, pi, random, randomseed, sin, cos, tan, asin, acos, atan, sqrt, tointeger, type, ult | abs, ceil, exp, floor, fmod, huge, log, max, maxinteger, min, mininteger, modf, pi, random, randomseed, sin, cos, tan, asin, acos, atan, sqrt, tointeger, type, ult | exact | PASS |
| … in a comment: nothing | nothing | nothing | exact | PASS |
| … a constant, with its value | 0.00028 m² | 0.00028 m² | exact | PASS |
| a symptom: its arguments and the Game Master's names | level, age, p, mem, out, pin | level, age, p, mem, out, pin | exact | PASS |
| … after p.: sensor-open's knobs | channel, rail | channel, rail | exact | PASS |
| … in out(': sensors only, not OF | false | false | exact | PASS |
| the model: step() is offered | true | true | exact | PASS |
| a note on hover: slope | slope(id, overS) | slope(id, overS) | exact | PASS |
| … cutoff.before | cutoff.before(id) | cutoff.before(id) | exact | PASS |

### ✅ Go to definition and rename follow Lua's scoping, and a shared helper renamed everywhere leaves a spec that runs

_The editor's right-click menu goes to where a name is declared and renames it where it means the same thing. A text search would rename a local's namesake in another function, or a word in a string; this follows Lua's own scopes, from luacheck's parser. A name defined by the shared library is renamed in every script that uses it, so the detector still finds it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the outer r: its places (line:name) | 1:r 4:r 5:r | 1:r 4:r 5:r | exact | PASS |
| the loop's own r | 2:r 2:r 2:r | 2:r 2:r 2:r | exact | PASS |
| f's argument r, and where it is declared | 3:r 3:r declared at 3:r | 3:r 3:r declared at 3:r | exact | PASS |
| q, declared in a repeat and read by its until | 4:q 4:q | 4:q 4:q | exact | PASS |
| places counted after a non-ASCII comment (→, σ) | m | m | exact | PASS |
| a check's ch: bound to the hidden argument | ch ref hidden declaration: true | ch ref hidden declaration: true | exact | PASS |
| a script that does not parse | null | null | exact | PASS |
| a script with no names at all parses: an empty list, not "does not compile" | [] | [] | exact | PASS |
| … and a check with none: only its hidden arguments | ch (hidden), now (hidden) | ch (hidden), now (hidden) | exact | PASS |
| a new name: 2fast | A Lua name is letters, digits and _, not starting with a digit. | A Lua name is letters, digits and _, not starting with a digit. | exact | PASS |
| a new name: end | end is a Lua keyword. | end is a Lua keyword. | exact | PASS |
| a new name: slope | slope is already a name every script sees. | slope is already a name every script sees. | exact | PASS |
| a new name: throatArea | throatArea is already a name every script sees. | throatArea is already a name every script sees. | exact | PASS |
| a new name: BANDS | BANDS is already defined by the shared library. | BANDS is already defined by the shared library. | exact | PASS |
| a new name: ratio | ratio is already used where this is. | ratio is already used where this is. | exact | PASS |
| a new name: pcShare | fine | fine | exact | PASS |
| scripts that use pcRatio, the library among them | true | true | exact | PASS |
| pcRatio named nowhere in the Lua | false | false | exact | PASS |
| the spec passes every check, the Lua compiling | none | none | exact | PASS |
| the library now defines pcShare, not pcRatio | true false | true false | exact | PASS |
| … and luacheck finds no name left undefined | none | none | exact | PASS |

> pcRatio renamed to pcShare in 21 places across 17 scripts.

### ✅ Find all references lists every place a name means the same thing, script by script, with its line

_The menu's list is how a person sees what an edit would touch, so it must agree with the rename: the shared library's helper in every detector script that uses it, a channel id in quotes in the scripts of both sides, a failure's knob in its own two symptom scripts, and a local in its script alone. Each entry's line and text must be the script's own._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| pcRatio: places and scripts (as the rename found) | 21 in 17 | 21 in 17 | exact | PASS |
| … the open script first, then the spec order | failures.rules.8.check | failures.rules.8.check | exact | PASS |
| … every entry is the name at its place | true | true | exact | PASS |
| … its first entry | pc-low · check line 1: local r = pcRatio() | pc-low · check line 1: local r = pcRatio() | exact | PASS |
| 'PC' in quotes: found on both sides | detector and simulation | detector and simulation | exact | PASS |
| … each an exact quoted PC, never PC_ or a word in a comment | true | true | exact | PASS |
| p.channel: only sensor-open's own scripts | true | true | exact | PASS |
| the local r: its script alone | 6 in 1: lines 1, 2, 3, 4, 5, 6 | 6 in 1: lines 1, 2, 3, 4, 5, 6 | exact | PASS |
| a script that does not compile is named, not silently passed over | pinned:{ch} · check | pinned:{ch} · check | exact | PASS |

### ✅ The outline lists a script's functions, tables and variables where they are, and the picker's matching puts the likely one first

_The outline beside the editor and the Go to symbol picker are how a person finds their way in a long script such as the biprop's shared library. Each entry must name what the script defines, with its arguments and at its own line, nested under the table or function it belongs to; a script that does not compile keeps its last outline rather than showing nothing. The picker's ranking must put a name that starts with the typed letters, or has them at its word starts, ahead of one that merely contains them._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| kinds, names, arguments, depth and line | global BANDS@1; >field BANDS.low@1; >field BANDS.high@1; local SIDE@2; local function helper(a, b)@3; method M.go(x)@4; method obj:run(...)@5; >local function inner()@6; function late()@10; local s@11; function after()@11 | global BANDS@1; >field BANDS.low@1; >field BANDS.high@1; local SIDE@2; local function helper(a, b)@3; method M.go(x)@4; method obj:run(...)@5; >local function inner()@6; function late()@10; local s@11; function after()@11 | exact | PASS |
| each entry points at its name (after non-ASCII text too) | BANDS low high SIDE helper go run inner late s after | BANDS low high SIDE helper go run inner late s after | exact | PASS |
| a script that does not parse | null | null | exact | PASS |
| a script with no symbols | [] | [] | exact | PASS |
| … pcRatio, at its line | function pcRatio() line 120: function pcRatio() | function pcRatio() line 120: function pcRatio() | exact | PASS |
| the solid motor's model: its functions | restart, init, curve, cf, step | restart, init, curve, cf, step | exact | PASS |
| "pcr": the start of the name first | pcRatio, pcRough, flowPcRatio | pcRatio, pcRough, flowPcRatio | exact | PASS |
| "nl": word starts | no-light · physics, cell-high · test: no-light, channel | no-light · physics, cell-high · test: no-light, channel | exact | PASS |
| letters out of order: no match | none | none | exact | PASS |
| the matched letters, for bolding | 0,1,2 | 0,1,2 | exact | PASS |

> The biprop's shared library: 109 entries, 52 of them functions.

### ✅ Renaming a failure mode renames it in every rule, quick anomaly and schematic part that names it

_A failure mode is named from three other places. If renaming it on the page left one of them behind, the spec would fail its checks, or worse, a part would stop linking to its failure._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| places renamed | 6 | 6 | exact | PASS |
| rules, presets and parts that name the new id | flow-low:{ch}, pulse-short; fuel-starvation; feed-ox, feed-fu, injector | flow-low:{ch}, pulse-short; fuel-starvation; feed-ox, feed-fu, injector | exact | PASS |
| the old id is named nowhere | false | false | exact | PASS |
| the spec passes every check | none | none | exact | PASS |

> clog is named by rules flow-low:{ch}, pulse-short, the quick anomaly fuel-starvation and parts feed-ox, feed-fu, injector.

### ✅ Deleting a failure mode removes every mention of it, and says what went

_Deleting a cause must not leave a rule pointing at nothing. Its candidates, the quick anomalies that inject it and the parts that link to it go with it, and the page lists each one._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| what went with it | 6 | 6 | exact | PASS |
| the id is named nowhere | false | false | exact | PASS |
| the spec passes every check | none | none | exact | PASS |

> Removed with it: its candidate in rule flow-low:{ch}; its candidate in rule pulse-short; the quick anomaly Fuel starvation; its link from part feed-ox; its link from part feed-fu; its link from part injector.

### ✅ Rules added, given a cause, duplicated, moved and deleted on the page keep the spec valid, or name what is missing

_A new rule starts as one that never fires (return 0) on one sensor. Each further step must leave either a valid spec or exactly the one problem the person has to fix, and an each rule duplicated must get ids of its own._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a new rule: problems | none | none | exact | PASS |
| … its id, channel and check | new-rule on PC: return 0 | new-rule on PC: return 0 | exact | PASS |
| a candidate with no because yet | failures.rules[27] (new-rule).candidates[0]: needs a because: how this failure would cause the anomaly | failures.rules[27] (new-rule).candidates[0]: needs a because: how this failure would cause the anomaly | exact | PASS |
| … once it says why | none | none | exact | PASS |
| a duplicated each rule: its id and place | pinned:copy:{ch} at 1 | pinned:copy:{ch} at 1 | exact | PASS |
| … problems | none | none | exact | PASS |
| … and its Lua compiles with the rest | none | none | exact | PASS |
| moved up one | pinned:copy:{ch} at 0, pinned:{ch} after it | pinned:copy:{ch} at 0, pinned:{ch} after it | exact | PASS |
| both deleted: the rules are as they were | pinned:{ch},glitch:{ch},frozen:{ch},noisy:{ch},noisy:{ch},noisy:{ch},noisy:{ch},noisy:{ch},pc-low,thrust-low,thrust-high,flow-low:{ch},flow-high:{ch},tank-high:{ch},tank-low:{ch},flow-shut:{ch},burning-shut,temp-high:{ch},no-heating,cell-high,cell-rising,thrust-ringing,vib-tone,hard-start,slow-cutoff,pulse-short,pc-dropout | pinned:{ch},glitch:{ch},frozen:{ch},noisy:{ch},noisy:{ch},noisy:{ch},noisy:{ch},noisy:{ch},pc-low,thrust-low,thrust-high,flow-low:{ch},flow-high:{ch},tank-high:{ch},tank-low:{ch},flow-shut:{ch},burning-shut,temp-high:{ch},no-heating,cell-high,cell-rising,thrust-ringing,vib-tone,hard-start,slow-cutoff,pulse-short,pc-dropout | exact | PASS |
| … count | 27 | 27 | exact | PASS |

### ✅ A failure mode added on the page asks for exactly what it lacks, and each kind of knob starts valid

_The page fills in what it can and leaves the words to the person: a new mode needs its summary, and once the Game Master can inject it, its clues. A knob switched between number, choice and sensor gets the fields that type needs, already valid._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a new mode: problems | failures.modes[21] (new-failure): needs a summary: what it is and how it shows | failures.modes[21] (new-failure): needs a summary: what it is and how it shows | exact | PASS |
| … with symptoms | failures.modes[21] (new-failure).symptoms: needs clues: what an operator should be able to spot | failures.modes[21] (new-failure).symptoms: needs clues: what an operator should be able to spot | exact | PASS |
| … with clues | none | none | exact | PASS |
| two knobs added: their keys | amount, amount_2 | amount, amount_2 | exact | PASS |
| the second knob as a number: problems | none | none | exact | PASS |
| the second knob as a choice: problems | none | none | exact | PASS |
| the second knob as a channel: problems | none | none | exact | PASS |
| choice options as text and back | ox: Oxidiser, fu: Fuel, both | ox: Oxidiser, fu: Fuel, both | exact | PASS |
| no longer simulating hard-start also removes its quick anomaly | the quick anomaly Hard start | the quick anomaly Hard start | exact | PASS |
| … problems | none | none | exact | PASS |

### ✅ Phases added, moved and deleted on the page keep the test sequence valid, and a phase named in Lua is found

_A spec with no simulation gets a minimal one the Game Master can run. A new phase starts as one second of no firing with an id of its own. Renaming a phase does not reach into Lua, so the page names every script that still quotes the old id._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a simulation started from nothing: problems | none | none | exact | PASS |
| … and the Game Master runs it | none | none | exact | PASS |
| a new phase | phase "PHASE" 1 s, command 0 | phase "PHASE" 1 s, command 0 | exact | PASS |
| … problems | none | none | exact | PASS |
| a second one gets its own id | phase_2 | phase_2 | exact | PASS |
| moved up one | prefire,burn,coast,pulse,phase,purge,phase_2 | prefire,burn,coast,pulse,phase,purge,phase_2 | exact | PASS |
| moved past the top stays at the top | 0 phase,prefire,burn,coast,pulse,purge,phase_2 | 0 phase,prefire,burn,coast,pulse,purge,phase_2 | exact | PASS |
| both deleted: the phases are as they were | prefire,burn,coast,pulse,purge | prefire,burn,coast,pulse,purge | exact | PASS |
| the biprop names no phase id in its Lua | 0,0,0,0,0 | 0,0,0,0,0 | exact | PASS |
| … one that does is found | the model | the model | exact | PASS |
| … and only by its whole id | none | none | exact | PASS |
| the edited spec still runs | none | none | exact | PASS |

### ✅ Quick anomalies added, pointed at another mode, moved and deleted on the page keep the spec valid

_A new quick anomaly injects the first simulated failure mode that has none yet. Pointing one at another mode drops the knob values that mode does not have, so the spec never names a knob that does not exist._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a new quick anomaly | hard-start:hard-start,fuel-starvation:clog,sensor-open:sensor-open | hard-start:hard-start,fuel-starvation:clog,sensor-open:sensor-open | exact | PASS |
| … its button | Sensor open circuit | Sensor open circuit | exact | PASS |
| … problems | none | none | exact | PASS |
| clog → leak keeps only the knobs a leak has | side,location | side,location | exact | PASS |
| … problems | none | none | exact | PASS |
| … → hard-start: no knob of the clog is left | {} | {} | exact | PASS |
| … problems | none | none | exact | PASS |
| moved to the top | 0 sensor-open:sensor-open,hard-start:hard-start,fuel-starvation:hard-start | 0 sensor-open:sensor-open,hard-start:hard-start,fuel-starvation:hard-start | exact | PASS |
| … and the Game Master runs it | none | none | exact | PASS |
| all deleted: the spec has no presets list | false | false | exact | PASS |
| … problems | none | none | exact | PASS |
| with nothing to inject, none is added | -1 | -1 | exact | PASS |

### ✅ The firing log wording edited on the page falls back field by field to the defaults the form shows

_The form shows each default greyed: the firing command's tag with on, off and pulsing, and the first three headline channels. Each field set replaces only its own words, and a channel the spec does not have is refused._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the solid motor, no wording of its own | IGN-CMD on | IGN-CMD off | IGN-CMD pulsing | PC, LC_F, F_LBF | IGN-CMD on | IGN-CMD off | IGN-CMD pulsing | PC, LC_F, F_LBF | exact | PASS |
| the biprop, in its own words | Main valve opened | Main valve closed | Main valve pulsing | PC, LC_F, OF | Main valve opened | Main valve closed | Main valve pulsing | PC, LC_F, OF | exact | PASS |
| only the off wording set | IGN-CMD on | Igniter safed | IGN-CMD pulsing | IGN-CMD on | Igniter safed | IGN-CMD pulsing | exact | PASS |
| … problems | none | none | exact | PASS |
| a steady channel the spec does not have | failures.episodes.steady: no channel "NOPE" | failures.episodes.steady: no channel "NOPE" | exact | PASS |
| a negative firing time is refused | true | failures.steadyAfter: must be a number of seconds ≥ 0 | failures.episodes.steady: no channel "NOPE" | — | PASS |

## 20 · Lua modules, the Lua project and GitHub

Subject: `src/hotfire/library/lua-import.ts, script-project.ts, zip.ts, github.ts, git-sync.ts; src/shared/spec/lua-modules.ts`

### ✅ A module is checked like any script, and loaded only on the side it is for

_A script loads a module with require. The detector and the Game Master each put the spec's modules for their side in package.preload before any script runs, so the shared library and the model can require one at their top. A module for the other side must not be found, and one that does not compile must be named by its place, as every other script is._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| spec problems | none | none | exact | PASS |
| the detector: the library requires it at its top | none | none | exact | PASS |
| the Game Master: the model requires it at its top | none | none | exact | PASS |
| loaded for the Game Master only: the detector's require fails | failures.library:1: module 'util.stats' not found: no field package.preload['util.stats'] | failures.library:1: module 'util.stats' not found: no field package.preload['util.stats'] | exact | PASS |
| … and the Game Master still has it | none | none | exact | PASS |
| loaded for the detector only: the model fails | simulation.model:1: module 'util.stats' not found: no field package.preload['util.stats'] | simulation.model:1: module 'util.stats' not found: no field package.preload['util.stats'] | exact | PASS |
| a module that does not compile, named by its place | lua.modules[0] (util.stats):2: unexpected symbol near 'return' | lua.modules[0] (util.stats):2: unexpected symbol near 'return' | exact | PASS |
| a bad name, a name of one of Lua's own libraries, a duplicate and a bad side | lua.modules[1] (bad name): name must be Lua names joined by dots, as require names it: "json", "pl.utils" | lua.modules[2] (string): "string" is one of Lua's own libraries | lua.modules[3] (ok.name): duplicate module name "ok.name" | lua.modules[4] (x): side must be "both", "detector" or "simulation" | lua.modules[1] (bad name): name must be Lua names joined by dots, as require names it: "json", "pl.utils" | lua.modules[2] (string): "string" is one of Lua's own libraries | lua.modules[3] (ok.name): duplicate module name "ok.name" | lua.modules[4] (x): side must be "both", "detector" or "simulation" | exact | PASS |

### ✅ The editor knows the modules: require completes their names and marks one the spec does not have

_A require of a module that is not in the spec, or that is loaded only for the other side, fails when the script runs: the editor must say so where it is typed. Lua's own libraries need no module. Renaming a module rewrites every require of it, and nothing else._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a module the spec has, and Lua's own | none | none | exact | PASS |
| a module it does not have | no module "util.stat" in this spec @ "util.stat" | no module "util.stat" in this spec @ "util.stat" | exact | PASS |
| the Game Master's module, from a check | the module "gm.noise" is loaded only for the Game Master: set it to both @ "gm.noise" | the module "gm.noise" is loaded only for the Game Master: set it to both @ "gm.noise" | exact | PASS |
| … not in a comment | none | none | exact | PASS |
| after require ' in a check: the detector's modules | util.stats | util.stats | exact | PASS |
| … in the model: both | util.stats, gm.noise | util.stats, gm.noise | exact | PASS |
| a module is listed with the scripts | lua.modules.0.code=util.stats, lua.modules.1.code=gm.noise | lua.modules.0.code=util.stats, lua.modules.1.code=gm.noise | exact | PASS |
| a module is plain Lua: its own globals, no warning | none | none | exact | PASS |
| … and the API is not there | accessing undefined variable 'm' | accessing undefined variable 'm' | exact | PASS |
| renamed: requires changed | 2 | 2 | exact | PASS |
| … the library | local st = require 'hf.stats' -- 'util.stats' in a comment ⏎ local other = require 'util.statsx' | local st = require 'hf.stats' -- 'util.stats' in a comment ⏎ local other = require 'util.statsx' | exact | PASS |
| … the model | local st = require("hf.stats") | local st = require("hf.stats") | exact | PASS |
| … the module | hf.stats | hf.stats | exact | PASS |

### ✅ Imported files are named the way Lua's require finds them, and a library's tests and examples are left out

_A library's files become modules named from their path (pl/utils.lua is pl.utils, pl/init.lua is pl), without the lua/ or src/ folder many keep them in. Tests, specs, examples and build scripts are not part of it. A licence stated in a file's header is kept with it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| stats.lua | stats | stats | exact | PASS |
| pl/utils.lua | pl.utils | pl.utils | exact | PASS |
| pl/init.lua | pl | pl | exact | PASS |
| src/pl/path.lua | pl.path | pl.path | exact | PASS |
| lua/json.lua | json | json | exact | PASS |
| README.md | not a module | not a module | exact | PASS |
| bad-name.lua | not a module | not a module | exact | PASS |
| library files of a repository | pl/utils.lua, pl/data.lua | pl/utils.lua, pl/data.lua | exact | PASS |
| an MIT header | MIT | MIT | exact | PASS |
| … BSD-3-Clause | BSD-3-Clause | BSD-3-Clause | exact | PASS |
| … none: a word MIT with no licence nearby |  |  | exact | PASS |
| a folder picked | init, sub.two (MIT) | init, sub.two (MIT) | exact | PASS |
| … skipped | mylib/test/two_test.lua, mylib/readme.txt | mylib/test/two_test.lua, mylib/readme.txt | exact | PASS |
| added, then the same and a new version | b,a | same a · replaced b | b,a | same a · replaced b | exact | PASS |
| … sorted by name, keeping their side | a:detector:2 b:detector:new | a:detector:2 b:detector:new | exact | PASS |

### ✅ A library from GitHub is read at the commit its branch or tag is at, and says so

_A module imported from GitHub keeps the repository, the path, the branch or tag asked for and the commit it was at, and the repository's licence, so it can be checked against its source and updated on purpose. A folder brings every library file under it. Every request goes to api.github.com._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a file at a tag | stats · acme/luastats/src/stats.lua @ v1.2 = c0ffee · MIT | stats · acme/luastats/src/stats.lua @ v1.2 = c0ffee · MIT | exact | PASS |
| … its code | -- stats
return { n = 1 } | -- stats
return { n = 1 } | exact | PASS |
| a folder: named from the folder down | pl=src/pl/init.lua, pl.utils=src/pl/utils.lua | pl=src/pl/init.lua, pl.utils=src/pl/utils.lua | exact | PASS |
| … its tests left out | spec/utils_spec.lua | spec/utils_spec.lua | exact | PASS |
| … no licence file: none claimed | none | none | exact | PASS |
| every request went to api.github.com | 0 | 0 | exact | PASS |
| acme/pl | acme/pl   repo | acme/pl   repo | exact | PASS |
| https://github.com/acme/pl.git | acme/pl   repo | acme/pl   repo | exact | PASS |
| https://raw.githubusercontent.com/acme/pl/main/src/pl/init.lua | acme/pl main src/pl/init.lua file | acme/pl main src/pl/init.lua file | exact | PASS |
| https://github.com/acme/pl/tree/dev | acme/pl dev  repo | acme/pl dev  repo | exact | PASS |

### ✅ The scripts are a Lua project of their own under lua/, named from ids, with what an external editor needs

_One .lua file per script, named from the rule's or mode's id (so a diff shows what changed, not what moved), in lua/ inside the spec's project, with configs for lua-language-server and luacheck that declare the API, the constants and the channel ids, and a README: open lua/ in an editor and the scripts are checked. Those are written from the spec and are not read back: the project reads back to the same spec without them._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a file for every script with Lua | 152 | 152 | exact | PASS |
| … and the rest of the Lua project | .luacheckrc, .luarc.json, README.md, scripts.json, types/hotfire.lua | .luacheckrc, .luarc.json, README.md, scripts.json, types/hotfire.lua | exact | PASS |
| a rule named from its id | 27 | 27 | exact | PASS |
| a module in its folder | true | true | exact | PASS |
| a file name from an id | pinned_ch | pinned_ch | exact | PASS |
| the same spec, the same files (no date in them) | same | same | exact | PASS |
| types/hotfire.lua compiles | compiles | compiles | exact | PASS |
| … declares the channel ids | true | ---@meta
-- HotFire's Lua API for biprop-100lbf, for lua-language-server: generated with the scripts, not run.
-- Detector: the shared library, checks and tests. Game Master: the model and the symptoms.

---A channel id of biprop-100lbf.
---@alias ChannelId "PC"|"PINJ_OX"|"PINJ_FU"|"PT_OX"|"PT_FU"|" | — | PASS |
| … and the constants | true | throatArea, minFlow, g0, psiToPa, oxNominal, fuNominal, pcNominal | — | PASS |
| .luacheckrc compiles | compiles | compiles | exact | PASS |
| .luarc.json: Lua 5.4, modules on the path (from lua/) | Lua 5.4 modules/?.lua modules/?/init.lua | Lua 5.4 modules/?.lua modules/?/init.lua | exact | PASS |
| read back: problems | none | none | exact | PASS |
| … the same spec | same | same | exact | PASS |
| … an edited editor config changes nothing | same | same | exact | PASS |
| … problems | none | none | exact | PASS |

### ✅ A zip made in the page opens with its names and bytes intact, and a damaged one is refused

_The export is a standard zip (deflated where that is smaller, UTF-8 names). Reading one checks every file against its CRC-32, so a damaged zip is refused rather than half imported._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| CRC-32 of "123456789" | cbf43926 | cbf43926 | exact | PASS |
| smaller than its files (deflated) | true | 379 bytes for 3209 | — | PASS |
| read back | [{"path":"a.lua","text":"return 1\n"},{"path":"modules/ünï/cödé.lua","text":"-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n"},{"path":"empty.lua","text":""}] | [{"path":"a.lua","text":"return 1\n"},{"path":"modules/ünï/cödé.lua","text":"-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n-- °C, σ, ≥\n"},{"path":"empty.lua","text":""}] | exact | PASS |
| a damaged byte | a.lua is damaged (its checksum does not match) | a.lua is damaged (its checksum does not match) | exact | PASS |

### ✅ Files are compared three ways: here, on GitHub, and when they last agreed

_Git's own blob SHA-1 tells whether a file differs, without reading it. A file changed on one side only goes the other way; changed on both, it is a conflict, never overwritten without asking. Files in the repository that are not part of a project (a LICENSE) are left alone. After a pull or a push, the base moves to the new commit, except for a conflict still open._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| blob SHA of an empty file (as git hash-object) | e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 | e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 | exact | PASS |
| … of "hello⏎" | ce013625030ba8dba906f756967f9e9ca394464a | ce013625030ba8dba906f756967f9e9ca394464a | exact | PASS |
| … of "é⏎" (UTF-8) | c6003325155f475bd7c87731607525dce73be9cf | c6003325155f475bd7c87731607525dce73be9cf | exact | PASS |
| changed on GitHub, on both, deleted here, new here | b.lua:remote c.lua:both d.lua:local e.lua:local | b.lua:remote c.lua:both d.lua:local e.lua:local | exact | PASS |
| never synced: a file on both sides that differs is a conflict | a.lua:local b.lua:both c.lua:remote | a.lua:local b.lua:both c.lua:remote | exact | PASS |
| the same: nothing | none | none | exact | PASS |
| the next base: GitHub, but the open conflict keeps its old base | c2 {"a.lua":"1","b.lua":"X","c.lua":"0","d.lua":"4","LICENSE":"L"} | c2 {"a.lua":"1","b.lua":"X","c.lua":"0","d.lua":"4","LICENSE":"L"} | exact | PASS |
| … pulled: the conflict is still one | c.lua:both d.lua:local e.lua:local | c.lua:both d.lua:local e.lua:local | exact | PASS |
| first connection: a file the same on both sides is the base | {"commit":"c1","files":{"a.lua":"1"}} | {"commit":"c1","files":{"a.lua":"1"}} | exact | PASS |
| … so editing it here is a change here, not a conflict | a.lua:local b.lua:both | a.lua:local b.lua:both | exact | PASS |
| a line diff with one line of context |  b|-c|+C| d| …| h|+i |  b|-c|+C| d| …| h|+i | exact | PASS |
| … its line numbers (old, new) | 2/2 3/ /3 4/4 / 8/8 /9 | 2/2 3/ /3 4/4 / 8/8 /9 | exact | PASS |
| … a new file | +x|+y | +x|+y | exact | PASS |

### ✅ A push is one commit on top of the commit last read, and the token goes only to api.github.com

_Committing makes a tree on the branch's tree (new and changed files written, deleted ones removed), a commit whose parent is the head as last read, then moves the branch without force: if the branch has moved on since, GitHub refuses and the page says to refresh, so no one's commit is lost. The token is sent as a bearer token to api.github.com and nowhere else._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| the new commit | cccc | cccc | exact | PASS |
| requests | POST /repos/acme/hf/git/trees · POST /repos/acme/hf/git/commits · PATCH /repos/acme/hf/git/refs/heads/main | POST /repos/acme/hf/git/trees · POST /repos/acme/hf/git/commits · PATCH /repos/acme/hf/git/refs/heads/main | exact | PASS |
| … the tree: on the head, a file written, one deleted | true scripts/library.lua="x = 1\n" scripts/rules/old/check.lua=null | true scripts/library.lua="x = 1\n" scripts/rules/old/check.lua=null | exact | PASS |
| … the commit: its parent the head | ["pppppppppppppppppppppppppppppppppppppppp"] | ["pppppppppppppppppppppppppppppppppppppppp"] | exact | PASS |
| … the branch moved without force | false | false | exact | PASS |
| … the token, on every request, to api.github.com only | true:Bearer tok true:Bearer tok true:Bearer tok | true:Bearer tok true:Bearer tok true:Bearer tok | exact | PASS |
| the branch moved on: refused | The branch has moved on since it was read: refresh and push again | The branch has moved on since it was read: refresh and push again | exact | PASS |
| no token, a private repository | No such repository, branch or file (a private repository needs a token) | No such repository, branch or file (a private repository needs a token) | exact | PASS |
| … and no token sent | none | none | exact | PASS |

## 21 · Per-sample rule triggers

Subject: `src/shared/spec/triggers.ts, src/hotfire/gpu/kernels/trigger.ts, src/hotfire/detect/spec-detector.ts`

### ✅ The GPU counts every sample a trigger holds on, exactly as float64 does

_Five triggers (one rule, an each rule's two copies, one on a derived channel, one that never holds) over 5,000 samples sent in chunks of 1,234 into a ring of 4,096, so a chunk ends inside a workgroup and the ring wraps. Each spike is far from its threshold, so float32 and float64 agree on every sample. The tally must give the same first and last sample and the same count as a float64 evaluation, and a readout must empty it: the next only counts what came after._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| triggers, each rule expanded | spike, hot:TC_FWD, hot:TC_AFT, thrust-lbf, never | spike, hot:TC_FWD, hot:TC_AFT, thrust-lbf, never | exact | PASS |
| … one test each in the shader | 5 | 5 | exact | PASS |
| spike: PC > 1000 | 257–4999 ×3 | 257–4999 ×3 | exact | PASS |
| hot:TC_FWD: TC_FWD > 500 and PC > minPc | 1000–1009 ×10 | 1000–1009 ×10 | exact | PASS |
| hot:TC_AFT: TC_AFT > 500 and PC > minPc | none | none | exact | PASS |
| thrust-lbf: F_LBF > 1000 | 2047–4100 ×10 | 2047–4100 ×10 | exact | PASS |
| never: PC < -1000 | none | none | exact | PASS |
| … a spike on the last sample is counted | 257–4999 ×3 | 257–4999 ×3 | exact | PASS |
| the next readout: only what came after (nothing held) | 0 | 0 | exact | PASS |
| after a reset, sample numbers start again | 5–5 ×1 | 5–5 ×1 | exact | PASS |

### ✅ A trigger times the anomaly its check opens, from the first sample of its run, and a check of 0 vetoes it

_Three rules with the trigger PC > 1000. 'spike' holds when the window's max is over 1000: with the trigger it opens at once, at the trigger's first sample (1,037), not after the default 0.2 s persist time, and its test runs in that same window. 'flat' holds only once the whole window is over 1000 (as a pinned sensor's check does): it opens a window later, but still at sample 1,037, where the trigger's run of hits began. 'veto' never holds, so the trigger alone opens nothing. With no more hits and the checks clear, both close after the rules' clear time (1 s)._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| spike | opened@1037 likely@1100 cleared@2300 | opened@1037 likely@1100 cleared@2300 | exact | PASS |
| flat: a window later, from where the run began | opened@1037 cleared@2300 | opened@1037 cleared@2300 | exact | PASS |
| veto: the check never held | none | none | exact | PASS |
| … spike: its check words it | error: Pc peaked at 1500.0 | error: Pc peaked at 1500.0 | exact | PASS |
| … its test ran as it opened | the check held | the check held | exact | PASS |
| without a trigger: the window, after its 0.2 s persist | opened@1100 | opened@1100 | exact | PASS |

### ✅ A trigger must be a formula that gives true or false, over channels and constants

_A trigger is checked like a derived channel: it must parse, give true or false, and name only channels and constants. {ch} needs an each list, and is filled in for each copy._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a comparison over a sensor, a derived channel and a constant | none | none | exact | PASS |
| {ch} in an each rule | none | none | exact | PASS |
| a number, not true or false | failures.rules[0] (r): trigger "PC + 1" must give true or false (a comparison) | failures.rules[0] (r): trigger "PC + 1" must give true or false (a comparison) | exact | PASS |
| a name that is not a channel | failures.rules[0] (r): trigger "PCX > 1" uses "PCX", which is not a channel or a constant | failures.rules[0] (r): trigger "PCX > 1" uses "PCX", which is not a channel or a constant | exact | PASS |
| {ch} with no each list | failures.rules[0] (r): the trigger uses {ch} but the rule has no each list | failures.rules[0] (r): the trigger uses {ch} but the rule has no each list | exact | PASS |
| a formula that does not parse | true | failures.rules[0] (r): trigger "PC >": the formula ends too soon (at character 5) | — | PASS |

## 22 · The engine spec as a project of files

Subject: `src/shared/spec/project.ts, examples.ts, examples/<name>/; src/hotfire/library/spec-project-panel.ts`

### ✅ A spec leaves as a folder of plain-text files and comes back exactly as it was

_Every part has its own file: the engine, the channels, the schematic, one file per failure mode and per rule, the simulation, and one .lua file per script in lua/. Read back, the files give the same spec, key for key and script for script (a script's last newline included). Every file is UTF-8 text that ends with a newline, and every .json file parses._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| biprop-100lbf: read back, problems | none | none | exact | PASS |
| biprop-100lbf: the same spec | same | same | exact | PASS |
| biprop-100lbf: it passes the checks | none | none | exact | PASS |
| biprop-100lbf: every file ends with a newline | all | all | exact | PASS |
| biprop-100lbf: every .json file parses | all | all | exact | PASS |
| biprop-100lbf: no tabs, no carriage returns | none | none | exact | PASS |
| solid-motor: read back, problems | none | none | exact | PASS |
| solid-motor: the same spec | same | same | exact | PASS |
| solid-motor: it passes the checks | none | none | exact | PASS |
| solid-motor: every file ends with a newline | all | all | exact | PASS |
| solid-motor: every .json file parses | all | all | exact | PASS |
| solid-motor: no tabs, no carriage returns | none | none | exact | PASS |
| expander-25kn: read back, problems | none | none | exact | PASS |
| expander-25kn: the same spec | same | same | exact | PASS |
| expander-25kn: it passes the checks | none | none | exact | PASS |
| expander-25kn: every file ends with a newline | all | all | exact | PASS |
| expander-25kn: every .json file parses | all | all | exact | PASS |
| expander-25kn: no tabs, no carriage returns | none | none | exact | PASS |
| the biprop: one file per failure mode | 21 | 21 | exact | PASS |
| … and per rule | 27 | 27 | exact | PASS |
| … five rules called noisy:{ch} (one per set of channels): five files | failures/rules/noisy_ch-2.json failures/rules/noisy_ch-3.json failures/rules/noisy_ch-4.json failures/rules/noisy_ch-5.json failures/rules/noisy_ch.json | failures/rules/noisy_ch-2.json failures/rules/noisy_ch-3.json failures/rules/noisy_ch-4.json failures/rules/noisy_ch-5.json failures/rules/noisy_ch.json | exact | PASS |
| … a rule file holds no Lua (its check is in lua/) | no check | no check | exact | PASS |
| … its check | true | true | exact | PASS |
| the single-file bundle still reads, to the same spec | same | same | exact | PASS |

> biprop-100lbf: 214 files: 62 JSON, 151 Lua; the longest is 580 lines

> solid-motor: 55 files: 26 JSON, 28 Lua; the longest is 174 lines

> expander-25kn: 131 files: 43 JSON, 87 Lua; the longest is 496 lines

### ✅ The examples HotFire ships are kept as projects, exactly as the writer writes them

_src/shared/spec/examples/<name>/ holds each example as its project. HotFire reads the built-in examples from those folders. Written again from what they read to, they give the same files, byte for byte, so the folders are always in the form a user would get from Export, and a change to the writer shows up here._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| biprop-100lbf: the folder has its files | true | 214 files | — | PASS |
| biprop-100lbf: written again, the files that differ | none | none | exact | PASS |
| solid-motor: the folder has its files | true | 55 files | — | PASS |
| solid-motor: written again, the files that differ | none | none | exact | PASS |
| expander-25kn: the folder has its files | true | 131 files | — | PASS |
| expander-25kn: written again, the files that differ | none | none | exact | PASS |

### ✅ A change to one part of the spec changes only that part’s file

_So a commit shows what was edited and two people editing different rules never conflict: a rule’s check is its own .lua file, a sensor’s unit is in channels/sensors.json, and a new rule is a new file (with its place in the order in failures/failures.json)._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a check edited | lua/rules/pc-low/check.lua | lua/rules/pc-low/check.lua | exact | PASS |
| a sensor’s unit | channels/sensors.json | channels/sensors.json | exact | PASS |
| a part of the drawing | schematic/parts.json | schematic/parts.json | exact | PASS |
| a rule added | failures/failures.json, failures/rules/new-rule.json, lua/rules/new-rule/check.lua, lua/rules/new-rule/tests/leak.lua | failures/failures.json, failures/rules/new-rule.json, lua/rules/new-rule/check.lua, lua/rules/new-rule/tests/leak.lua | exact | PASS |
| a phase of the test sequence | simulation/simulation.json | simulation/simulation.json | exact | PASS |
| a failure mode | failures/modes/sensor-open.json | failures/modes/sensor-open.json | exact | PASS |

### ✅ A project edited by hand reads as far as it can, and says what is wrong by file

_A zip of the folder (everything under one folder), Windows line endings, a rule file added without listing it, a module added under lua/modules/, and files that are no part of a project (a LICENSE) all read. A listed rule with no file, a missing check, a broken JSON file or a file that is not a project each give a message naming the file._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| a zip of the folder, CRLF: problems | none | none | exact | PASS |
| … the folder it was in | solid-motor/ | solid-motor/ | exact | PASS |
| … the same spec | same | same | exact | PASS |
| … a LICENSE is no part of it | LICENSE | LICENSE | exact | PASS |
| a rule file not in the list: problems | none | none | exact | PASS |
| … it comes last | by-hand | by-hand | exact | PASS |
| … with its check | return 0 | return 0 | exact | PASS |
| … a module added by its file | util.extra | util.extra | exact | PASS |
| … and it all passes the checks | none | none | exact | PASS |
| a listed rule with no file, and a check missing | failures/failures.json lists the rule "rail_ch", but there is no failures/rules/rail_ch.json | lua/rules/frozen_ch/check.lua is missing (the check of the rule frozen:{ch}) | failures/failures.json lists the rule "rail_ch", but there is no failures/rules/rail_ch.json | lua/rules/frozen_ch/check.lua is missing (the check of the rule frozen:{ch}) | exact | PASS |
| broken JSON names its file | true | channels/sensors.json is not valid JSON: Expected property name or '}' in JSON at position 10 (line 3 column 5) | — | PASS |
| not a project | hotfire.json is not a HotFire engine project (its format is "something-else", not "hotfire-engine-project") | hotfire.json is not a HotFire engine project (its format is "something-else", not "hotfire-engine-project") | exact | PASS |
| no hotfire.json | hotfire.json is missing | hotfire.json is missing | exact | PASS |

### ✅ Kept in a GitHub folder, the project’s own files are compared; the editor configs and a README are HotFire’s

_What the sync compares: the project's files, and nothing else in the repository (a LICENSE, CI). The editor configs under lua/ are written from the spec, so a difference there is always this side's to push, never GitHub's to pull. A README is written only where the folder has none: one already on GitHub, perhaps written by hand, is left alone. A pull takes GitHub's files in place of these and reads the whole project again._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| changed on GitHub: a sensor (pull it); an editor config (ours); a README there (left alone) | channels/sensors.json:remote lua/.luacheckrc:local | channels/sensors.json:remote lua/.luacheckrc:local | exact | PASS |
| a README GitHub does not have is pushed | README.md:local | README.md:local | exact | PASS |
| generated files | README.md lua/README.md lua/.luarc.json lua/.luacheckrc lua/types/hotfire.lua | README.md lua/README.md lua/.luarc.json lua/.luacheckrc lua/types/hotfire.lua | exact | PASS |
| a pulled rule file: problems | none | none | exact | PASS |
| … the spec has GitHub’s change and nothing else | same | same | exact | PASS |

## 23 · The cryogenic expander-cycle engine

Subject: `src/shared/spec/examples/expander-25kn/, src/gamemaster/sim/console.ts, src/shared/stand.ts`

### ✅ The spec validates, and its model, symptoms and rules compile

_The engine is a spec like any other: 26 DAQ channels, 7 derived ones, 8 stand valves under a console with 3 setpoints and 9 permissives, and a library of 14 failures and 15 rules. It must pass the same checks, and all its Lua must compile, for the Game Master and for HotFire._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| spec problems | none | none | exact | PASS |
| measured channels | 26 | 26 | exact | PASS |
| derived channels | 7 | 7 | exact | PASS |
| stand valves | HV-101 PV-201 VV-202 BV-210 PV-301 VV-302 BV-310 PG-401 | HV-101 PV-201 VV-202 BV-210 PV-301 VV-302 BV-310 PG-401 | exact | PASS |
| console: setpoints, permissives, redlines | 2, 9, 13 | 2, 9, 13 | exact | PASS |
| failure modes, rules | 14, 15 | 14, 15 | exact | PASS |
| the Game Master: model and symptom scripts compile | none | none | exact | PASS |
| HotFire: library, checks and tests compile | none | none | exact | PASS |
| the schematic draws a turbine, a gearbox, pumps and a heat exchanger | true | bottle, tank, region, pump, gearbox, turbine, valve, box, igniter, injector, chamber, nozzle, plume, heat-exchanger, loadcell, mount, filter, flowmeter, junction | — | PASS |

### ✅ Chill-down, start, rated point and shutdown through the GPU

_The auto sequence bleeds propellant through both pumps until they are near the tanks’ temperature, then opens the valves. Tank head spins the turbopump on the still-warm jacket, the spark lights it, and the heat of combustion bootstraps it to full speed. At the rated point the GPU’s derived channels must agree with the design numbers worked out from the spec’s constants: MR = 5.75 / 1.05, Isp = 25 kN ÷ (6.8 kg/s × g0), c* = Pc·At ÷ ṁ, the jacket’s heat = ṁ·cp·ΔT, and each pump’s suction margin from its vapour-pressure fit._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| end of chill-down: LH2 pump inlet below 23 K | true | 21.76 K | — | PASS |
| … LOX pump inlet below 95 K | true | 91.49 K | — | PASS |
| … turbopump at rest (rpm) | 0 | 0.85373855 | ± 20 | PASS |
| 1.3–1.5 s after the command: Pc within 5 % of 40 bar | true | 41.84 bar | — | PASS |
| rated point: Pc (bar) | 40 | 40.000595 | ± 0.5 % | PASS |
| thrust (kN) | 25 | 25.002333 | ± 1 % | PASS |
| turbopump speed (rpm) | 42,000 | 42025.492 | ± 1 % | PASS |
| turbine bypass (%): the controller’s margin | 30 | 29.831261 | ± 2 | PASS |
| LH2 flow (kg/s) | 1.05 | 1.0502422 | ± 1 % | PASS |
| LOX flow (kg/s) | 5.75 | 5.74998 | ± 1 % | PASS |
| jacket exit temperature (K): the hydrogen leaves as a warm gas | 233 | 233.22305 | ± 1 % | PASS |
| GPU MR | 5.4761905 | 5.4752474 | ± 1 % | PASS |
| GPU Isp (s) | 374.89567 | 374.92743 | ± 1 % | PASS |
| GPU c* (m/s) | 2294.1176 | 2294.1328 | ± 1 % | PASS |
| GPU heat into the jacket (MW) | 3.1786755 | 3.1827583 | ± 2 % | PASS |
| GPU fuel pump NPSP (bar) | 1.1099891 | 1.1097538 | ± 0.03 | PASS |
| GPU LOX pump NPSP (bar) | 2.3189264 | 2.3189096 | ± 0.03 | PASS |
| 1.3–1.5 s after shutdown: Pc (bar), the purge on | 1.31 | 1.3154235 | ± 0.05 | PASS |
| … the fuel injector manifold at the purge pressure (bar) | 6 | 6.002367 | ± 0.2 | PASS |
| … TBV wide open | true | 99.9 % | — | PASS |
| … the turbopump running down | true | 18944 rpm | — | PASS |
| Lua errors | none | none | exact | PASS |

### ✅ Two healthy firings raise no anomaly in the detector

_The model alone, through the GPU into the spec’s failure library, must look healthy: two passes of the sequence, the second starting with the jacket still warm from the first._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| anomalies | none | none | exact | PASS |
| Lua errors | none | none | exact | PASS |
| firings logged | 2 | 2 | exact | PASS |

> Milestones: Main valves opened: firing · Steady firing: PC 41.31 bar, LC-F 25.89 kN, N-TP 43123 rpm · Main valves closed: firing lasted 8.00 s, peak PC 42.84 bar · Main valves opened: firing · Steady firing: PC 41.18 bar, LC-F 25.82 kN, N-TP 43042 rpm · Main valves closed: firing lasted 8.00 s, peak PC 43.17 bar

### ✅ The console: chill-down permissives, bleeds closed at T−0, a firing at the rated point, the purge

_Under the generic operator console the stand’s valves and setpoints come from the spec. ARM must be refused while a pump is warm (here after closing the LH2 bleed), and allowed once it is chilled again. At T−0 the sequencer closes both bleeds (closeAtFire), the engine reaches its rated point, and after the burn the helium purge sweeps the manifolds._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| ARM with the LH2 bleed shut for 1 s | safe | safe | exact | PASS |
| … refused, naming the warm pump | true | Refused: ARM. Permissives not met: LH2 pump chilled; Fuel NPSP. | — | PASS |
| ARM after 6 s with the bleed open again | armed | armed | exact | PASS |
| first open sample − FIRE sample (3 s countdown) | 30000 | 30000 | exact | PASS |
| bleeds after T−0 | BV-210 false, BV-310 false | BV-210 false, BV-310 false | exact | PASS |
| … logged by the sequencer | true | Sequencer closed BV-210 LOX pump chill-down bleed, BV-310 LH2 pump chill-down bleed. | — | PASS |
| PC, 2.5–4 s into the burn (bar) | 40 | 40.190895 | ± 1 % | PASS |
| open samples = 4 s × 10 kHz | 40000 | 40000 | exact | PASS |
| purge commanded after the burn | true | true | exact | PASS |
| P-INJ-F 1–2 s after shutdown (bar): the purge | 6 | 6.0010012 | ± 0.3 | PASS |
| … the LH2 pump warming with its bleed shut | true | 35.3 K | — | PASS |

### ✅ A redline aborts the firing: the fuel pump runs out of suction margin

_A warm fuel-pump inlet, 3 s into a console firing, drives NPSP-F below its 0.5 bar redline. The console scans the derived channel like any other and must abort within its 100 ms persistence, naming it._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| state | abort | abort | exact | PASS |
| the abort names NPSP-F and its redline | true | ABORT at T+5.197 s. REDLINE NPSP-F < 0.5 bar: Fuel pump cavitating (0.392 bar for 100 ms). FV-101 closed, purge on. | — | PASS |
| the valves were open for less than the loaded 8 s | true | 5.20 s | — | PASS |

### ✅ Every failure the Game Master injects is found, and its cause judged, by the spec’s own rules

_Each failure is injected 2 s into a firing (3 s for those that need the controller settled); the rule must open, and the true cause must come out likely, or, where the sensors cannot tell it from another, possible and never ruled out._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| jacket exit thermocouple open circuit: rail:T_JKT_OUT opens, sensor-open@T-JKT-OUT is | likely | likely | exact | PASS |
| PC frozen: frozen:PC opens, sensor-frozen@PC is | likely | likely | exact | PASS |
| LH2 flowmeter reading 15 % high: mr-off opens, sensor-bias@FM-LH2 is | likely | likely | exact | PASS |
| a warm fuel pump inlet: npsp-low:NPSP_F opens, warm-inlet is | likely | likely | exact | PASS |
| LH2 tank pressurisation lost: tank-low:PT_LH2 opens, lh2-press-loss is | likely | likely | exact | PASS |
| a blocked LOX filter: npsp-low:NPSP_O opens, lox-clog is | likely | likely | exact | PASS |
| the main LOX valve at 75 % travel: mr-off opens, ox-valve is | likely | likely | exact | PASS |
| the TBV stuck at 60 %: pc-low opens, tbv-stuck is | likely | likely | exact | PASS |
| the TBV stuck shut: pc-high opens, tbv-stuck is | likely | likely | exact | PASS |
| blocked jacket passages: jacket-dp opens, jacket-blockage is | likely | likely | exact | PASS |
| a jacket leak into the chamber: tbv-low opens, jacket-leak is | likely | likely | exact | PASS |
| turbine blade damage: tbv-low opens, turbine-damage is | likely | likely | exact | PASS |
| a worn turbopump bearing: bearing-hot opens, bearing-wear is | likely | likely | exact | PASS |
| no ignition: no-ignition opens, no-light is | likely | likely | exact | PASS |
| combustion instability: chamber-rough opens, instability is | likely | likely | exact | PASS |

> jacket exit thermocouple open circuit: +sensor-open@T-JKT-OUT −sensor-frozen@T-JKT-OUT (jumped from 228.5 K straight to the rail and stays flat) · open: rail:T_JKT_OUT

> PC frozen: +sensor-frozen@PC (LC-F is still reading live (σ 0.129 kN): only PC stopped) · open: frozen:PC

> LH2 flowmeter reading 15 % high: −ox-valve −lox-clog −warm-inlet −lh2-press-loss −jacket-blockage +sensor-bias@FM-LH2 +sensor-bias@FM-LOX (Pc 40.0 bar, 42040 rpm and the bypass 29.7 % open: the engine is at its rated point, so the flow reading is off) · open: mr-off

> a warm fuel pump inlet: +warm-inlet −lh2-press-loss −lox-clog ?sensor-bias@T-FPI (T-FPI reads 23.3 K, 2.0 K warmer than usual) · open: npsp-low:NPSP_F, mr-off

> LH2 tank pressurisation lost: +lh2-press-loss −sensor-bias@PT-LH2 (PT-LH2 reads 1.62 bar and is falling 0.103 bar/s: the tank is not being kept pressurised) · open: tank-low:PT_LH2, npsp-low:NPSP_F, mr-off, tbv-low, wall-hot, pc-low, overspeed, tp-vibration

> a blocked LOX filter: −warm-inlet −lh2-press-loss +lox-clog ?sensor-bias@T-OPI (the LOX pump inlet is 1.70 bar below the tank, far more than the line loses: the inlet is restricted) · open: npsp-low:NPSP_O

> the main LOX valve at 75 % travel: +ox-valve −lox-clog −warm-inlet −lh2-press-loss −jacket-blockage −sensor-bias@FM-LH2 −sensor-bias@FM-LOX (the LOX pump discharges 77.8 bar but only 49.6 bar reaches the injector at 5.66 kg/s: the flow is held back between them) · open: mr-off, tbv-low

> the TBV stuck at 60 %: +tbv-stuck −warm-inlet −lh2-press-loss −lox-clog −ox-valve −jacket-leak −turbine-damage −sensor-bias@PC (the bypass reads 60.0 % open with Pc low: the controller would have shut it) · open: pc-low

> the TBV stuck shut: +tbv-stuck −sensor-bias@PC (the bypass reads shut (0.1 %) with Pc high: the controller would have opened it) · open: pc-high, tbv-low

> blocked jacket passages: +jacket-blockage −sensor-bias@P-FPD −sensor-bias@P-JKT-OUT (the chamber wall reads 540.0 K, 168.0 K hotter than usual: the wall is losing its cooling) · open: jacket-dp, wall-hot

> a jacket leak into the chamber: +jacket-leak −turbine-damage −bearing-wear −jacket-blockage −ox-valve −tbv-stuck (the turbopump runs smooth and cool and the jacket passes its flow: the turbine is getting less gas, not making less of it) · open: tbv-low

> turbine blade damage: −jacket-leak +turbine-damage −bearing-wear −jacket-blockage −ox-valve −tbv-stuck (ACC-TP σ 2.73 g, strongest at shaft speed: the rotor is out of balance) · open: tp-vibration, tbv-low

> a worn turbopump bearing: +bearing-wear −warm-inlet −sensor-bias@T-BRG (ACC-TP’s strongest tone is at 295 Hz, 0.42 × shaft speed: a bearing cage) · open: bearing-hot

> no ignition: +no-light −sensor-bias@PC (thrust reads 0.0 kN as well: nothing is burning) · open: overspeed, no-ignition, pc-low, mr-off

> combustion instability: +instability −turbine-damage (PC is rough too (σ 1.35 bar): the pressure in the chamber is oscillating) · open: chamber-rough
