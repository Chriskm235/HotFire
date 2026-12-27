# GPU compute-shader test report

- Environment: Node v26.13.1, Dawn: nvidia blackwell nvidia-geforce-rtx-5070-ti D3D12 driver version 32.0.16.1088
- Date: 2026-12-27T23:49:49.587Z
- Result: **46 / 46 tests passed** (169 individual checks)

## 1 · Calibration: ADC counts → engineering units

Subject: `src/gpu/shaders/calibrate.wgsl`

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

Subject: `src/gpu/shaders/derived.wgsl`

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

Subject: `src/gpu/shaders/stats.wgsl`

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

Subject: `src/gpu/shaders/decimate.wgsl`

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

Subject: `src/gpu/shaders/fft.wgsl`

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

Subject: `src/gpu/shaders/finalize.wgsl`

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

Subject: `src/gpu/engine.ts`

### ✅ In the steady-state burn, the GPU’s 1-second averages of thrust, O/F, Isp and c* match the simulator’s ground truth within 1 %

_The full pipeline on realistic data: raw ADC counts in, then calibration, derived values and the windowed reduction._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| window size (samples) | 20,000 | 20,000 | exact | PASS |
| mean thrust (N) | 444.02237 | 444.06967 | ± 1 % | PASS |
| mean O/F | 1.6491228 | 1.6492851 | ± 1 % | PASS |
| mean Isp (s) | 299.85219 | 299.90903 | ± 1 % | PASS |
| mean c* (m/s) | 1598.1226 | 1598.4432 | ± 1 % | PASS |
| Pc redline exceedances (nominal run) | 0 | 0 | exact | PASS |

> Simulated time 4.000 s; phase "STEADY-STATE BURN". Window = last 1.0 s (3.0 – 4.0 s).

### ✅ An injected hard start pushes chamber pressure over its 160 psia redline, and the GPU flags it

_The anomaly path end to end: simulator spike, then the redline count and first-exceedance index._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| Pc exceedances > 0 | true | 11 samples above 160 psia | — | PASS |
| peak Pc > 160 psia | true | 194.8 psia | — | PASS |
| time of first exceedance (s) | 1.51 | 1.506 | ± 0.01 | PASS |

### ✅ Holding PULSE MODE (50 ms on, 100 ms off): over 3.0 s, the GPU mean of the valve-command channel is 1/3

_The test-mode drop-down holds the stand in one phase. A 3 s window covers exactly 20 pulse periods, so the duty cycle must come out at 50 / 150 = 1/3._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| phase | PULSE MODE · 50 ms on / 100 ms off · held | PULSE MODE · 50 ms on / 100 ms off · held | exact | PASS |
| valve duty cycle (mean of FV-CMD) | 0.33333333 | 0.33335 | ± 0.002 | PASS |

### ✅ Holding STEADY-STATE BURN: fuel starvation injected mid-burn trips the O/F redline within 50 ms, then ends after 3 s

_In a held burn the valve never re-opens, so an injected fault has to start straight away. It must also end on its own, or the stand would stay in alarm._

| Check | Expected | Actual (GPU) | Tolerance | Result |
|---|---|---|---|---|
| before injection: O/F exceedances | 0 | 0 | exact | PASS |
| during: O/F exceedances > 0 | true | 19883 samples above 2.1 | — | PASS |
| during: first exceedance within 50 ms of injection | true | 5.2 ms | — | PASS |
| during: mean O/F = 94 / (0.72 · 57) = 2.29 | 2.2904483 | 2.2875967 | ± 0.03 | PASS |
| after 3 s: O/F exceedances (anomaly ended) | 0 | 0 | exact | PASS |
| after: O/F back to nominal 94 / 57 | 1.6491228 | 1.6491441 | ± 1 % | PASS |
