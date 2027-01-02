# HotFire · WebGPU hot-fire telemetry

**HotFire** is a browser-based, real-time viewer for rocket-engine **hot-fire test data**. All data processing runs in **WebGPU compute shaders**, and every kernel has **human-readable, auditable unit tests** that run on a real GPU. It only reads data: anything that speaks its [ingest API](docs/API.md) can feed it, in CSV, TSV, JSON, NDJSON, binary arrays or WAV, over a WebSocket, `postMessage`, a `BroadcastChannel`, a JavaScript call or a dropped file.

HotFire also watches its own data. A **failure detector** flags anomalies on any sensor, marks them on the charts and the engine schematic, and works out which failures could explain each one, ruling causes out as the test goes on. A **Log** tab records every state change, milestone, warning, error and diagnosis, each with a button that moves the timeline to that moment.

HotFire is not tied to one engine. An **engine spec**, a folder of plain-text files kept in git, lists the sensors (each with a unique ID, unit, range, calibration, redlines and expected reading), the quantities the GPU derives from them with Lua formulas, how the Telemetry tab groups and headlines them, the engine's schematic, its **failure library** (the failures it can have, Lua rules that recognise them, and Lua symptom scripts that produce them), and a Lua **simulation** of the engine for the Game Master. The **Edit** tab edits, checks, imports and exports specs, and keeps them in a GitHub repository. Two come built in: the 100 lbf biprop thruster, and a 98 mm solid rocket motor that the Game Master simulates from its spec alone.

The **Game Master** is a separate tool that generates the data: a simulated test stand with a failure-injection console and an operator console for firing it. It can also simulate any engine whose spec carries a Lua model, injecting that spec's own failures. It is used to test HotFire and to train operators. It talks to HotFire through the same public API as any other source.

**The screen stays quiet.** HotFire's four views are icon tabs on their own row of the top bar, named when you hover them: **Schematic** (the one HotFire opens on, unless the engine has no drawing), **Telemetry**, **Log** and **Edit**. The Game Master's two, **Failure injection** and **Operator console**, work the same way. On both pages explanations sit behind small **?** buttons: one click opens the text in a popup, a click anywhere else or Esc closes it. A failure card's **?** holds what the failure is and what the operator should see.

Built to explore GPU-side reduction of high-rate hot-fire telemetry, and test design that a test engineer can audit line by line.

