# Hot-fire telemetry · WebGPU

A browser-based, real-time viewer for rocket-engine **hot-fire test data**. All data processing runs in **WebGPU compute shaders**, and every kernel has **human-readable, auditable unit tests** that run on a real GPU.

Built to explore GPU-side reduction of high-rate hot-fire telemetry, and test design that a test engineer can audit line by line.

**▶ [Live demo](https://chriskm235.github.io/HotFire/)** (needs a WebGPU browser; see [Browser notes](#browser-notes))
**▶ [Run the GPU unit tests on your own GPU](https://chriskm235.github.io/HotFire/tests.html)**
**▶ [Game Master (failure injection)](https://chriskm235.github.io/HotFire/gamemaster.html)**, opened next to the viewer
**▶ [Engine schematic with component inspector](https://chriskm235.github.io/HotFire/?mode=burn#schematic/chamber)**

![Telemetry view during the pulse train, 8.5 s into the sequence](docs/telemetry.png)

## What it does

A simulated DAQ streams **16 channels at 20 kHz (320,000 samples/s)** of raw 16-bit ADC counts from a ~100 lbf MMH/MON-3 thruster on a vacuum stand. The test sequence is pre-fire, a 3 s steady-state burn, coast, a 50 ms / 100 ms pulse train, then purge. The **Test mode** drop-down either loops the full sequence or holds the stand in any one phase indefinitely. Every frame, the GPU:

| Step | Shader | What it computes |
|---|---|---|
| 1. Calibrate | [`calibrate.wgsl`](src/gpu/shaders/calibrate.wgsl) | ADC counts → engineering units with a per-channel cubic, written into a 2¹⁹-sample-per-channel ring buffer |
| 2. Derive | [`derived.wgsl`](src/gpu/shaders/derived.wgsl) | Per-sample **O/F, Isp, c\***, gated off below 10 g/s of either propellant |
| 3. Reduce | [`stats.wgsl`](src/gpu/shaders/stats.wgsl) | Count, mean, σ, min and max for all 19 channels over the window (up to 400,000 samples each, **7.6 M values per frame**), plus **redline exceedance counts and the first-exceedance index** |
| 4. Decimate | [`decimate.wgsl`](src/gpu/shaders/decimate.wgsl) | Min/max envelope with one column per screen pixel, so a single 50 µs spike is never dropped |
| 5. Spectrum | [`fft.wgsl`](src/gpu/shaders/fft.wgsl) | Radix-2 Stockham FFT (N = 4096, Hann) of the injector accelerometer, plus the dominant-peak search and its frequency in Hz |
| 6. Finalize | [`finalize.wgsl`](src/gpu/shaders/finalize.wgsl) | The finishing math for display: mean = K + mean(x − K), variance = M2/n, σ, chart autoscale, redline heights, window length and "first exceeded N s ago", plus the hover tooltip's time and value range |
| 7. Draw | [`render.wgsl`](src/gpu/shaders/render.wgsl) | Vertex shaders read the envelope and finalized results directly. Sample data never makes a round trip through JavaScript to be plotted |

About 2.4 KB of finished, display-ready numbers comes back to the CPU each frame. JavaScript only formats them as text: it does no arithmetic on the data (see [What runs on the CPU](#what-runs-on-the-cpu)). The **Inject hard start** and **Inject fuel starvation** buttons arm anomalies that trip the Pc and O/F redlines on the next firing, or immediately if the engine is already firing (e.g. in a held burn). An anomaly lasts one firing, and at most 3 s.

```
 DAQ / simulator ──Uint32 counts──▶ calibrate ─▶ ring buffer (GPU, 19 ch × 524,288 f32)
                                    derived  ─▶      │
                    ┌────────────────────────────────┼────────────────────┐
                    ▼                                ▼                    ▼
              stats (window + "now")          decimate (min/max)     FFT + peak (Hz)
                    ▼                                │                    │
              finalize (mean, σ, axes, redlines,     │                    │
                        timing, hover probe)         │                    │
                    │  ~2.4 KB readback, text only   │                    │
                    ▼                                ▼                    ▼
          KPIs, redline monitor, table      strip-chart vertex shader   spectrum
```

## Engine schematic

The viewer's **Engine schematic** tab is a live P&ID-style drawing of the stand: helium pressurant → regulators → run tanks → feed lines (filter, flowmeter, feed thermocouple) → main valve → injector → chamber → nozzle, inside the vacuum cell with its pump, plus the thrust stand, 28 VDC power, valve driver, DAQ and this GPU viewer. Every sensor sits where it is mounted, with its live value beside it.

- **What flows where.** Oxidiser, fuel, helium, electrical power, sensor signals, exhaust and mechanical load paths each have their own colour *and* line style (validated as a colour-blind-safe set). Dashes move at the measured flow rate, so a closed valve, a starved line or a leak flowing with the valve shut is visible at a glance.
- **Inspector.** Click any part or sensor and an inspector opens at the side (a slide-in drawer on narrow screens). It shows GPU strip charts and live values for every sensor on that part with μ, σ, min, max and redline status, what it is connected to (clickable), how it affects the other readings ("injector pressure = Pc + 38 psi × (flow/nominal)²"), and which Game Master failures can start there.
- **Alarms.** A part or sensor over a redline turns red, and a status line names it, e.g. *Combustion chamber · O/F*.

![Engine schematic during a held burn, with the combustion chamber's inspector open](docs/schematic.png)

**Links into the viewer.** `?mode=burn` (or `prefire`, `coast`, `pulse`, `purge`) starts with the stand held in that phase. `#schematic` opens this tab, and `#schematic/chamber` also opens that part's inspector (part ids are in [`schematic-model.ts`](src/ui/schematic-model.ts), e.g. `injector`, `tank-ox`, `feed-fu`, `valve`).

The drawing only places GPU readouts; its one calculation (line speed = measured flow ÷ nominal) is tested, as is the map itself: every channel drawn on the right part, every connection real, and every set point quoted in an explanation read from the simulator's own constants.

## Game Master: failure injection

Open **Game Master ↗** from the viewer (or `gamemaster.html` directly). It opens in its own window and links to the viewer over a browser `BroadcastChannel`, so the site stays fully static. Pick a failure, tune it, choose when it starts (immediately or at the next ignition, after an optional delay), how fast it grows, and when it ends (when cleared, after a set time, or at shutdown). **Random fault** picks one with random settings and a 2–10 s delay. The viewer shows only a "GM linked" chip, never which faults are active, so it works as an operator training drill. Each fault card lists the clues the operator should find.

| Category | Failures |
|---|---|
| Sensors & DAQ | open circuit, frozen sensor, drift, calibration error, ground loop / EMI, intermittent connector (any of 15 channels) |
| Feed system | propellant leak (feed line or injector manifold), clog (filter or injector orifices), cavitation, helium ingestion (bubbly or gas slugs), pressurant regulator failure, main valve stuck / slow / fails to close |
| Combustion | hard start, chugging, acoustic instability, ignition failure (no light) |
| Engine & stand hardware | throat erosion, loss of film cooling, loose thrust-stand mount, mysterious vibration |
| Facility | vacuum pump trip |

The faults change the simulator's physics or what one sensor reports ([`src/sim/faults.ts`](src/sim/faults.ts), [`src/sim/hotfire.ts`](src/sim/hotfire.ts)). The GPU pipeline does not know they exist: it sees only ADC counts, as it would on a real stand.

## Testing: built to be audited

The tests are written to be read by an engineer who does not write WebGPU. Each test has:

- a **title that states the claim** in engineering terms, for example *"Specific impulse: Isp = F / (ṁ·g0). 444.82 N at 94 + 57 = 151 g/s gives 300.4 s"*;
- a **"why it matters"** sentence;
- **checks recorded as rows**: what was checked, the expected value, the GPU's actual value, the tolerance, and PASS/FAIL.

Expected values are either worked out by hand in the test file or come from a deliberately simple **float64 CPU reference** ([`src/testing/reference.ts`](src/testing/reference.ts)). The tests call the **production shaders**, with no mocks, through a thin wrapper ([`src/testing/gpu-kit.ts`](src/testing/gpu-kit.ts)).

73 tests and 295 checks in 9 suites ([`src/testing/specs/`](src/testing/specs)). Highlights:

- **Numerical stability.** On a 10⁶ offset with σ = 1 noise, the naive float32 formula `E[x²] − E[x]²` returns a variance of 255,852,544. The shader's shifted Welford/Chan reduction matches float64 to 8 significant digits. The test shows both numbers.
- **Parallel edge cases.** Window lengths of 1, 255, 256, 257, 4095, 4096, 4097 and 8193 (the workgroup and chunk boundaries). Ring buffers that wrap. Empty windows. Each of 4 channels in one dispatch must see only its own data.
- **Redlines.** Values exactly on a limit are not exceedances. The *first* exceedance survives the merge across workgroups.
- **Plotting.** A one-sample spike in 500,000 samples stays visible in a 1,000-column chart; keeping every 500th sample would miss it.
- **FFT.** On-bin sine amplitudes in physical units (g). The Hann neighbouring-bin = ½ property. DC scaling. Every bin against a textbook O(N²) DFT.
- **End to end.** Simulator → GPU steady-state thrust, O/F, Isp and c\* are within 1 % of ground truth, and an injected hard start trips the Pc redline at the right time. Holding pulse mode gives a valve duty cycle of exactly 1/3. Fuel starvation injected during a held burn trips the O/F redline within 50 ms and clears after 3 s.
- **Game Master faults.** 19 of the 21 faults have a test (all but loose mount and lost film cooling). Each checks that the operator's clue really appears in the GPU's numbers, with the expected value worked out from the model's equations: e.g. a 781.25 Hz, 6 g tone gives an FFT peak of exactly 781.25 Hz at 6.00 g; a 30 % fuel clog at the filter lowers the injector pressure to Pc + 31·r², at the orifices it raises it to tank − 87·r²; throat erosion drops Pc by 1 / 1.10 while thrust stays put; 20 % helium in the ox line leaves the flowmeter reading about nominal (liquid ÷ 0.8) while Pc falls to 125 × liquid flow ÷ 151.
- **Engine schematic.** All 16 raw channels are drawn on a part whose inspector lists them; every connection and fault link points at something real; every set point, pressure drop and redline quoted in the explanations matches the simulator's constants; line speed is exactly measured flow ÷ nominal, 0 for noise on a closed line, capped for a failed sensor.

The same spec files run in three places:

| Where | How | Output |
|---|---|---|
| Your machine | `npm test` (Vitest + [Dawn](https://dawn.googlesource.com/dawn), Chrome's WebGPU engine, via the `webgpu` npm package) | Console, plus `TEST_REPORT.md` |
| GitHub Actions | [`test.yml`](.github/workflows/test.yml), Dawn on Mesa lavapipe (software Vulkan) | `TEST_REPORT.md` artifact |
| Any visitor's browser | [`tests.html`](tests.html) | Interactive report on *their* GPU, downloadable as Markdown |

A sample report from an NVIDIA GPU is in [`docs/TEST_REPORT.md`](docs/TEST_REPORT.md).

**Soak test.** [`test/soak.ts`](test/soak.ts) runs the simulator and the full GPU pipeline frame after frame, with Game Master faults starting and ending at random, and fails if memory grows or frames get slower over time. In a 60-minute run on an RTX 5070 Ti, memory stayed flat: JavaScript heap 9.9 → 10.2 MB, with the fault history held at its 40-entry cap. Frame time rose once, from about 1.3 ms to 4.3 ms, when other programs started using the GPU (a fresh run started at the higher figure), then held steady, still far under the 16.7 ms a frame gets at 60 frames/s.

## Numerical design notes

- **Variance in float32.** Each thread uses Welford updates; partials are combined with Chan's parallel merge in a workgroup tree reduction, then across workgroups. Samples are accumulated as `x − K`, where K is the window's first sample, so the accumulators stay small on large offsets. `finalize.wgsl` adds K back; that one float32 rounding (relative error ≤ 6·10⁻⁸) is far below sensor resolution.
- **FFT twiddles and window** are computed on the CPU in float64 and uploaded as tables. WGSL only guarantees ~2⁻¹¹ absolute accuracy for `sin`/`cos`, so this keeps the spectrum independent of the GPU vendor.
- **Integer limits are explicit.** Bucket maths `(b+1)·count` must fit in u32, so `buckets ≤ 4096` and `count ≤ 2¹⁹`; the host checks this before dispatching.
- **Derived quantities are gated.** Below 10 g/s per propellant, O/F, Isp and c\* are 0, never NaN or ∞. A NaN would poison every downstream statistic.
- **Uniforms.** One 256-byte-aligned arena per submit, so dispatches can never see each other's parameters.

## What runs on the CPU

All calculation on the data happens on the GPU, from raw ADC counts to the exact numbers on screen. JavaScript does only these things:

- **The simulator and the Game Master's faults** (`src/sim/`): they stand in for the DAQ and the hardware, so they produce data rather than process it.
- **One-time setup tables**: calibration coefficients, and the FFT twiddle and window tables. The FFT tables are computed in float64 on purpose, because WGSL `sin`/`cos` only guarantee ~2⁻¹¹ accuracy.
- **Scheduling**: how many samples to pull each frame, and where the ring-buffer write head is.
- **Presentation**: formatting numbers as text, choosing which labels to show, the frame-rate counter, and the schematic's line-animation speed (measured flow ÷ nominal, tested).

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # GPU unit tests in Node, writes TEST_REPORT.md
npm run build      # static site in dist/
npm run soak       # long-run memory and frame-time check (20 min; SOAK_MINUTES=60 for longer)
```

### Browser notes

- **WebGPU is required.** Current Chrome or Edge on desktop is the safest choice. Safari 26+ and Firefox 141+ (on Windows) also have WebGPU. Without it the page says so instead of drawing.
- **Game Master and viewer must be in the same browser**, because they talk over a `BroadcastChannel`. Keep both windows visible side by side: browsers pause or throttle hidden tabs, and a paused viewer stops reporting to the Game Master.
- **One viewer at a time.** Several viewers open at once all run the full pipeline on the same GPU, which lowers the frame rate of each.

### Deploy your own copy

1. Fork the repository (or push this project to a new one on `main`).
2. Go to **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The [`deploy.yml`](.github/workflows/deploy.yml) workflow builds and publishes on every push. The site is served from a relative base, so any repo name works.

## Data

There is no public real-time hot-fire feed. [`DATA_SOURCES.md`](DATA_SOURCES.md) lists what is public (a synthetic thruster-firing dataset on Zenodo, NASA anomaly-detection work, ThrustCurve.org, and university reports) and how a real source would plug in: anything that produces a `Uint32Array` of ADC counts.

## Project layout

```
src/config/channels.ts     channel map, calibrations, redlines, engine constants
src/sim/hotfire.ts         DAQ simulator (valve lag, chug, load-cell ringing, water hammer, resonances)
src/sim/faults.ts          Game Master fault library: parameters, timing, operator clues
src/ui/gamemaster.ts       Game Master page; src/ui/gm-link.ts is the message format between the pages
src/ui/schematic-model.ts  engine schematic: parts, connections, sensor positions, the SVG drawing
src/ui/schematic.ts        schematic tab and inspector (places GPU readouts on the drawing)
src/gpu/shaders/*.wgsl     compute + render shaders (each with a header comment stating the math)
src/gpu/kernels/*.ts       thin TypeScript wrappers that encode each kernel
src/gpu/engine.ts          per-frame orchestration and readback
src/gpu/charts.ts          WebGPU strip charts and spectrum
src/testing/               harness, CPU reference, GPU test kit, specs
test/gpu.test.ts           Vitest entry point (Node + Dawn)
test/soak.ts               long-run soak test (npm run soak)
```

## Possible next steps

- Live ingest over WebSocket/WebTransport from a DAQ gateway, or replay of recorded runs (CSV / TDMS).
- Mixed-rate channels (e.g. 100 kHz accelerometers, 10 Hz thermocouples) with per-channel rings and time alignment.
- GPU timestamp queries to report per-kernel cost.
- Server-side reuse: the same WGSL kernels run headless under Dawn in Node, the same way the tests run.


## License

[MIT](LICENSE)