**▶ [HotFire](https://chriskm235.github.io/HotFire/)** (needs a WebGPU browser; see [Browser notes](#browser-notes)). Open it, then choose **Start a test**: a small operator console opens with the simulated engine off. Press **START**, then **ARM** and **FIRE**.
**▶ [Game Master](https://chriskm235.github.io/HotFire/gamemaster.html?mode=burn&start)**: the simulator and failure console. **Open HotFire ↗** opens a viewer it streams to.
**▶ [Run the GPU unit tests on your own GPU](https://chriskm235.github.io/HotFire/tests.html)**
**▶ [Ingest API reference](docs/API.md)**, and a [`postMessage` example](https://chriskm235.github.io/HotFire/examples/postmessage.html)

![HotFire showing the Game Master's pulse train, held for 8 s](docs/telemetry.png)

## Two tools, one contract

```
 Game Master (gamemaster.html)          src/shared/              HotFire (index.html)
 ─────────────────────────────          ───────────              ────────────────────
 fault console ─▶ Web Worker:           ingest protocol v1       transports ─▶ adapter ─▶ source hub ─▶ GPU
                  spec's Lua model ──▶  (stream / samples /  ──▶ WebSocket     decode      queue,       pipeline
                  20 kHz, 16 ch,        status / end)            postMessage   CSV, JSON,  pacing,
                  float32 eng. units    channel map              Broadcast-    NDJSON,     hold-last
                                        operating point          Channel       binary,     gaps
 DAQ gateway, script, recording ──────────────────────────────▶  HotFire API   WAV
```

- **HotFire** ([`src/hotfire/`](src/hotfire)) contains no simulator code. It shows whichever source is active, says where the data comes from and how healthy it is (live, stalled, ended), and lists unknown or missing channels in its **Data source** panel. A channel a source does not send shows *no data* and raises no alarms.
- **The Game Master** ([`src/gamemaster/`](src/gamemaster)) runs the running engine spec's own Lua simulation in a Web Worker and streams it, in engineering units, to every HotFire viewer in the browser. It can also **download a recording** of the current test mode and faults, in any of the formats HotFire reads.
- **The backend** ([`server/`](server)) takes the same protocol over a WebSocket, passes it to HotFire viewers on any machine, records every run, and serves past runs back over a REST API and as replays: [below](#telemetry-backend-relay-recording-and-replay).
- **The contract** ([`src/shared/`](src/shared)) is all they share: the engine spec format and the example specs, the stand's operating point, and the protocol types. A test fails if any of the three imports another.

## Feeding HotFire your own data

The full reference is in [`docs/API.md`](docs/API.md). In short:

| Way in | For | Example |
|---|---|---|
| WebSocket (HotFire is the client) | A DAQ gateway, or the [relay server](#telemetry-backend-relay-recording-and-replay) | `?source=ws://192.168.1.20:8080`; [`examples/websocket-source.mjs`](examples/websocket-source.mjs) is a dependency-free server |
| `window.postMessage` | A page that opens or embeds HotFire, from any origin | [`examples/postmessage.html`](examples/postmessage.html) |
| `BroadcastChannel('hotfire-ingest-v1')` | Pages or workers of the same origin | The Game Master |
| `window.HotFire` | The console, an extension, a test harness | `HotFire.openStream({ sampleRate: 1000 }).push({ columns: { PC: [125.1, 125.3] } })` |
| File or URL | Recorded runs | **Data source → Recording**, drag and drop, or `?replay=<url>` |

| Format | Notes |
|---|---|
| CSV / TSV | Delimiter found from the header; `# sample_rate = 1000` style comments; a `t` column gives the rate |
| JSON | Columns, records or rows, with optional stream fields |
| NDJSON | One record per line |
| Binary | Little-endian float32/64, int16/32, uint16/32; interleaved or planar |
| WAV | PCM 16/24/32-bit or float 32/64; one channel per audio channel |

Values may be engineering units or raw ADC counts; counts are calibrated on the GPU with the polynomials in the engine spec. Channel names are matched loosely against each sensor's ID, tag, name and other column names in the spec (`PC`, `pc`, `PC [psia]` and `Chamber pressure` are the same channel), so a source can send any subset. Empty or non-numeric values hold the previous value, so no NaN reaches the GPU. Live streams are drawn as soon as they arrive; recordings replay at their own sample rate.

## Telemetry backend: relay, recording and replay

HotFire is a static site and the Game Master reaches only the tabs of its own browser. The backend ([`server/`](server), [`docs/SERVER.md`](docs/SERVER.md)) serves the control room: sources publish to its **relay** over a WebSocket, and it passes the stream to every HotFire viewer that connects, on any machine. Its **recorder** keeps every run, and its **API** serves them back.

```
 Game Master, DAQ bridge ── ws://host:8090/v1/publish ─▶ relay ─▶ ws://host:8090/v1/live ─▶ HotFire viewers
                          ◀──────────── viewers' heartbeats ───┘     /healthz  /metrics  /v1/streams
```

```bash
npm run server       # relay :8090, recorder, API :8091; PGlite and a folder in .hotfire-data/, nothing to install
npm run relay        # the relay alone
docker compose up    # three containers, with PostgreSQL and SeaweedFS (S3-compatible)   (HOTFIRE_PUBLISH_TOKEN=… to require a token)
```

In the Game Master, **Relay server → Publish**; in HotFire, open `?source=ws://localhost:8090/v1/live`. Afterwards, **Data source → Past runs → List**, then **Replay**.

![The Game Master's Relay server panel, publishing to ws://localhost:8090/v1/publish, beside HotFire's Data source panel showing the stream arriving from ws://localhost:8090/v1/live](docs/relay.png)

- **The same protocol on both sides.** HotFire reads the relay with the WebSocket client it already had, and any source that can talk to HotFire can talk to the relay.
- **Nothing changes on the way through.** Binary frames are passed on byte for byte: the cryogenic engine from the Game Master's simulator reaches HotFire's hub bit for bit, each stand change on its sample. Viewers' heartbeats go back to every source, so the Game Master's console counts a viewer on another machine like one in its own browser.
- **Built for a control room.** Viewers can join mid-run and pick it up at the next sample. A viewer that falls 16 MiB behind is cut off (HotFire reconnects on its own) rather than sent a stream with a hole in it, and never slows the source. A publish token keeps strangers from publishing, one source cannot take over another's stream, and every refused message is answered with the reason. A HotFire tab that hears the Game Master both directly and through the relay takes it once.
- **Observable.** `/healthz`, Prometheus `/metrics` (frames, bytes and samples in and out, refusals, slow viewers, the largest viewer backlog) and one JSON log line per event.
- **Fast.** In a test, 30 s of the cryogenic engine (26 channels at 10 kHz) reach 4 viewers in about 0.4 s: 80 times real time, about 340 MB/s out, with everything in one Node process.

![HotFire's Data source panel: Past runs lists a 19.5 s run of the 25 kN LOX/LH2 expander-cycle engine, with one firing, and a Replay button](docs/past-runs.png)

- **Every run recorded, exactly.** The recorder is one more viewer of the relay. It keeps the samples as sent, in 1 s blocks with a SHA-256 each (a folder or S3), and the stand changes, phases, firings and gaps as rows (PGlite or PostgreSQL). What it missed (it joined late, lost the relay or restarted) is a gap with its exact sample range, and a restarted recorder picks the same run up again.
- **Replayed through HotFire itself.** **Past runs** replays a run over the same protocol, with every stand change on its sample, so it goes through the same GPU pipeline and detector as the live run did; a run of another example engine reopens HotFire on that engine. A test sends the cryogenic engine from the Game Master's simulator through relay, recorder and API back into HotFire's hub, bit for bit.
- **A REST API for everything else.** Runs a page at a time, with filters; each run's gaps, firings and events; samples raw or as min/max buckets for any range, so a one-sample spike always shows; an OpenAPI 3.1 document. A block that fails its checksum is never served, and the error says which. Bad requests get a 400 that says what is wrong.
- **Runs anywhere.** One image, three roles; `docker compose up` runs them with PostgreSQL and SeaweedFS (S3-compatible), and CI runs the tests on both PGlite and PostgreSQL + SeaweedFS, then the whole compose stack.

Next for the backend: recording each firing (PostgreSQL and object storage), a REST API for past firings with replay in HotFire, a message broker between services, and the deployment files (Kubernetes and Terraform).

## Engine specs

Everything HotFire knows about an engine comes from its engine spec. It is kept as a [project of plain-text files](#the-spec-as-a-project), and can also travel as one `*.hotfire.json` bundle file (`format: "hotfire-engine-spec"`). It has:

| Part | What it holds |
|---|---|
| **Sensors** | The DAQ's measured channels, in the order a source sends them when it names no columns. Each has a unique **ID** (`PINJ_OX`, usable in formulas), a display tag (`PINJ-OX`), a name, a **unit**, its transducer **range**, the ADC **calibration** (linear, quadratic or any cubic), **redlines**, the **reading expected** while firing and while off, each **± a tolerance**, readout decimals, and other column names a source may use |
| **Derived channels** | Quantities the GPU computes for every sample from a **Lua expression** over sensor IDs, constants and earlier derived channels, e.g. `LC_F / ((FM_OX + FM_FU) * 0.001 * g0)`, with an optional "only where" condition (`FM_OX >= minFlow and FM_FU >= minFlow`) that writes 0 instead of a ratio of noise. They carry redlines and expected readings like sensors |
| **Constants** | Named numbers the formulas use: throat area, g0, unit conversions |
| **Groups, roles, headline** | The chart sections and their colours; which sensor is the firing command (0/1) and which accelerometer the FFT analyses; and which channels head the Telemetry tab |
| **Schematic** | The drawing on the [Schematic](#engine-schematic) tab: **parts** from a symbol library (tank, valve, regulator, pump, turbine, gearbox, heat exchanger, chamber, nozzle, solid motor, load cell, …), the **lines** between them in **media** that say what they carry (plumbing, electrical, signal or mechanical, each with its own colour and line style), a **bubble for each sensor** on the part it measures, and the inspector text for every part. Lua formulas make it live: how fast a line moves (`FM_OX / oxNominal`), when a valve is drawn open (`FV_CMD > 0.5`), how bright the plume is (`PC / pcNominal`) |
| **Lua modules** | Plain Lua the scripts load with `require` (`local stats = require 'util.stats'`): written on the Edit tab, or imported from files or a GitHub repository at a pinned commit, each loaded for the detector, the Game Master or both. See [Lua modules](#lua-modules) |
| **Failures** | The [failure library](#failure-libraries-in-lua): the **failure modes** (each with a name and a plain-language summary), and **rules**, each a Lua **check** for when the data look wrong, with the failure modes that could explain it. For each candidate, the rule says **how** that fault would cause the anomaly and gives a Lua **test** that rules it out or marks it likely from the other channels, with a sentence saying why. Documented in [`docs/FAILURES.md`](docs/FAILURES.md) |

```json
{ "id": "LC_F", "tag": "LC-F", "name": "Thrust (load cell)", "unit": "N", "group": "thrust",
  "range": { "lo": -200, "hi": 1000 }, "expected": { "firing": { "value": 444, "tolerance": 35 } } }
{ "id": "ISP", "name": "Specific impulse", "unit": "s", "group": "derived",
  "expression": "LC_F / ((FM_OX + FM_FU) * 0.001 * g0)", "when": "FM_OX >= minFlow and FM_FU >= minFlow" }
```

**Formulas are compiled to WGSL.** HotFire parses each expression (Lua 5.4 syntax and precedence: `+ − * / % ^`, comparisons, `and or not`, `math.sqrt`, `abs`, `exp`, `log`, `floor`, `ceil`, `min`, `max`, `pi`), checks its type and every name in it, and generates the derived-channel compute shader from the spec. Division (and `%`) by zero gives 0, defined that way on both the GPU and the CPU because WGSL leaves it to the GPU; any other ±∞ or NaN result is written as 0. The tests check the generated shader against a float64 evaluation of the same formulas.

**The Edit tab** shows the spec running now. Its header shows the result of the draft's checks, with **Discard** and **Apply**. Under it are four icon sub-tabs, named when you hover them: **Engine** (the spec running now, the built-in examples with **Run it** and **Edit a copy**, and the spec's [project](#the-spec-as-a-project): export, import and GitHub), **Channels** (the sensors, derived channels, constants, groups, roles and headline, as editable tables), **Schematic** (the drawing editor) and **Failures & simulation** (the failure library, the Game Master's simulation and their Lua). Every edit re-runs the same checks a bundle gets on import, and lists any problem by field (*derived[0] (OF): expression "FM_OX / / FM_FU": unexpected "/" (at character 9)*). **Apply** keeps the spec in this browser and restarts HotFire on it; **Export** downloads it; **Import** loads a project or a bundle into the editor, problems and all, so they can be fixed there. `#spec` opens the tab, and `#spec/engine`, `#spec/channels`, `#spec/schematic` or `#spec/failures` a sub-tab.

![The Edit tab's Channels sub-tab: the draft's checks with Discard and Apply, and the running biprop spec as editable tables of sensors, each with ID, tag, unit, range, calibration, redlines and expected reading ± tolerance](docs/spec.png)

**Three examples, built in.** They live in their own repository, [HotFire-Examples](https://github.com/Chriskm235/HotFire-Examples), one [project](#the-spec-as-a-project) folder each, which HotFire includes as a git submodule at `src/shared/spec/examples/` and builds in. In a clone made without `--recurse-submodules`, `git submodule update --init` fetches them.

- **100 lbf MMH/MON-3 biprop thruster** ([`examples/biprop-100lbf/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/biprop-100lbf)): the stand the Game Master simulates, converted from HotFire's old fixed channel table. A test checks every calibration, redline and chart setting against that table. O/F, Isp and c* are derived channels.
- **98 mm solid rocket motor** ([`examples/solid-motor/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/solid-motor)): chamber pressure, a load cell, case and nozzle thermocouples, two accelerometers, ambient pressure and the igniter command. With no propellant flow to meter, the GPU derives the **thrust coefficient** Cf = F / ((Pc − Pa)·At) and thrust in lbf instead. [**Try it**](https://chriskm235.github.io/HotFire/?engine=solid-98mm&replay=./examples/solid-98mm.csv) with its 7 s example recording ([`public/examples/solid-98mm.csv`](public/examples/solid-98mm.csv), made by [`scripts/solid-recording.mjs`](scripts/solid-recording.mjs)), or choose **Run it** and then **▶ Example run** on the Edit tab.

- **25 kN LOX/LH2 expander-cycle engine** ([`examples/expander-25kn/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/expander-25kn)): a cryogenic engine with a turbopump. The liquid hydrogen is pumped through the chamber's regenerative cooling jacket, which warms it from 21 K to a 233 K gas, about 3.2 MW of heat; that gas drives the turbine, which turns the fuel pump and, through a 1 : 3 gearbox, the LOX pump, and is then burned. A turbine bypass valve under closed-loop control holds Pc at 40 bar. The stand has helium tank pressurisation and purge, and chill-down bleeds that cool both pumps before a firing. 26 channels at 10 kHz; the GPU derives mixture ratio, Isp, c*, each pump's suction margin (NPSP, from the inlet pressure and the propellant's vapour pressure at the inlet temperature), the jacket's heat pickup and the turbine pressure ratio. Its library tells 14 failures apart, from a warm pump inlet to a cracked jacket. [**Try it**](https://chriskm235.github.io/HotFire/?engine=expander-25kn) with its [Game Master](https://chriskm235.github.io/HotFire/gamemaster.html?engine=expander-25kn&start).

![The solid motor example after replaying its recording, reviewed at T+ 4.5 s near the end of the burn: Cf holds about 1.457, chamber pressure shows the ignition spike, the spectrum finds the 180 Hz radial tone, and the failure detector, running the spec's Lua library, finds no anomaly](docs/solid.png)

### The spec as a project

A spec is a folder of small files, so that git can track it and a change shows up as a short diff in the one file it touches. Every file is plain text: JSON with its keys in a fixed order and one item per line where it helps, and each Lua script in its own `.lua` file. The same spec always gives the same files, byte for byte.

```
hotfire.json                  the project's id, name, description, roles and headline
README.md                     what the folder is (written once; yours to edit)
channels/                     groups.json, sensors.json, derived.json, constants.json
schematic/                    drawing.json (size, media, texts), parts.json, lines.json, sensors.json
stand/valves.json             the stand's valves and pumps, by tag
failures/failures.json        the library's timings and the order of its modes and rules
failures/modes/<mode>.json    one failure mode each
failures/rules/<rule>.json    one rule each, with its candidates
simulation/simulation.json    the Game Master's phases, knobs and noise
simulation/console.json       the operator console: plumbing, setpoints, permissives, redlines
lua/                          the Lua, as its own project
  scripts.json                the Lua modules and which side loads each
  library.lua                 the shared library
  rules/<rule>/check.lua      a rule's check, and tests/<mode>.lua for each candidate's test
  modes/<mode>/physics.lua    a failure's symptoms (and sensors.lua)
  simulation/model.lua        the engine model
  modules/pl/utils.lua        a module (the module pl.utils)
  .luarc.json, .luacheckrc, types/hotfire.lua, README.md
```

File names come from ids (`frozen:{ch}` is `frozen_ch`; two rules with the same id get `-2`, `-3`…), and `failures.json` lists those names in order. A rule's or mode's scripts sit in the `lua/` folder of the same name. The `lua/` folder opens on its own in an editor such as VS Code: [lua-language-server](https://luals.github.io/) and luacheck check it with `.luarc.json`, `types/hotfire.lua` (the API with its documentation, the spec's constants and its channel ids as a type) and `.luacheckrc` (the globals each kind of script can use). HotFire writes those four editor files itself and ignores them on reading, as it does any file that is not part of the project (a LICENSE, CI).

The **Project** section of **Edit → Engine** exports the project as a zip, or the spec as one bundle file, and imports a zip, a folder, its files or a bundle. Reading a project names the file at fault: *failures/failures.json lists the rule "pc-low", but there is no failures/rules/pc-low.json*.

**GitHub.** The same section keeps the project in a folder of a GitHub repository, from the page, through GitHub's API: no server, no proxy. Give the repository, and a [fine-grained personal access token](https://github.com/settings/personal-access-tokens) with *Contents: read and write* on it (a public repository can be read without one). The token stays in this browser, for the session or, if **remember** is ticked, until **Forget token**. It is sent only to api.github.com and never goes into the spec, an export or a commit. Each file is compared three ways, by git's own blob SHA-1: here, on GitHub, and as of the commit they last agreed on (kept in this browser). A file changed only on GitHub is pulled into the draft, one changed only here is pushed, and one changed on both is a conflict, settled file by file (**Take GitHub's** or **Keep mine**). Click a file to see its line diff. **Commit and push** makes one commit on top of the commit last read and moves the branch without force: if someone pushed in the meantime, GitHub refuses, and the page says to refresh. A pull goes into the draft, and **Apply** runs it.

![The Project section of Edit → Engine: the spec connected to a repository's main branch, the sensors file changed here with its line diff showing a sensor renamed, and a commit message ready to commit and push](docs/spec-github.png)

`?engine=<example id>` runs a built-in example for one visit without saving it. A spec can have up to 64 channels; HotFire sizes its GPU buffers from the spec and asks the GPU for its largest buffers, and the timeline keeps fewer, larger history blocks when there are many channels.

### Drawing a schematic

The Edit tab's **Schematic** sub-tab edits the draft spec's drawing. Pick a symbol from the palette and drag it into place (everything snaps to a 10-unit grid; the corner handle resizes). The **Line** tool draws a line in the chosen medium: click the part it leaves, click each bend (lines stay horizontal or vertical unless you hold Shift), then click the part it reaches, or press Enter for an open end such as a vent. The **Sensor** tool places a channel's bubble where you click, on the part under it or with a stem to the nearest one; the picker lists the sensors not drawn yet first. Select anything to edit every field in the properties panel: names, labels, the inspector's text and channel list, the heat glow, the formulas, the stand valve a part shows. Media have their own table. Delete removes, the arrow keys nudge, Ctrl+Z / Ctrl+Y undo and redo, and each change re-runs the spec checks, which name any line to a missing part, unknown medium, or formula over a channel the spec does not have.

![The schematic editor on the Edit tab: the tools and symbol palette, the biprop's drawing with the ox run tank selected, and its properties](docs/schematic-editor.png)

**draw.io.** **Import draw.io…** reads a `.drawio` or `.xml` file from [draw.io / diagrams.net](https://www.drawio.com), compressed or not. **Export draw.io** writes the drawing with every spec field kept as draw.io properties (Edit Data, Ctrl+M), so it can be rearranged in draw.io and imported back unchanged; [`public/examples/solid-motor.drawio`](public/examples/solid-motor.drawio) is the solid motor's. A diagram drawn from scratch in draw.io imports by its looks, and the editor lists every guess it made:

- a shape's style picks its symbol (a cylinder is a tank, a rhombus a filter, a P&ID valve a valve), and a two-line label becomes label and sub-label;
- an edge joins the parts at its ends, in the medium nearest its colour, or in a new one; an orthogonal edge keeps its right angles;
- a circle labelled with a channel's tag (`PT-OX`) becomes that sensor, on the part its edge leads to;
- text becomes text, and shapes inside groups keep their place on the page.

Properties added in draw.io override the guesses: `part`, `symbol`, `name`, `partOf`, `heat` (`TC_WALL 20 1000`), `open`, `level` and `standValve` on a shape; `sensor`, `part`, `rms` and `states` on a circle; `medium`, `from`, `to` and `flow` on an edge.

### Failure libraries in Lua

A spec's `failures` section makes the [failure detector](#failure-detection) work for that engine. HotFire runs real **Lua 5.4**, compiled to WebAssembly ([wasmoon](https://github.com/ceifa/wasmoon)), in the browser. Once per 100 ms monitor window, every rule's **check** reads the GPU's statistics of the window: mean, σ, min, max and redline exceedances. It can also read the last 3 s of history (slopes, earlier means, recent maxima), the stand's state from the firing command (on, off, pulsing, just cut off), and what the spec says each channel should read. The check returns a warning, an error, or nothing. While an anomaly shows, each candidate's **test** weighs the other channels and returns `likely(why)` or `ruled_out(why)`. `why` is the sentence the inspector and the log show. The solid motor's rule for a fire command with no chamber pressure:

```lua
-- check: an error once the fire command has been on 1 s and Pc never rose
if command ~= 'on' or onFor < 1 then return 0 end
if recentMax('PC', math.min(onFor, 3)) >= minPc then return 0 end   -- a burn that has ended
if m('PC') < minPc then return 2, nil, 'IGN-CMD on for ' .. f1(onFor) .. ' s; PC ' .. f1(m('PC')) .. ' psia' end
return 0

-- test for "Pc transducer reading low": thrust says whether the motor is burning
if m('LC_F') > 200 then return likely('thrust reads ' .. f1(m('LC_F')) .. ' N: the motor is burning and PC does not see it') end
if m('LC_F') < 50 then return ruled_out('no thrust either (LC-F ' .. f1(m('LC_F')) .. ' N): nothing is burning') end
```

An `each` list repeats a rule for every channel in it: one "pinned to a rail" rule covers all eight of the solid motor's analogue sensors. A shared `library` holds helpers such as `burning()`. A check must hold before an anomaly opens and stay clear before it closes. A verdict must hold 0.5 s before it changes, and a ruled-out cause stays ruled out. The one cause left standing becomes likely. All the rules run in one call into Lua per window, with the statistics in and the results out each packed into one string: the solid motor's 13 take under a tenth of a millisecond, the biprop's 83 about a third of one. Mistakes are reported by place: an unknown failure mode, channel or schematic part, a Lua syntax error with its rule and line, or an error at run time, which goes to the Log tab. A library with errors cannot be applied. The format and every function a script can call are in [`docs/FAILURES.md`](docs/FAILURES.md).

The solid motor example ships with a small library of 9 failure modes and 5 rules, 13 once expanded: a sensor pinned to a rail, a channel frozen during the burn, no ignition, a thrust coefficient above its band, and fast case heating. It tells a dud igniter from a Pc transducer that cannot see the burn by the thrust, and a load cell reading high from throat erosion by whether thrust or Pc moved. Its example recording replays with no anomaly. A second recording, [`pc-line-broken.csv`](public/examples/pc-line-broken.csv), is the same firing with the Pc transducer's line broken before ignition ([**try it**](https://chriskm235.github.io/HotFire/?engine=solid-98mm&replay=./examples/pc-line-broken.csv)). The library raises *No ignition*, rules out the igniter and the firing circuit because the load cell shows full thrust, and leaves the Pc transducer as the likely cause:

![The solid motor's failure library on a recording with the Pc transducer's line broken: the log shows the No ignition error and the diagnoses, and the anomaly inspector marks a Pc sensor fault likely, with the igniter and the firing circuit ruled out by the 2,821 N of thrust](docs/failures-solid.png)

The biprop example's library is HotFire's original detector, ported from TypeScript to Lua: 21 failure modes and 26 rules, 83 once expanded per channel, described under [Failure detection](#failure-detection). Its library opens with the stand's datasheet numbers (a test checks them against the operating point the simulator is built on) and each channel's typical noise, then the helpers the rules share. Two features keep it short: `vars` gives each channel of an `each` rule its own words and part, so one *flow low* rule covers both feed lines, and `needs` lists channels a rule reads without showing on their charts. Its verdicts on all 27 Game Master fault cases are the same as the TypeScript rules gave. A spec with no failure library runs no detector; its redlines are still checked.

### Simulating an engine from its spec

A spec's `simulation` section lets the Game Master run that engine with no code of its own: a test sequence of phases, each with a firing-command value (or a pulse train), and a Lua **model** stepped at 1 kHz that sets every sensor's true value, noise, tones and resonances. The Game Master fills in the samples between steps at the spec's sample rate, so a 180 Hz case tone comes out at 180 Hz in HotFire's FFT. Each failure mode can carry **symptoms**: the clues an operator should spot, the knobs the Game Master offers (a sensor, a gain error, an erosion rate), default timing, and Lua that changes the engine (`physics`, through an `fx` table the model reads) or what a sensor reports (`sensors`: `pin()`, `out()`, `quiet()`). The Game Master builds its failure cards from them.

```lua
-- the solid motor's model: the igniter lights the grain once, unless a dud igniter failure says not
if command > 0.5 and onFor == 0 and not fx.noFire then firedAt = t end
if firedAt and litAt == nil and t >= firedAt + IGN_DELAY then litAt = (not fx.dud) and t or false end

-- symptom of "Frozen sensor" (sensors): hold the reading it had when the fault started
if mem.v == nil then mem.v = get(p.channel) end
out(p.channel, mem.v)
quiet(p.channel)
```

The solid motor ships with a model ported from the script that wrote its recording, and symptoms for all nine failure modes. The DAQ fault, for example, freezes or drops out every channel at once, and the igniter failure gives a small pop from the igniter with no burn. A test runs it through the GPU into HotFire's detector, which runs the same spec's rules without seeing the simulation. Two healthy firings raise nothing. Each injected failure opens the rule that looks for it, and the true cause comes out likely, except an open firing circuit, which these sensors cannot tell from a dead igniter. The simulation's format and Lua API are in [`docs/SIMULATION.md`](docs/SIMULATION.md).

The biprop is simulated the same way. Its spec carries a 4 kHz model of the thruster, its feed system and the vacuum stand (valve lag, chug, load-cell ringing, water hammer, structural resonances), symptoms for all 21 of its failure modes, two one-click presets, and the operator console's hook into the stand's plumbing. Suites 8, 12 and 14 were written against the old hand-written TypeScript simulator, and the spec passes them. The console's timings are now measured in its 4 kHz scans, and one roughness margin is slightly wider.

### Editing the failure library, the simulation and their Lua

The Edit tab's **Failures & simulation** sub-tab edits the whole library and the Game Master's side of the spec. Its list holds the failure modes and the rules, each with its scripts under it, then the library-wide settings and shared code, and the simulation: its test sequence, its quick anomalies and its model.

- **A failure mode** opens as a form: its id, name, category and summary, and where it is used (the rules that name it as a cause, the schematic parts that link to it, the quick anomalies that inject it). **Let the Game Master inject it** gives it symptoms: the clues, when it starts and how it ramps and ends, and its knobs (a number, a choice or a sensor, each with the fields its type needs), with its physics and sensors scripts under it in the list. Renaming a mode renames it in every rule, part and quick anomaly; deleting one removes those mentions and lists each.
- **A rule** opens as a form: its id, title, part, channels, the *each* list and its per-channel *vars*, the channels it also reads, and its timings. Below are its **candidate causes**: the failure mode, the channel a sensor fault would be on, the *because*, and a button to its test. Rules can be added, duplicated, moved and deleted (a delete takes a second click), and a rule starts as one on a sensor that never fires (`return 0`). **Trigger, every sample** takes a formula the GPU checks on every sample, so the anomaly the check opens starts at the exact sample the trigger first held on, with no persist time.

![A rule's form on the Edit tab: the biprop's hard-start rule with its channels, timings, and the trigger PC > 160 and FV_CMD > 0.5, checked on every sample, above its candidate causes](docs/rule-trigger.png)

- **Firing and the log** opens as a form for how the detector follows a firing from the firing command: how long the command must be on before rules see `firing`, and off before they see `off`, and how the run log words each firing. That means what the command turning on, off and pulsing is called (the biprop's *Main valve opened*), and which channels the steady-firing entry quotes. Each empty field shows its default greyed (*IGN-CMD on*, the first three headline channels), and the form shows the log entries as they will read.
- **The test sequence** opens as a form: the sample and model rates, whether the operator console is offered, and one row per phase. Each phase has its id, status text, menu name, length, firing command (off or on, or pulsed with its on and off times) and whether the stand can be held in it. Phases can be added, moved and deleted, and the form shows how long one pass takes. A phase id is also what the Lua sees as `phase`, so renaming a phase that a script quotes (`phase == 'burn'`) leaves a note naming each script still to change.
- **The quick anomalies** (the Game Master's one-click failure buttons) open as a form, one row each: the id, the button's text and tooltip, the failure mode it injects, and its knobs and timing. An empty knob or timing field keeps the mode's own value, shown greyed. Pointing a button at another mode drops the knob values that mode does not have. A new one injects the first simulated mode that has no button yet.

A new rule or mode passes every check except what only a person can write: a summary, clues, a *because*. The spec checks name each one until it is written. A spec with no library gets a **Start a failure library** button, and one with no simulation a **+** that gives it an idle phase and an empty model.

![The firing and log form on the Edit tab: the biprop's firing and settling times, its wording (main valve opened, closed and pulsing, quoting PC, LC_F and OF), and the five log entries a firing will give](docs/firing-log-editor.png)

![The test sequence editor on the Edit tab: the biprop's five phases (pre-fire, burn, coast, a pulse train of 50 ms on and 100 ms off, and purge), each with its status text, length, firing command and hold, one pass being 14 s](docs/sequence-editor.png)

![The failure library editor on the Edit tab: the biprop's flow-low rule, one copy per flowmeter with per-channel vars, and its six candidate causes with the channel each sensor fault would be on and why each would explain low flow](docs/library-editor.png)

Every Lua script opens in a code editor ([CodeMirror 6](https://codemirror.net/)): the shared library, each rule's check, each candidate's test, each failure's symptoms and the simulation's model. It has Lua highlighting, line numbers, bracket matching, auto-indent, folding, search (Ctrl-F), undo, and Ctrl-/ to comment a line out. The editor loads the first time a script is opened, so the rest of the page does not wait for it.

- **Errors.** As you type, real Lua 5.4 compiles the script (it does not run it). A syntax error is marked on its line with a red wavy line, and named in the note as Lua reports it (*line 3: 'end' expected (to close 'if' at line 1) near <eof>*). Lua gives no column, so the token it names is underlined only where its line has it once. The spec checks refuse a draft with a script that does not compile.
- **Warnings.** A script that compiles is read by [luacheck](https://github.com/lunarmodules/luacheck), in its own Lua state. It knows the script's API, the spec's constants, and what the shared library or the model defines. It marks, in yellow: a name nothing defines (a typo such as `mm('PC')`), a global set by mistake, a local never used, code that cannot be reached. The editor adds a channel id in quotes that the spec does not have (`m('PCC')`). Point at a mark to read it. Warnings do not stop a draft being applied. None of the three examples gives any.
- **Completions and notes.** Ctrl-Space, or typing, offers what the script can use, each with a line of documentation:
  - the script's arguments (`ch`, `now` in a check or a test; `level`, `age`, `p`, `mem` in a symptom);
  - its side's API: the detector's for checks, tests and the shared library, the Game Master's for symptoms and the model;
  - the spec's constants with their values, and the shared library's or the model's own names;
  - inside quotes, the channel ids with their tags and units (sensors only for the Game Master), and the phase ids;
  - after `p.`, the failure's knobs; after `fx.`, the keys the scripts use; after `cutoff.`, `pulsing.` and `math.`, their fields.

  Pointing at an API name, a constant or a channel id shows the same note. A **?** beside each script names its API and the editor's keys.
- **Right-click a name** for a menu (or use F12, Shift+F12 and F2). The menu follows Lua's own scopes, from luacheck's parser, so a local's namesake in another function or the same word in a string is left alone.
  - **Go to definition** jumps to a local's declaration. For a name the shared library or the model defines, it opens that script at the definition. A constant or a channel id in quotes goes to its row on the Channels tab, and `p.<key>` goes to the knob in its failure mode's form. A built-in name shows its note instead.
  - **Find all references** lists every place the name means the same thing, script by script, each with its line number and text. Click one to open that script at that place. It reaches:
    - a local in its own script;
    - a global (the shared library's or the model's, or an API name) in every script on its side;
    - a constant, or a channel id in quotes, in the scripts of both sides;
    - a knob `p.<key>` in its failure's two symptom scripts.

    A script that does not compile cannot be read, so the list names it instead of passing over it.
  - **Rename…** opens a box over the name. A local is renamed everywhere it is used in the script. A name the shared library defines is renamed in the library and in every check and test that uses it; one the model defines, in the model and every symptom script. The box says how far the rename reaches before you press Enter (*21 places in 17 scripts*). It refuses a name that is not valid Lua, is a keyword, is part of the API or a constant, or is already in use there. The API, constants, channels, knobs and a body's arguments keep their names.
  - **Select all occurrences** puts a cursor on each place it is used. **Cut**, **Copy** and **Paste** stand in for the browser's own menu.
- **The outline** beside the editor lists the script's symbols: its functions with their arguments (`ƒ`), its globals (`◆`) and top-level locals (`◇`), and the fields of a table they are given, each nested under what it belongs to. Functions defined inside other functions or in a table are listed too. Click one to go to it. The entry the cursor is in is marked and kept in view. While the script does not compile, the last outline stays, greyed. The **☰** button hides or shows it, and the browser remembers which.
- **Go to symbol** (Ctrl+Shift+O, or the menu) opens a picker over the same symbols. Type a few letters in order: *pcexp* finds `pcExpected`, and names that start with them, or have them at word starts, come first. **All scripts** (or Ctrl+Shift+O again) widens it to every script: the scripts themselves by name (*no-light · physics*), and every function, table and variable of the library and the model. Enter goes to the highlighted one.

![The Lua editor's right-click menu over pcRatio in the biprop's pc-low check: go to definition (F12), find all references (Shift+F12), rename (F2), select it, cut, copy and paste](docs/script-menu.png)

![The shared library in the Lua editor with its outline beside it: NOMINAL, TYPICAL, BANDS and the others with their fields nested, then the functions with their arguments, pcRatio marked where the cursor is](docs/script-outline.png)

![Go to symbol over every script: "nolight" typed, with the no-light physics script and the no-light tests of three rules offered, the matched letters highlighted](docs/script-symbols.png)

![Find all references for pcRatio: 21 references in 17 scripts, grouped by script (the pc-low check, the shared library where it is defined on line 120, the tests that call it), each with its line number and the name highlighted](docs/script-references.png)

#### Lua modules

- **Lua modules.** The list's **Lua modules** group holds plain Lua that the other scripts load with `require`. **+ module** adds one empty, from `.lua` files, a zip or a folder (`pl/utils.lua` is the module `pl.utils`, `pl/init.lua` is `pl`; a library's tests, specs and examples are left out), or from the web. A GitHub file, folder or repository URL is read at the commit its branch or tag is at now. The module keeps that repository, path, branch and commit, and the licence GitHub or the file's header names, and **Update** reads it again on purpose. **Loaded by** says whose scripts can load it: the detector's, the Game Master's or both. Each side puts its modules in `package.preload` before any script runs, so the shared library and the model can `require` one at their top; `require` finds nothing else. A `require` of a module the spec does not have, or that only the other side loads, is marked in the editor, and Ctrl-Space after `require '` offers the names. F12 on the name opens the module. Renaming a module rewrites every `require` of it.
A spec's scripts and modules are files in the `lua/` folder of [its project](#the-spec-as-a-project), which GitHub keeps with the rest of the spec.

![A Lua module on the Edit tab: util.stats, loaded by both sides, with its mean and outside functions in the editor and the outline](docs/script-module.png)


![A rule's check in the Lua editor on the Edit tab: the biprop's pc-low check highlighted, with two lines typed into it. luacheck marks an unused local, a channel the spec lacks (PCC) and an undefined name; the note says 4 warnings, and the completion list offers typical(id) with its documentation](docs/scripts.png)

## What HotFire computes

Each frame, the GPU processes whatever arrived (320,000 samples/s from the Game Master: 16 channels at 20 kHz). The channel counts below are the biprop's; every buffer is sized from the running engine spec:

| Step | Shader | What it computes |
|---|---|---|
| 1. Calibrate | [`calibrate.wgsl`](src/hotfire/gpu/shaders/calibrate.wgsl) | ADC counts → engineering units with a per-channel cubic (identity for sources already in engineering units), written into a 2¹⁹-sample-per-channel ring buffer |
| 2. Derive | generated from the spec ([`channel-set.ts`](src/shared/spec/channel-set.ts)) | Every derived channel of the spec, per sample: for the biprop **O/F, Isp, c\***, gated off below 10 g/s of either propellant |
| 3. Reduce | [`stats.wgsl`](src/hotfire/gpu/shaders/stats.wgsl) | Count, mean, σ, min and max for all 19 channels over the window (up to 400,000 samples each, **7.6 M values per frame**), plus **redline exceedance counts and the first-exceedance index**. The same reduction runs again over the newest 100 ms at the live end, for the [failure detector](#failure-detection) |
| 4. Decimate | [`decimate.wgsl`](src/hotfire/gpu/shaders/decimate.wgsl) | Min/max envelope with one column per screen pixel, so a single 50 µs spike is never dropped |
| 5. Spectrum | [`fft.wgsl`](src/hotfire/gpu/shaders/fft.wgsl) | Radix-2 Stockham FFT (N = 4096, Hann) of the injector accelerometer, plus the dominant-peak search and its frequency in Hz |
| 6. Finalize | [`finalize.wgsl`](src/hotfire/gpu/shaders/finalize.wgsl) | The finishing math for display: mean = K + mean(x − K), variance = M2/n, σ, chart autoscale, redline heights, window length and "first exceeded N s ago", plus the hover tooltip's time and value range |
| 7. Draw | [`render.wgsl`](src/hotfire/gpu/shaders/render.wgsl) | Vertex shaders read the envelope and finalized results directly. Sample data never makes a round trip through JavaScript to be plotted |
| 8. Remember | [`history.wgsl`](src/hotfire/gpu/shaders/history.wgsl) | Every 256 samples (12.8 ms at 20 kHz) become one block summary (n, mean, M2, min, max, redline exceedances) kept for the whole run, for the [timeline](#timeline) |

About 3.6 KB of finished, display-ready numbers comes back to the CPU each frame. JavaScript formats them as text, and the failure detector compares them with what the stand should read; neither does any arithmetic on the samples (see [What runs on the CPU](#what-runs-on-the-cpu)). The spectrum's frequency axis follows the source's sample rate.

```
 any source ──f32 values (EU or counts)──▶ calibrate ─▶ ring buffer (GPU, 19 ch × 524,288 f32)
                                           derived  ─▶      │
                    ┌───────────────────────────────────────┼────────────────────┐
                    ▼                                       ▼                    ▼
              stats (window + "now")                 decimate (min/max)     FFT + peak (Hz)
                    ▼                                       │                    │
              finalize (mean, σ, axes, redlines,            │                    │
                        timing, hover probe)                │                    │
                    │  ~3.6 KB readback, text only          │                    │
                    ▼                                       ▼                    ▼
          KPIs, redline monitor, table             strip-chart vertex shader   spectrum

 ring ──summarize──▶ history blocks (whole run) ──▶ window stats / envelope at the playhead
```

## Timeline

The **Timeline** is a thin notched bar in its own band of the pinned top bar, on a darker ground under the row of view tabs, so it stays in reach however far you scroll and its width never changes. It covers the whole run since the source connected, with notches and timestamps along it, the playhead, and a shaded window. Click or drag anywhere on it, or press **← / →** (Shift for 10 s steps) wherever the focus is on the page, except in a text field or the Data source dialog. Every view then moves to that moment: the KPIs, strip charts, redline monitor, statistics table, spectrum, the engine schematic and its inspector, and the failure detector's markers, which show the anomalies that were open at the playhead. Drag the handles at either end of the shaded window to set a custom timeframe: the start handle moves the start, the end handle moves the end (the playhead), and dragging the end to the right edge follows live again. A focused handle moves 0.1 s per arrow key (Shift for 1 s). A custom timeframe deselects the 1 / 5 / 10 / 20 s buttons, and its length shows beside the time. **▶ Play** replays from the playhead at real time. While you look back, a green **● Go Live** button in the top bar takes you back to the newest data (as does End on the timeline). New data keeps arriving meanwhile.

![Reviewing a hard start 37 s after it happened: the timeline's handles set a custom 4.1 s timeframe around it, so no window-length button is selected, and every view shows just that span](docs/timeline.png)

How it can show the past:

- **The last 26 s are held at full rate** (the 2¹⁹-sample ring, marked by a blue rail under the track). A window there is computed from the samples, exactly as it was live: a test checks that scrubbing back gives bit-identical numbers.
- **Everything is also kept as block summaries** on the GPU. Every 256 samples become one block holding the same statistics the window reduction uses (count, mean, M2, min, max, redline exceedances), and statistics merge exactly. So any older window is rebuilt from its blocks with the same mean, σ, min, max and redline counts, at block resolution (12.8 ms). The charts are drawn from block min/max, so a one-sample spike from an hour ago is still visible.
- **The spectrum needs full-rate samples**, so it is shown only while the 4,096 samples before the playhead are still in the ring. Older windows say so instead of showing a stale spectrum.
- **The whole run fits.** The store holds 131,072 blocks (80 MB of GPU memory; 28 minutes at 20 kHz). When it fills, neighbouring blocks merge in pairs and the block size doubles, so nothing is dropped: an hour is held at 25.6 ms blocks, a day at about 0.8 s.

The run's history starts again when a new source (or a new sample rate) takes over.

## Engine schematic

HotFire's **Schematic** tab, the view it opens on, is a live P&ID-style drawing of the engine and its stand, drawn from the [engine spec](#engine-specs) (a spec with no drawing shows a notice that points to the editor). For the biprop: helium pressurant → regulators → run tanks → feed lines (filter, flowmeter, feed thermocouple) → main valve → injector → chamber → nozzle, inside the vacuum cell with its pump, plus the thrust stand, 28 VDC power, valve driver, DAQ and this GPU viewer. Every sensor sits where it is mounted, with its live value beside it. The solid motor's shows the motor on its thrust stand: forward-closure pressure, the load cell against the thrust wall, case and nozzle thermocouples, the firing box and igniter, and a plume that brightens with chamber pressure. The expander engine's draws the turbopump as one shaft: the LOX pump, the gearbox, the turbine and the fuel pump, with the shaft's line moving at the measured speed. Below them the hydrogen runs from the fuel pump to the nozzle end of the cooling jacket, back along the chamber as a warm gas, through the turbine or round it through the TBV, and into the injector. The headline gauges (the spec's headline channels and the dominant vibration) stay on the Telemetry tab, so the drawing starts right under the top bar.

- **What flows where.** Oxidiser, fuel, helium, electrical power, sensor signals, exhaust and mechanical load paths each have their own colour *and* line style (validated as a colour-blind-safe set). Dashes move at the measured flow rate (each medium's flow formula in the spec), so a closed valve, a starved line or a leak flowing with the valve shut is visible at a glance.
- **Heat.** Every part with a thermocouple glows orange with the temperature it reads, relative to the range that part is expected to see: the chamber with its wall (TC-WALL, room temperature to its 1000 °C redline), the throat and nozzle (TC-THR, room temperature to its 1250 °C redline), and the ox and fuel feed lines, whose heat fills their thermocouple bubbles (TC-OXF, TC-FUF) across the 10–30 °C propellant band, so the pipes keep their propellant colours. So a full glow on the engine means a part at its redline, and a feed thermocouple shows how warm its propellant is. The chamber lights up as its wall heats and fades as it cools after shutdown.
- **Inspector.** Click any part or sensor and an inspector opens at the side (a slide-in drawer on narrow screens). It shows GPU strip charts and live values for every sensor on that part with μ, σ, min, max and redline status, what it is connected to (clickable), how it affects the other readings ("injector pressure = Pc + 38 psi × (flow/nominal)²"), and which failure modes can start there.
- **Alarms.** A part or sensor over a redline turns red, and a status line names it, e.g. *Combustion chamber · O/F*.
- **Anomalies.** An amber triangle (warning) or red circle (error) marker sits on the sensor where the [failure detector](#failure-detection) found something wrong, with a count when there is more than one. Click it to open the anomaly inspector. A part's inspector lists the anomalies on that part.
- **Stand state.** If the source reports the stand's discretes ([`state` messages](docs/API.md#state-the-stands-discretes-optional)), a badge in the top bar shows the firing-control state and how long it has held (*ARMED · 4.2 s*), on every tab. Clicking it opens the DAQ and sequencer on the schematic. The helium isolation, tank pressurisation and vent valves, the GN₂ injector purge and the vacuum pumps are drawn on their lines, filled when open, and a vent or purge line flows while its valve is open. The inspectors list them too. The states are kept sample by sample for the whole run, so scrubbing the timeline back shows the stand as it was at the playhead. A source that sends no discretes sees the drawing without them.

![The Schematic tab during a held burn, with the combustion chamber's inspector open](docs/schematic.png)

![The solid motor's schematic from its spec, reviewed at T+ 3.2 s mid-burn: the igniter circuit live, the plume at full chamber pressure, the case and nozzle glowing with their thermocouples, and the motor's inspector](docs/schematic-solid.png)

![The expander engine's schematic at its rated point: the LOX pump, gearbox, turbine and fuel pump on one shaft at 42,000 rpm, liquid hydrogen to the cooling jacket and warm hydrogen gas back to the turbine, the bypass valve 30 % open, Pc 40 bar and 25 kN](docs/schematic-cryo.png)


**Links into HotFire.** `#schematic` opens this tab, and `#schematic/chamber` also opens that part's inspector (part ids are the spec's, e.g. `injector`, `tank-ox`, `feed-fu`, `valve` on the biprop, `motor`, `nozzle`, `cell` on the solid motor). They combine with the data-source options, e.g. `?source=ws://localhost:8080#schematic/injector`.

The drawing only places GPU readouts; its calculations (line speed = measured flow ÷ nominal, valve and plume state) are spec formulas and are tested, as is the map itself: every channel drawn on the right part, every connection real, and every set point quoted in an explanation read from the shared operating point. The inspector names a part's failures from the spec's failure library; for the biprop, a test checks that list against the Game Master's faults both ways.

## Failure detection

What the detector looks for comes from the engine spec's [failure library](#failure-libraries-in-lua), written in Lua. What follows describes the biprop example's library. Every frame, the GPU reduces the newest 100 ms of every channel at the live end (step 3 above). The failure detector checks those finished numbers against what the stand should be doing in its current state: valve shut, starting, steady firing, pulsing or shutting down. It looks for two kinds of anomaly:

- **Sensor anomalies**: a channel reading something no healthy sensor would. It is pinned at the end of its range, spikes to full scale and back, is frozen (σ = 0, which real sensors never show), or is far noisier than usual for the state.
- **Process anomalies**: a value outside a safe margin of what the other sensors say it should be. Examples are chamber pressure low or high for the metered flow, thrust that disagrees with Pc, flow that disagrees with tank pressure, a run tank off its set point, flow or combustion with the main valve shut, a hot wall or a chamber that never heats, the vacuum cell high or rising, thrust ringing after a start or stop, a strong tone on the accelerometers, a pressure spike at ignition, Pc that keeps falling after cutoff, pulses that fall short of full Pc, and Pc dropping out as a flowmeter spikes.

Each anomaly is a **warning** (outside the margin) or an **error** (far outside it, or a reading that cannot be real), and a warning can escalate. An anomaly must persist before it opens and stay clear before it closes, so one noisy frame raises nothing. A rule can also have a **trigger**, a formula the GPU evaluates on every sample (`PC > 160 and FV_CMD > 0.5`). It times the anomaly and the check still judges it: a check that holds while the trigger does opens at once, starting at the sample the trigger first held on ([FAILURES.md](docs/FAILURES.md#triggers-every-sample)). The examples use them for sensors pinned or spiking to a rail, and the biprop for a hard start: a thermocouple that goes open is reported at the sample it failed (T+ 0.5002 s) instead of 0.2 s later. Where nothing could be judged, the detector does not guess: it does not compare thrust with Pc while the chamber pressure sensor is itself pinned, for example.

Anomalies appear as warning or error symbols on the engine schematic, on each affected strip chart's header, in the Telemetry tab's **Failure detector** panel, in the part inspectors and on the **Log** tab, whose badge counts what is open now. Click any of them to open the **anomaly inspector**. It shows what was seen and when, on which part and channels, with **Go to T+** and **Show on schematic** buttons, and a ranked list of **failures that could explain it**.

![Helium ingestion injected during a burn: the detector flags chamber pressure low for the metered flow, and the inspector names helium ingestion as the likely cause after ruling out seven others](docs/anomaly.png)

**Possible causes.** Each anomaly lists the failure modes that could produce it, taken from the failure modes in the biprop spec's library ([`examples/biprop-100lbf/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/biprop-100lbf)). They use the same ids as the Game Master's fault library, and a test checks the two match both ways. HotFire still never imports the Game Master and never knows which fault is injected. Each candidate has its own evidence test on the other channels. Some examples:

- A manifold leak loses propellant steadily, so a low Pc with a steady flow points to a leak. When Pc and the flow both wander, the cause is helium bubbles instead.
- Thrust that agrees with Pc rules out a fault in the Pc transducer.
- A Pc that reads nominal while a flowmeter is off points to the flowmeter, not the feed.
- A crackle near 5.5 kHz on the accelerometers is cavitation.
- A turbine flowmeter over-speeds in gas. When Pc drops out in the same 100 ms that one flowmeter jumps 20–40 % above its mean, a slug of helium is passing through that line. A Pc connector fault is ruled out because thrust dips too, and cavitation because it lowers the metered flow rather than raising it.
- A healthy valve leaves Pc at zero about 30 ms after cutoff. The detector times the cutoff to the sample from the valve channel's mean in the window that saw it, so it knows exactly how long ago the command dropped. Pc still falling 20–120 ms later, with the flowmeters still turning, is a valve closing slowly.
- In a 50 ms pulse a slow valve never opens fully, so the pulses peak low, as they would with a clog. A lag only spreads each pulse out, though: Pc summed over the last 2 s of the train still equals valve duty × full Pc. A restriction cannot do that, so the clog is ruled out.
- A valve stuck part-open does lower that average, but it throttles both propellants together, so the pulses keep their normal O/F. The O/F comes from each flowmeter's means summed over the same 2 s. A clog restricts one line and moves O/F. Normal O/F with both flows short makes the valve likely and rules the clog out; a shifted O/F does the reverse. Flowmeters that fall with Pc rule out a Pc sensor fault.

**The expander engine.** Its library ([`examples/expander-25kn/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/expander-25kn)) has 14 failure modes and 15 rules, 46 once expanded. In a closed loop the controller hides many failures: it holds Pc, so the evidence is in what it had to do. A bypass valve nearly shut in steady firing means the turbine is short of power. Then the bearing temperature, the vibration's strongest tone (at shaft speed for a damaged turbine, at 0.42 × shaft speed for a bearing cage), the jacket's pressure drop for its flow and the LOX valve's drop tell a jacket leak, turbine damage, a worn bearing, a blocked jacket and a sticking LOX valve apart. A mixture ratio off its rated value with Pc, the pump speed and the bypass all at their usual values is a flowmeter reading wrong, not the engine. A pump short of suction margin is blamed on a warm inlet, the LH2 tank blowing down, or the LOX filter, by the inlet temperature, the tank pressure and the drop from tank to pump.

**Monitoring as the state changes.** The detector keeps judging every open anomaly as the stand moves through valve opening, steady firing, cutoff and the next burn. A cause that the new evidence contradicts is **ruled out** and stays ruled out, with the evidence and its time. A cause is marked **likely** when its evidence is distinctive or it is the only one left. Each verdict is written to the log. A clog injected at the start of a pulse train, for example, is raised in under 0.5 s, and by the end of the run the regulator and the main valve have been ruled out and the clog is likely.

**Coverage.** A test (suite 14) injects each Game Master fault into a simulated run and requires the detector to decide that the true cause is likely. It covers 27 cases: the six sensor faults; a feed-line leak, clog, cavitation, helium bubbles, helium slugs in either line, a regulator failure, and a main valve that fails to close or closes slowly; hard start, chugging, acoustic instability, no light, throat erosion and lost film cooling; a loose thrust-stand mount, a mysterious vibration and a vacuum pump trip. Fault-free runs of the full sequence, a held burn and a held pulse train must raise no anomaly at all. A further test holds a pulse train with a slow valve and with a valve stuck part-open, where the valve must come out likely and the clog ruled out, and with a 60 % fuel clog, where the reverse must happen. The healthy runs, the slow and stuck valves and the slugs are checked again with an update every 16 ms, as the viewer runs at 60 frames/s.

**Limitations.** In the viewer, a slow valve is caught at the next cutoff for strokes of about 20 ms or more (a healthy valve strokes in about 8 ms). Pulses fall short only from about 80 ms, and the test's coarser 100 ms updates catch the cutoff from about 80 ms too. In a pulse train, a clog is seen only once it costs the pulses more than 15 % of full Pc: about 40 % of the fuel flow or 25 % of the ox. In a steady burn a smaller clog still shows as low flow. Some anomalies leave more than one cause **possible** when the numbers cannot tell them apart, for example a regulator fault and a drifting tank-pressure sensor while the engine is off. A noisy load cell can show briefly as thrust ringing before its noise anomaly opens.

## Log

The **Log** tab is the run's record, newest first. It holds:

- **State changes** from the source's discretes: the firing-control state and every valve opening or closing.
- **Milestones**: stream started and ended, main valve opened, steady firing (with Pc, thrust and O/F), main valve pulsing, and how each firing ended. A firing ends with its length and peak Pc, as a short firing, or as a pulsed firing with its valve duty cycle.
- **Warnings and errors** from the failure detector, including escalations and clears.
- **Diagnoses**: each cause ruled out or found likely, with the evidence.

Filter by **All**, **State and milestones**, **Warnings and errors** or **Diagnosis**. **Go to** on any row moves the timeline to that moment, so every chart, the schematic and the detector's markers show the stand as it was then. **Inspect** opens the anomaly. The side panel lists every anomaly this run, with its time and cause summary; its **?** explains how the detector works. `#log` opens the tab directly.

![The Log tab after helium ingestion during a burn: the warning, the diagnoses that ruled causes out and named helium ingestion, and the milestones of the burn and pulse train that followed](docs/log.png)

## Game Master: simulator and failure injection

Open [`gamemaster.html`](https://chriskm235.github.io/HotFire/gamemaster.html), or **Game Master ↗** in HotFire. It simulates the engine spec HotFire runs (they share the browser's storage, and `?engine=` works on both pages). It runs the spec's own model and failure symptoms ([see above](#simulating-an-engine-from-its-spec)); a spec without a `simulation` section gets the example biprop's. The rest of this section describes the biprop. A Web Worker runs the simulated DAQ: **16 channels at 20 kHz** in engineering units from a ~100 lbf MMH/MON-3 thruster on a vacuum stand. The test sequence is pre-fire, a 3 s steady-state burn, coast, a 50 ms / 100 ms pulse train, then purge. **Test mode** loops the full sequence, holds the stand in any one phase (`?mode=burn`, `prefire`, `coast`, `pulse` or `purge`), or hands it to the **Operator console** (`?mode=console`). A chip shows how many HotFire viewers are listening; a viewer opened later picks up the stream on its own.

**The engine starts off.** Nothing streams until you press **Start** (or open the page with `?start`). **Stop** ends the stream, so HotFire shows it ended, and the next start is a new run from t = 0. **Pause** freezes a running engine.

Pick a failure, tune it, choose when it starts (immediately or at the next ignition, after an optional delay), how fast it grows, and when it ends (when cleared, after a set time, or at shutdown). **Hard start** and **Fuel starvation** are one-click anomalies that trip the Pc and O/F redlines on the next firing (the spec's `presets`). **Random fault** picks one with random settings and a 2–10 s delay. HotFire shows only that its data comes from the Game Master, never which faults are active, so it works as an operator training drill. Each fault card lists the clues the operator should find.

![The Game Master on its Failure injection tab, holding the pulse train and streaming to one HotFire viewer](docs/gamemaster.png)

On the solid motor ([**try it**](https://chriskm235.github.io/HotFire/gamemaster.html?engine=solid-98mm)), the failure cards, their knobs and clues, and the test modes all come from the spec. Holding is offered for the pad and the cool-down, not for the burn of a solid motor, and the solid motor has no operator console:

![The Game Master simulating the 98 mm solid motor from its engine spec: nine failure cards from the spec's failure modes, nozzle throat erosion injected and active, and a recording panel at the motor's 5 kHz](docs/gm-solid.png)

| Category | Failures |
|---|---|
| Sensors & DAQ | open circuit, frozen sensor, drift, calibration error, ground loop / EMI, intermittent connector (any of 15 channels) |
| Feed system | propellant leak (feed line or injector manifold), clog (filter or injector orifices), cavitation, helium ingestion (bubbly or gas slugs), pressurant regulator failure, main valve stuck / slow / fails to close |
| Combustion | hard start, chugging, acoustic instability, ignition failure (no light) |
| Engine & stand hardware | throat erosion, loss of film cooling, loose thrust-stand mount, mysterious vibration |
| Facility | vacuum pump trip |

The faults change the model's physics or what one sensor reports: each is a failure mode's Lua symptoms in [the biprop's spec](https://github.com/Chriskm235/HotFire-Examples/tree/main/biprop-100lbf). HotFire does not know they exist: it sees only the sensor readings, as it would on a real stand.

**Download a recording** simulates a fresh run in the current test mode, with the faults that are live, and saves it as CSV, TSV, NDJSON, JSON or WAV, in engineering units or ADC counts (through each sensor's calibration), at the full rate or a whole fraction of it. Load it in HotFire with **Data source → Recording** to try the file formats.

### Starting a test: the compact console

HotFire's **Start a test** (on its empty screen, and in **Data source**) and **Operator console ↗** open the Game Master's compact view in a small popup window ([`gamemaster.html#mini`](https://chriskm235.github.io/HotFire/gamemaster.html#mini), [`mini-console.ts`](src/gamemaster/mini-console.ts)) with the engine off. It has only what starting a test needs:

- the stand's state and clock;
- **Manual** (you fire it) or **Auto** (the full sequence on a loop);
- **START** / **STOP**;
- in Manual, the burn length, **ARM** (it turns the arm key and confirms the test cell clear for you), **FIRE** and **ABORT** (or Esc).

Below the buttons, one line names what ARM is waiting for, such as a tank still pressurising, or why the stand aborted. **Game Master ↗** expands it into the full Game Master in an ordinary tab, and the popup closes. The test keeps running through the handover: every Game Master page of the same spec drives one simulation in a `SharedWorker`, so the tab takes over the stream, armed or mid-burn, and HotFire sees no break. The stream ends when the last Game Master page closes. (In a browser without SharedWorkers the tab starts a fresh simulation.) If a full Game Master is already open, **Operator console ↗** switches it to its console tab instead. A spec the console cannot drive (the solid motor) gets only START / STOP.

![The compact operator console 1.1 s into a manual 3 s burn](docs/mini-console.png)

### Operator console

The **Operator console** tab is the screen a test-stand operator fires the engine from. Everything on it comes from the spec ([`simulation/console.json`](docs/SIMULATION.md#the-operator-console)): the valves and their words, the setpoints, the permissives (formulas over the channels, the valves and the setpoints), the redlines, the readings and the sequence limits. What follows describes the biprop's. It has everything the compact console leaves out: plumbing, setpoints, pulse trains, permissives, redlines and the event log. No one opens the main valve by hand. The operator sets the stand up while it is SAFE, turns the arm key, and arms once every permissive is met. Then they press FIRE, and the controller ([`sim/console.ts`](src/gamemaster/sim/console.ts)) runs the countdown and the loaded sequence. It shuts the engine down on its own if a redline is exceeded.

![The operator console 2 s into a 3 s burn: every redline watched, the main valve open, HotFire recording](docs/console.png)

```
SAFE ─ARM→ ARMED ─FIRE→ COUNTDOWN ─T−0→ FIRING ─end→ POST-FIRE PURGE (3 s) → SAFE
              │  DISARM      │ HOLD / RESUME   │ redline, ABORT (Esc) or key off
              └→ SAFE        └→ SAFE if a        └→ ABORT: valve shut, purge 3 s, stays until RESET
                                permissive is lost
```

- **Permissives** to arm: arm key ON, test cell confirmed clear, DAQ recording (a HotFire viewer is showing the stream), cell vacuum below 1 torr, helium isolation open, each run tank within ±10 psi of its regulator setpoint, vents closed, purge closed. They are checked until T−0. If one is lost during a countdown, the stand is safed and the countdown recycled.
- **Stand plumbing**, locked unless SAFE or ABORT: helium isolation HV-101; tank pressurisation PV-201/301 and vents VV-202/302; GN₂ injector purge PG-401; vacuum pumps VP-501; and the ox and fuel regulator setpoints (150–290 psia). These change the simulator's physics. A vented tank blows down to 14.7 psia. A pressurised one refills through a self-relieving regulator at up to 60 psi/s. A tank with no helium is locked up and blows down as it feeds the engine. The purge holds the injector manifolds at 35 psia. With the pumps off, the cell pressure climbs.
- **Fire sequence**: one steady burn (0.1–30 s) or a pulse train (on/off times and count), with a 3–30 s countdown. The sequencer counts scans, one per model step, so a 2 s burn at 4 kHz is exactly 8,000 open scans (40,000 samples at 20 kHz).
- **Redlines**: the limits HotFire marks on its charts, plus low Pc once the valve has been open 0.3 s (no light or starvation). Each has a persistence: 0.5 ms for Pc high, 100 ms for temperatures. Any one can be inhibited, except during a firing. The controller acts on the DAQ readings, so a failed sensor trips a redline as it would on a real stand. A burnt-out throat thermocouple aborts a healthy burn.
- **Event log**: every command, refusal and abort, with its reason.

The console reports its state and every valve to HotFire as `state` messages, each placed on the exact sample it applies from, so the engine schematic shows the stand armed, firing, purging or aborted. In the automatic sequence it reports *AUTO SEQUENCE*.

The fault library works alongside the console. Inject a hard start from the other tab while an operator fires, and the controller aborts 6 ms after T−0. HotFire receives the console's state as stream status (`OPERATOR · FIRING`, `T+1.25 s`).

The expander engine's console ([**try it**](https://chriskm235.github.io/HotFire/gamemaster.html?engine=expander-25kn&mode=console&start)) adds a cryogenic stand's steps. ARM waits until both pumps are chilled (LOX inlet below 95 K, LH2 below 23 K) and the fuel pump has its suction margin, with the chill-down bleeds BV-210 and BV-310 open; at T−0 the sequencer closes them. Its redlines include each pump's suction margin and the mixture ratio, which are derived channels, and turbopump overspeed. A pump left unchilled warms in seconds, and ARM names it.

![The expander engine's operator console 4.9 s into an 8 s burn: the chill-down bleeds closed by the sequencer, every permissive met but the turbopump's (it is running), Pc 40 bar, 42,044 rpm, the bypass 29.7 % open, and 13 redlines watched, NPSP and mixture ratio among them](docs/console-cryo.png)

## Testing: built to be audited

The tests are written to be read by an engineer who does not write WebGPU. Each test has:

- a **title that states the claim** in engineering terms, for example *"Specific impulse: Isp = F / (ṁ·g0). 444.82 N at 94 + 57 = 151 g/s gives 300.4 s"*;
- a **"why it matters"** sentence;
- **checks recorded as rows**: what was checked, the expected value, the GPU's actual value, the tolerance, and PASS/FAIL.

Expected values are either worked out by hand in the test file or come from a deliberately simple **float64 CPU reference** ([`src/testing/reference.ts`](src/testing/reference.ts)). The tests call the **production shaders**, with no mocks, through a thin wrapper ([`src/testing/gpu-kit.ts`](src/testing/gpu-kit.ts)).

185 tests and 1385 checks in 23 suites ([`src/testing/specs/`](src/testing/specs)), plus the backend's 15 (8 for the relay, 7 for recording and replay). Highlights:

- **Numerical stability.** On a 10⁶ offset with σ = 1 noise, the naive float32 formula `E[x²] − E[x]²` returns a variance of 255,852,544. The shader's shifted Welford/Chan reduction matches float64 to 8 significant digits. The test shows both numbers.
- **Parallel edge cases.** Window lengths of 1, 255, 256, 257, 4095, 4096, 4097 and 8193 (the workgroup and chunk boundaries). Ring buffers that wrap. Empty windows. Each of 4 channels in one dispatch must see only its own data.
- **Redlines.** Values exactly on a limit are not exceedances. The *first* exceedance survives the merge across workgroups.
- **Plotting.** A one-sample spike in 500,000 samples stays visible in a 1,000-column chart; keeping every 500th sample would miss it.
- **FFT.** On-bin sine amplitudes in physical units (g). The Hann neighbouring-bin = ½ property. DC scaling. Every bin against a textbook O(N²) DFT.
- **End to end.** Simulator → GPU steady-state thrust, O/F, Isp and c\* are within 1 % of ground truth, and an injected hard start trips the Pc redline at the right time. Holding pulse mode gives a valve duty cycle of exactly 1/3. Fuel starvation injected during a held burn trips the O/F redline within 50 ms and clears after 3 s.
- **Game Master faults.** 19 of the 21 faults have a test (all but loose mount and lost film cooling). Each checks that the operator's clue really appears in the GPU's numbers, with the expected value worked out from the model's equations: e.g. a 781.25 Hz, 6 g tone gives an FFT peak of exactly 781.25 Hz at 6.00 g; a 30 % fuel clog at the filter lowers the injector pressure to Pc + 31·r², at the orifices it raises it to tank − 87·r²; throat erosion drops Pc by 1 / 1.10 while thrust stays put; 20 % helium in the ox line leaves the flowmeter reading about nominal (liquid ÷ 0.8) while Pc falls to 125 × liquid flow ÷ 151.
- **Engine schematic.** All 16 of the biprop's raw channels are drawn on a part whose inspector lists them; every connection and failure-mode link points at something real; every set point, pressure drop and redline quoted in the explanations matches the shared operating point; line speed is exactly measured flow ÷ nominal, 0 for noise on a closed line, capped for a failed sensor.
- **Relay server.** On real sockets, with the Game Master's link and HotFire's own client on either side ([`test/relay.test.ts`](test/relay.test.ts), 8 tests): the cryogenic engine arrives bit for bit with each stand change on its sample, and the viewer's heartbeat gets back; a viewer joining mid-run gets the stream, the merged stand state and the status; two sources share a viewer socket with each frame counted to its own stream; bad tokens, bad messages, partial samples and another source's stream id are refused with the reason; a source that disconnects ends its streams; a viewer that stops reading is cut off while another gets all 60 MB; and 30 s of the cryogenic engine reach 4 viewers more than 10 times faster than real time. HotFire takes a stream that arrives by two routes once, and hands it to the other route if its own goes quiet.
- **Recording and replay.** End to end, with the real pieces ([`test/runs.test.ts`](test/runs.test.ts), 7 tests): the Game Master's simulator through relay, recorder and API back into HotFire's hub, bit for bit on all 26 channels with every stand change on its sample, and from part way with the stand state at that moment; raw samples and min/max buckets against a float64 reference, spike included; a block with one bit flipped is refused by name and stops a replay; a late join, a dropped connection and a recorder restart give gaps with their exact ranges; a run that ends while no recorder is running is closed; paging, filters and every error; the OpenAPI document against the routes served. CI runs them on PGlite and a folder, and again on PostgreSQL and SeaweedFS.
- **Ingest API.** The same numbers sent as CSV, TSV, JSON columns, records, rows, NDJSON, interleaved float32, planar uint16 and hand-built WAV files give the same samples. Every Game Master recording format reads back as the data it was made from. Channel names match however they are written; gaps hold the last value; bad stream fields are refused with a message naming them; replays are paced at their sample rate and an over-full live queue drops the oldest samples and counts them. On the GPU, engineering units pass through unchanged and counts are calibrated. A last test reads every source file and fails if HotFire, the Game Master and the relay server import each other.
- **Operator console.** ARM is refused, naming what is missing, until every permissive is met, and the plumbing locks once armed. The valve opens exactly countdown × 20,000 samples after FIRE (plus any HOLD) and stays open exactly the loaded number of samples. HotFire's GPU sees Pc, thrust and O/F within 1–2 % of nominal. A 5-pulse train is 5 × 1,000 open samples, 3,000 apart. The post-fire purge reads 35 psia in both manifolds and the stand returns to SAFE after 3 s. A hard start aborts 0.5 ms after Pc first passes 160 psia, about 6 ms after T−0. No light aborts after exactly 0.35 s. A burnt-out thermocouple aborts after 100 ms, and with its redline inhibited the burn runs to the end. A vented tank falls to 14.7 + 235·e⁻⁴ psia in 6 s and refills at 60 psi/s. Losing the DAQ mid-countdown recycles it.
- **The cryogenic engine.** At its rated point the GPU's derived channels match the design numbers worked out from the spec's constants within 1 %: MR 5.476, Isp 374.9 s, c* 2,294 m/s, the jacket's 3.18 MW, and both pumps' NPSP to 0.03 bar. Chill-down takes both pump inlets below their permissive temperatures, and Pc is within 5 % of 40 bar 1.5 s after the valves open. Two healthy firings raise no anomaly. Under the console ARM is refused while the LH2 bleed is shut, the bleeds close at T−0, and the valves open exactly countdown × 10,000 samples after FIRE. A warm fuel-pump inlet aborts the burn on the NPSP-F redline. Each of 15 injected failures opens its rule with the true cause likely.
- **Stand discretes.** A state change pushed between two batches of samples comes out of HotFire's queue on exactly the sample it applies from, whether the frame loop drains it in chunks of 1, 7, 300 or 4,096 samples, and still lands right after an over-full live queue drops samples. Running the Game Master through HotFire's hub, ARMED starts on the sample after the command, FIRING on the first sample FV-CMD is open, and ABORT (with the purge) on the first sample it is shut after a hard start. Bad state fields are refused with a message naming them, partial valve updates keep the rest, and the console, the drawing and the shared valve list name the same seven valves.
- **Failure detection.** The 100 ms monitor window matches a float64 reference over its 2,000 samples, even while the view looks elsewhere. Fault-free runs raise no anomaly. Each of 27 Game Master fault cases, injected into a simulated run, opens the expected anomaly, and the biprop spec's Lua library decides that the true cause is likely, including helium slugs and a slow main valve. In a pulse train, a slow or stuck valve is told from a clog by the impulse and O/F of the pulses. Healthy runs, the slow and stuck valves and the slugs are checked again at the viewer's 16 ms update rate. A clog injected mid-run is raised within 0.5 s; later firings rule out the regulator and the main valve while the anomaly stays open. The log keeps entries in time order and names stand changes as an operator would.
- **Engine specs.** The biprop spec reproduces the old hard-coded table exactly (19 channels: calibrations, redlines, chart scales). The examples pass every check, and 13 kinds of broken spec are refused with a message naming the field. Formulas follow Lua precedence and semantics (`2 ^ 3 ^ 2` = 512, `-2 ^ 2` = −4, floored `%`). The shader generated from each spec, and from a test spec using every operator and function with a chain of derived channels, matches float64 on every sample (worst error about 10⁻⁷ relative). A bundle exported and imported again is identical, and so is a project of files: the shipped example folders are exactly what the writer gives, one changed sensor changes one file, and a broken project is refused naming the file. End to end, a solid motor CSV with its columns in another order, one named by its description, goes through the hub and the GPU engine sized from its spec, and the window means of every channel, Cf included, match a float64 reference.
- **Spec simulations.** Both examples' simulations and symptoms pass every check, and 16 kinds of broken simulation are refused with a message naming the phase, failure or knob. A Lua syntax error in the model or a symptom names its place and line; an error at run time is reported once and the data keeps coming. The firing command changes on the exact sample its phase starts, no sample leaves its sensor's range, a 180 Hz tone comes out at 180 Hz and 4 g, and the same seed gives the same run. Each failure starts, ramps and ends on the model step its timing says. Through the GPU into the detector, two healthy firings raise nothing, and each of 11 injected failures (open circuits to either rail, a frozen PC, a DAQ that stalls or drops out, a dud igniter, an open firing circuit, a Pc transducer reading low, a load cell reading high, throat erosion and an insulation breach) opens the rule that looks for it with its true cause likely, the open firing circuit apart: it stays possible.
- **Failure libraries.** Both examples' libraries pass every check, and 16 kinds of broken library are refused with a message naming the rule or part. A Lua syntax error in a check, a test or the shared library names the rule and line and gives no detector; an error at run time is logged once and the other rules keep running. On synthetic GPU window statistics, a healthy firing and a burnout with the fire command still on raise nothing, and the milestones come from the firing command. A pinned Pc opens after its 0.2 s persist, the DAQ is ruled out after the 0.5 s hold, the sensor is left as the cause, and the anomaly clears after 1 s. No ignition with no thrust rules out a Pc transducer fault; with full thrust it makes it likely. A high Cf points at the load cell when thrust is high with Pc in its band, and at throat erosion when Pc has sagged. Rules on a channel the source does not send are skipped. The biprop's library quotes the stand's operating point exactly (nominal Pc and flows, thrust per psia, tank pressures), and its 83 rules run in about a third of a millisecond per window.
- **Library and simulation editor.** Every Lua script of the two example specs is listed and compiles, and broken scripts are reported on the line Lua 5.4 names; for a broken check, test or symptom, the live note and the spec checks give the same line and message. The editor marks a syntax error on the token Lua names only where its line has it once; luacheck finds a typo'd API name, a stray global, an unused local and a channel the spec lacks, and every script of both examples gives no warning. Completions offer each script its own arguments and its side's API, channel ids inside quotes (sensors only for `out()`), and a failure's knobs after `p.`. Going to a definition and renaming follow Lua's scopes: a loop's own `r`, a function's argument and a `repeat` local are each kept apart. The shared library's `pcRatio` renamed from the menu changes 21 places in 17 scripts and leaves a spec that passes its checks with no warning. Find all references lists those same 21 places, a channel id on both sides, a knob in its own failure's scripts only, and names any script it could not read. The outline lists each function, table, field and variable at its own line, nested where it belongs, also after non-ASCII text, and the picker ranks a name starting with the typed letters first. Renaming a failure mode on the page renames it in every rule, quick anomaly and part, and deleting one removes every mention, with the spec still valid; new, duplicated, moved and deleted rules and modes leave a valid spec or exactly the one problem a person must fix. Phases and quick anomalies added, moved and deleted leave a spec the Game Master runs; a quick anomaly pointed at another mode keeps only the knobs that mode has; a phase id quoted in Lua is found by its whole id only; and the firing-log wording falls back field by field to the defaults the form shows.
- **Lua modules, project files and GitHub.** A module required at the top of the shared library and of the model loads on both sides; loaded for one side only, the other's `require` fails with Lua's own message, and a module that does not compile is named by its place. Bad, duplicate and reserved module names are refused. The editor marks a `require` of a module the spec lacks or the other side owns, completes module names, and a rename rewrites every `require` and nothing in a comment. Imported files are named as `require` finds them, a library's tests are left out, and a licence in a header is kept. A GitHub file and folder are read (from a stand-in for api.github.com) at the commit their tag or branch is at, with every request to api.github.com. The biprop's scripts export as 157 files, the same each time; the generated `types/hotfire.lua` and `.luacheckrc` compile; imported back they change nothing; and a zipped folder with one check changed, one test emptied, Windows line endings and a new module changes exactly those. A zip made in the page reads back byte for byte, UTF-8 names included, and a damaged one is refused by its CRC-32. Blob SHAs match `git hash-object`; the three-way comparison tells a change here, on GitHub and on both apart, keeps an open conflict open across a pull, and leaves a LICENSE alone; the line diff gives the expected hunks and line numbers. A push is one tree on the branch's tree, one commit on the head as read and a ref update without force, the token goes as a bearer token to api.github.com only, and a branch that moved on is refused with a message saying to refresh.
- **Per-sample triggers.** Five triggers (one on a derived channel, an `each` rule's two copies, one that never holds) over 5,000 samples sent in chunks of 1,234 into a ring of 4,096 give the same first sample, last sample and count on the GPU as a float64 evaluation: across a workgroup boundary, on the last sample, across the ring's wrap, and with a hot thermocouple at rest correctly not counted. A readout empties the tally, and after a reset sample numbers start again. A check that holds while its trigger does opens at the trigger's first sample (1,037) with no persist time and runs its test; one that needs a second window still starts at 1,037; one that returns 0 opens nothing; without a trigger the same check opens at its window after its persist time. In the Game Master's fault cases the triggered rules start at the sample (a thermocouple open at T+ 0.5002 s, a glitch at 1.0984 s, a hard start at 1.5062 s) and every verdict is as before. Triggers that are not true-or-false, name an unknown channel or use `{ch}` without `each` are refused.
- **Schematics and draw.io.** Both example specs' drawings pass every check and draw a live-value bubble for every sensor; 13 kinds of broken drawing are refused with a message naming the item. The spec formulas reproduce the old hard-coded animation: nominal ox and fuel flow move their lines at exactly pipe speed, half flow at half speed, the purge line only while PG-401 is reported open, the main valve open while FV-CMD is high, the plume at Pc ÷ nominal. Both drawings go to draw.io and come back identical, plain or compressed as draw.io saves them, and the shipped `.drawio` example is the solid spec's drawing. A diagram drawn in draw.io with no HotFire properties imports by its looks, each guess checked: symbols, media by colour, an orthogonal elbow, a sensor circle and its tap, text, a grouped shape's position.
- **Timeline.** Each 256-sample block summary matches a float64 reference over its samples; scrubbing back within the ring gives exactly the numbers shown live; a window rebuilt from blocks after its samples have left the ring matches the full-rate result on all 19 channels through a hard start (worst mean difference about 10⁻⁷); after the store fills and merges twice, every 1,024-sample block still matches the reference; a single 50 µs spike that left the ring long ago still shows in the chart column it belongs to, and counts as one redline exceedance, when the playhead goes back to it.

The same spec files run in three places:

| Where | How | Output |
|---|---|---|
| Your machine | `npm test` (Vitest + [Dawn](https://dawn.googlesource.com/dawn), Chrome's WebGPU engine, via the `webgpu` npm package) | Console, plus `TEST_REPORT.md` |
| GitHub Actions | [`test.yml`](.github/workflows/test.yml), Dawn on Mesa lavapipe (software Vulkan) | `TEST_REPORT.md` artifact |
| Any visitor's browser | [`tests.html`](tests.html) | Interactive report on *their* GPU, downloadable as Markdown |

A sample report from an NVIDIA GPU is in [`docs/TEST_REPORT.md`](docs/TEST_REPORT.md).

**Soak test.** [`test/soak.ts`](test/soak.ts) runs the simulator through HotFire's source hub and the full GPU pipeline frame after frame, with Game Master faults starting and ending at random, and fails if memory grows or frames get slower over time. In a 60-minute run on an RTX 5070 Ti, memory stayed flat: JavaScript heap 9.9 → 10.2 MB, with the fault history held at its 40-entry cap. Frame time rose once, from about 1.3 ms to 4.3 ms, when other programs started using the GPU (a fresh run started at the higher figure), then held steady, still far under the 16.7 ms a frame gets at 60 frames/s. The soak also drives the timeline as an operator would: every third 30 s it looks 60 s back, rebuilt from history blocks. A 40-minute run with the viewer's full history store (so it passes the first block merge at 28 minutes) held at about 1.1–1.3 ms per frame with a flat 10.8 MB heap.

## Numerical design notes

- **Variance in float32.** Each thread uses Welford updates; partials are combined with Chan's parallel merge in a workgroup tree reduction, then across workgroups. Samples are accumulated as `x − K`, where K is the window's first sample, so the accumulators stay small on large offsets. `finalize.wgsl` adds K back; that one float32 rounding (relative error ≤ 6·10⁻⁸) is far below sensor resolution.
- **FFT twiddles and window** are computed on the CPU in float64 and uploaded as tables. WGSL only guarantees ~2⁻¹¹ absolute accuracy for `sin`/`cos`, so this keeps the spectrum independent of the GPU vendor.
- **Integer limits are explicit.** Bucket maths `(b+1)·count` must fit in u32, so `buckets ≤ 4096` and `count ≤ 2¹⁹`; the host checks this before dispatching.
- **Derived quantities are gated.** A derived channel's "only where" condition writes 0 where it is false (for the biprop, below 10 g/s per propellant), and the generated shader writes 0 for any ±∞ or NaN result. A NaN would poison every downstream statistic.
- **One input path for both units.** Raw values reach the GPU as float32, which holds any 16-bit count exactly. The calibrate shader applies the stand's polynomials to counts and identity coefficients to engineering units, so both take the same path.
- **History blocks keep their own shift.** Each block stores its mean relative to its own first sample K_b. Blocks are combined in a frame with shift K by rebasing (mean + K_b − K) before Chan's merge, and first-exceedance indices are moved by the samples before each block, so a window built from blocks has the same meaning as one built from samples.
- **Uniforms and uploads.** One 256-byte-aligned arena per submit, so dispatches can never see each other's parameters; raw uploads in one submit go to separate aligned offsets for the same reason.

## What runs on the CPU

All calculation on the data happens on the GPU, from raw values to the exact numbers on screen. HotFire's JavaScript does only these things:

- **Decoding**: parsing CSV, JSON, NDJSON and WAV text or bytes into numbers, matching column names to channels, holding the last value over gaps, and working out a sample rate from a time column (one subtraction and division per file or batch, before any data is processed).
- **One-time setup tables**: calibration coefficients, and the FFT twiddle and window tables. The FFT tables are computed in float64 on purpose, because WGSL `sin`/`cos` only guarantee ~2⁻¹¹ accuracy.
- **Scheduling**: how many samples to pull each frame, pacing replays, where the ring-buffer write head is, and which blocks to summarise or merge next.
- **The playhead**: which sample index to look at, and the time labels that go with it (T+ seconds, the axis under the timeline).
- **The failure detector**: the spec's failure library, in Lua, comparing the GPU's finished statistics with what the stand should read. The biprop's forms ratios such as Pc against the Pc expected for the metered flow, or thrust against Pc, checks them against margins, and judges each candidate cause, all its rules in one call per window. It never reads samples: everything it uses was reduced on the GPU in the 100 ms monitor window. The log is the list of what it found.
- **Presentation**: formatting numbers as text, choosing which labels to show, the frame-rate and samples-per-second counters, and the schematic's display formulas from the spec (line speed = measured flow ÷ nominal, valve and plume state), evaluated on GPU readouts and tested.

The Game Master is a data source, not part of HotFire: the spec's Lua model and symptoms, and the recording writer (which converts engineering units to counts for counts recordings), run on the CPU in its own worker, as a DAQ would. One call into Lua makes a chunk of model steps; with the operator console in control, one call per step, so the controller reads every scan.

## Run it

```bash
git clone --recurse-submodules https://github.com/Chriskm235/HotFire.git   # the examples are a submodule
npm install
npm run dev        # http://localhost:5173 (HotFire); /gamemaster.html (Game Master)
npm test           # GPU unit tests in Node, writes TEST_REPORT.md
npm run build      # static site in dist/
npm run soak       # long-run memory and frame-time check (20 min; SOAK_MINUTES=60 for longer)
npm run server     # backend: relay ws://localhost:8090, API http://localhost:8091 (docs/SERVER.md)
npm run relay      # the relay alone; or the whole backend in containers: docker compose up
node examples/websocket-source.mjs   # example WebSocket source on ws://localhost:8080 (--csv, --rate, --port)
```

Then open `http://localhost:5173/?source=ws://localhost:8080` to watch the WebSocket example.

### Browser notes

- **WebGPU is required** for HotFire. Current Chrome or Edge on desktop is the safest choice. Safari 26+ and Firefox 141+ (on Windows) also have WebGPU. Without it the page says so instead of drawing. The Game Master does not need WebGPU.
- **The Game Master and HotFire must be in the same browser**, because they talk over a `BroadcastChannel`, unless the Game Master publishes to the [relay server](#telemetry-backend-relay-recording-and-replay). HotFire and the full Game Master open as ordinary tabs, so they can share a window or be dragged apart to sit side by side; the compact console is a popup that expands into a tab. HotFire keeps taking data and detecting while its tab is hidden: a worker's timer, which browsers do not throttle, runs its GPU work 20 times a second until the tab is shown again.
- **One viewer at a time** is best. Several viewers all run the full pipeline on the same GPU, which lowers the frame rate of each.
- **WebSockets from the live site** must be `wss://`, except to `localhost`, because the site is served over `https`.

### Deploy your own copy

1. Fork the repository (or push this project to a new one on `main`).
2. Go to **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The [`deploy.yml`](.github/workflows/deploy.yml) workflow builds and publishes on every push. The site is served from a relative base, so any repo name works.

## Data

There is no public real-time hot-fire feed. [`DATA_SOURCES.md`](DATA_SOURCES.md) lists what is public (a synthetic thruster-firing dataset on Zenodo, NASA anomaly-detection work, ThrustCurve.org, and university reports) and how to feed it to HotFire through the [ingest API](docs/API.md).

## Project layout

```
index.html                   HotFire
gamemaster.html              Game Master
tests.html                   GPU unit tests in the browser

src/shared/                  the contract: the only code both tools import
  spec/                      engine specs: types, validate (checks and bundle files), expr (the Lua formula
                             language: parser, float64 evaluator, WGSL compiler), channel-set (the runtime
                             channel table and the generated derived shader), schematic (drawing checks,
                             connections, display formulas), triggers (rule triggers compiled to one
                             WGSL shader, and their float64 reference), lua-modules (the spec's Lua modules in
                             package.preload, by side), failures (failure-library checks, each-rule
                             expansion), simulation (simulation and symptom checks), active-spec (which
                             spec runs: ?engine=, the one saved in this browser, or the example),
                             project (the spec as a folder of files and back), examples (the
                             built-in examples, read from examples/<id>/: the
                             HotFire-Examples repository, a git submodule)
  channels.ts                the example biprop's channel set and its fixed channel indices
  operating-point.ts         the stand's nominal operating point and feed-system model
  stand.ts                   the stand's discretes: firing-control states, and a spec's stand valves by tag
  lua-engine.ts              real Lua 5.4 (wasmoon) for the detector and the simulator
  ingest-protocol.ts         ingest protocol v1: stream / samples / status / state / end, heartbeat; the relay's paths
  theme.css                  shared look
  help.ts                    the "?" explainer buttons and their popups, on both pages
  windows.ts                 the names of the windows the two tools open for each other, and the console popup's size

src/vendor/luacheck/         luacheck 1.2.0's checker, unchanged (MIT, its LICENSE beside it)

src/hotfire/                 the viewer: reads data, never makes it
  main.ts                    page, frame loop, data-source panel, health and "no data" display
  spec-view.ts               Edit tab: header, sub-tabs, channel tables, live checks
  past-runs.ts               Data source → Past runs: the backend's recorded runs, replayed over its WebSocket
  ingest/                    transports (WebSocket, postMessage, BroadcastChannel, files),
                             adapter, decoders (CSV/TSV, JSON, NDJSON, binary, WAV),
                             channel-name matching, source hub, sample queue, window.HotFire API
  gpu/shaders/*.wgsl         compute + render shaders (each with a header comment stating the math)
  gpu/kernels/*.ts           thin TypeScript wrappers that encode each kernel
  gpu/engine.ts              per-frame orchestration and readback
  gpu/kernels/trigger.ts     the rule triggers on every new sample: first, last and count, read back and emptied each frame
  gpu/charts.ts              WebGPU strip charts and spectrum
  schematic.ts               schematic tab and inspector (places GPU readouts on the spec's drawing)
  schematic/draw.ts          the spec's schematic as SVG: symbol library, lines, sensor bubbles
  schematic/editor.ts        schematic editor on the Edit tab
  schematic/drawio.ts        draw.io import and export (its own small XML reader)
  library/scripts-panel.ts   the Edit tab's failure library and simulation panel: modes, rules, phases and quick anomalies as forms, scripts in the Lua editor, checked as you type
  library/lua-editor.ts      the Lua editor (CodeMirror 6), loaded when a script is first opened: completions, notes on hover, marks
  library/lua-api.ts         what the editor knows: each side's API with its documentation, a script's arguments, completions, marks
  library/luacheck.ts        luacheck in its own Lua state, for the editor's warnings and the names in a script
  library/lua-symbols.lua    every name in a script and what it is bound to, from luacheck's parser
  library/lua-outline.lua    a script's outline: functions, tables, fields and variables, nested, from luacheck's parser
  library/lua-refs.ts        go to definition, find all references, rename and the symbol picker's matching: the name at the cursor, its occurrences and declaration, safe new names
  library/spec-project-panel.ts  the Engine pane's Project section: export, import and GitHub sync of the whole spec; the token kept in this browser only
  library/project-panel.ts   the Lua modules' forms: add from files or the web, update
  library/lua-import.ts      Lua modules from files, a URL or GitHub at a pinned commit: names from paths, licences, update, rename
  library/script-project.ts  the project's files with the lua/ editor files: .luarc.json, .luacheckrc and LuaLS type stubs
  library/github.ts          the GitHub REST calls the page makes: a branch's files, blobs, one commit on its head; git blob SHA-1
  library/git-sync.ts        the three-way comparison (here, GitHub, last agreed), the base after a pull or push, line diffs
  library/zip.ts             zip files written and read in the page (deflate via CompressionStream, CRC-32 checked)
  library/library-edit.ts     adding, duplicating, moving and deleting rules, candidates, modes, knobs, phases and quick anomalies; renaming a mode everywhere
  stand-log.ts               the stand's discretes over the run, by sample, for the schematic's timeline
  detect/detector.ts         what a detector reports: anomalies, candidate causes and their verdicts, log events
  detect/spec-detector.ts    failure detector for any spec's failure library: persist, clear, verdict hold, triggers, firing-command state
  detect/lua-host.ts         the detector's Lua 5.4 (wasmoon): loads the library, compiles every rule, one call per window
  detect/prelude.lua         the Lua API checks and tests call (docs/FAILURES.md)
  run-log.ts                 the run log: state changes, milestones, anomalies and diagnoses
  log-view.ts                Log tab
  anomaly-view.ts            anomaly inspector and severity symbols

src/gamemaster/              the simulator: makes data, never displays it
  main.ts                    Game Master page: tabs, fault console, test mode, recordings
  console-ui.ts              Operator console tab: firing control, plumbing, sequence, readings, redlines, log
  mini-console.ts            Compact operator console (#mini), in a popup: START / STOP, ARM, FIRE, ABORT
  worker.ts                  SharedWorker (or Web Worker): runs the spec's simulation for every Game Master page and streams it over the ingest protocol
  worker-link.ts             messages between the page and its worker
  server-link.ts             publishing to the relay server: protocol messages as WebSocket frames, viewers' heartbeats back, reconnects
  stream-chunks.ts           splits each block of samples at the stand's state changes
  recording.ts               recording writer (CSV, TSV, NDJSON, JSON, WAV)
  sim/console.ts             stand controller: state machine, permissives, sequencer, redline aborts, one scan per model step
  sim/spec-sim.ts            simulator for any spec: its Lua model per step, samples filled in at the full rate
  sim/sim-prelude.lua        the Lua API models and symptom scripts call, the sequence, each failure's lifecycle
  sim/band-pass.ts           resonator for coloured noise

server/                      the backend (docs/SERVER.md): its own npm workspace, run by Node as TypeScript
  src/relay.ts               WebSocket relay: checks, passes on, late joins, slow viewers, /healthz, /metrics, /v1/streams
  src/recorder.ts            records every stream the relay carries: blocks, events, firings, gaps, resuming after a restart
  src/api.ts                 REST API for past runs and their samples, and replays over the ingest protocol
  src/openapi.ts             the API's OpenAPI 3.1 document
  src/store/                 the database (PGlite or PostgreSQL), the block store (a folder or S3), sample decoding
  src/metrics.ts             a small Prometheus registry
  src/main.ts                roles (relay, recorder, api, all), configuration from the environment, JSON logs, clean shutdown
  Dockerfile                 the backend image (docker-compose.yml at the root runs it with PostgreSQL and SeaweedFS)

examples/                    a WebSocket source (Node) and a postMessage source (page)
public/icon-*.svg            the tab icons: the Schematic tab's drawing on flame orange (HotFire) and console blue (Game Master)
public/examples/             the solid motor's example recordings (healthy, and with the Pc line broken) and
                             its drawing as a draw.io file
scripts/solid-recording.mjs  writes those recordings
docs/API.md                  ingest API reference
docs/SERVER.md               the backend: relay, recorder, API, storage, configuration, metrics
docs/FAILURES.md             failure-library format and the Lua API its checks and tests call
docs/SIMULATION.md           simulation format and the Lua API of models and symptom scripts
src/testing/                 harness, CPU reference, GPU test kit, specs
test/gpu.test.ts             Vitest entry point (Node + Dawn)
test/relay.test.ts           the relay server's tests, on real sockets
test/runs.test.ts            recording and replay, end to end (PGlite and a folder; PostgreSQL and SeaweedFS in CI)
test/soak.ts                 long-run soak test (npm run soak)
```

## Possible next steps

- Mixed-rate channels (e.g. 100 kHz accelerometers, 10 Hz thermocouples) with per-channel rings and time alignment.
- A source that sends its engine spec in the `stream` message.
- TDMS and HDF5 readers, and WebTransport for lossy-link DAQ gateways.
- GPU timestamp queries to report per-kernel cost.
- Server-side reuse: the same WGSL kernels run headless under Dawn in Node, the same way the tests run.


## License

[MIT](LICENSE). The page also uses [CodeMirror 6](https://codemirror.net/) (MIT), [wasmoon](https://github.com/ceifa/wasmoon) (MIT) and, vendored in [src/vendor/luacheck](src/vendor/luacheck), [luacheck](https://github.com/lunarmodules/luacheck) 1.2.0 (MIT).
