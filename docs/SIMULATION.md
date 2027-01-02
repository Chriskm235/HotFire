# Simulating an engine from its spec

An engine spec's `simulation` section lets the Game Master simulate that engine: its test sequence, and a Lua **model** of the engine and stand that says what each sensor reads. Each failure mode in the spec's [failure library](FAILURES.md) can carry **symptoms**: Lua that changes what the engine does or what a sensor reports while the Game Master has that failure injected. HotFire's detector runs the same spec's rules, which never see any of this. They see only the data, so the two halves of the spec test each other.

The 98 mm solid motor example ([`examples/solid-motor/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/solid-motor)) is simulated this way, with symptoms for all nine of its failure modes. To run it, open the Game Master with `?engine=solid-98mm` (or make the solid motor the running spec in HotFire's Edit tab): [Game Master](https://chriskm235.github.io/HotFire/gamemaster.html?engine=solid-98mm). The 100 lbf biprop example ([`examples/biprop-100lbf/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/biprop-100lbf)) is the larger example: a 4 kHz model of the thruster, its feed system and the vacuum stand, symptoms for all 21 failure modes, two presets and the operator console. The 25 kN LOX/LH2 expander-cycle engine ([`examples/expander-25kn/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/expander-25kn)) is the most involved: a 2 kHz model of a turbopump driven by the heat its cooling jacket picks up, with a turbine bypass valve under closed-loop control, pump chill-down, cavitation from each pump's suction margin, and 14 failure modes. It has its own console, with chill-down permissives: [Game Master](https://chriskm235.github.io/HotFire/gamemaster.html?engine=expander-25kn). A spec with no `simulation` section gets the biprop's.

The whole section can be edited on HotFire's Edit tab: the test sequence's rates and phases, and the quick anomalies, as forms, and the model and the symptom scripts in a Lua editor that compiles them as they are typed, warns of names nothing defines, and completes this API, the sensors and the knobs.

## How the samples are made

The model runs in real Lua 5.4 ([wasmoon](https://github.com/ceifa/wasmoon)) in the Game Master's worker, at the **model rate** (1,000 steps a second by default). Each step it sets every sensor's true value, the noise on it, and any tones and resonances. The Game Master then makes the samples between steps at the **sample rate**:

- the value is interpolated across the step (a held or pinned reading stays exactly flat);
- Gaussian noise with the σ the model set is added to each sample;
- each tone is a sine whose phase carries on from step to step, so a 180 Hz tone comes out at 180 Hz in HotFire's FFT, well above the model rate;
- each resonance is noise through a band-pass filter at its frequency, run at the full rate, with the RMS the model set;
- the reading is clamped to the sensor's range, as an ADC would clamp it;
- the firing command (`roles.firingCommand`) is written exactly from the sequence.

The Game Master streams the result to HotFire in engineering units, one column per sensor id. The model and every active symptom run in one call into Lua per chunk of steps, which returns every sensor's state for every step as one string. Each step's string carries every sensor's value, and its noise, tones and resonances only when they have changed. The solid motor (9 channels at 5 kHz) takes about 12 ms of work per simulated second, the biprop (16 channels at 20 kHz, 4,000 steps) about 100 ms.

## Format

In a [spec project](../README.md#the-spec-as-a-project) this is `simulation/simulation.json`, with the model in `lua/simulation/model.lua` instead of the `model` string shown here.

```json
"simulation": {
  "sampleRate": 5000,
  "modelRate": 1000,
  "phases": [
    { "id": "pad", "name": "ON THE PAD · armed", "seconds": 1.5, "command": 0 },
    { "id": "fire", "name": "FIRE · igniter command on", "seconds": 3.7, "command": 1, "hold": false },
    { "id": "cool", "name": "COOL-DOWN · next motor loads", "seconds": 4.8, "command": 0 }
  ],
  "model": "function init() ... end\nfunction step() ... end"
}
```

| Field | Meaning |
|---|---|
| `sampleRate` | Samples per second per channel. A whole multiple of `modelRate`, at most 100,000. |
| `modelRate` | Model steps per second, 10 to 10,000 (default 1,000). |
| `phases[]` | The test sequence, in order: `id`, `name` (the status text), `seconds`, and `command`, the firing command's value through the phase. `pulse: { "on": 0.05, "off": 0.1 }` pulses the command. `hold: false` keeps the phase out of the Game Master's **Hold** list (a solid motor's burn cannot be held). `label`: a short name for the Hold list. |
| `presets[]` | One-click anomalies on the failure tab: `{ "id", "label", "title"?, "mode", "params"?, "timing"? }`. `mode` is a failure mode with symptoms; `params` and `timing` override its defaults. |
| `console` | The Game Master's operator console for this engine: its plumbing, setpoints, permissives and redlines (see [the operator console](#the-operator-console)). A spec without one gets only START / STOP. In a project it is `simulation/console.json`. |
| `model` | Lua that defines `step()`, and optionally `init()` (called once, at the start) and `restart()` (called each time the sequence starts again: a fresh solid motor, say). |

A failure mode's `symptoms`:

```json
{ "id": "igniter", "name": "Igniter failure", "summary": "...",
  "symptoms": {
    "clues": "The fire command comes on and PC gives a small pop from the igniter, but the grain never lights.",
    "timing": { "endAtShutdown": true },
    "physics": "fx.dud = true"
  } }
```

| Field | Meaning |
|---|---|
| `clues` | What an operator watching HotFire should be able to spot. The Game Master shows it on the failure's card. |
| `params[]` | The knobs the Game Master offers. In the scripts, `p.<key>` is the value. `{ "type": "number", "key", "label", "min", "max", "step", "unit", "default" }`, `{ "type": "choice", "key", "label", "options": [{ "value", "label" }], "default" }`, or `{ "type": "channel", "key", "label", "default", "options"? }`: a sensor id, from the listed ones or every sensor but the firing command. |
| `timing` | Default timing, which the Game Master's card can change. `start`: `now`, `firing` (whenever the firing command is on) or `next-ignition` (when it next turns on); `delayS` before the start is checked; `rampS` to reach full strength; `durationS` (0: until cleared); `endAtShutdown`. |
| `physics` | Lua run every step while the failure is active, **before** the model's step: it changes the engine through the `fx` table, which the model reads. |
| `sensors` | Lua run every step while it is active, **after** the model's step: it changes what sensors report. |

A failure needs a `physics` or a `sensors` script, or both. Failure modes without symptoms are detected but cannot be injected.

## The model's Lua

Each step, before the model runs, these globals are set:

| Name | Value |
|---|---|
| `t`, `dt` | Simulated time and the step, seconds |
| `command` | The firing command's value this step |
| `phase`, `tPhase` | The phase id, and seconds into it |
| `onFor`, `offFor` | Seconds the command has been on (0 on the step it turns on), or off |
| `fx` | A fresh table each step, filled by active failures' physics scripts |
| constants | Every spec constant: `throatArea`, `psiToPa`, … |
| `SENSORS` | Every sensor id, in the spec's order |
| `firingCommand` | The firing command's sensor id |
| `sampleRate` | Samples per second the Game Master makes from each step |
| `stand` | With the operator console in control, the stand's plumbing by valve tag: `stand['HV-101']`, `stand['PG-401']`, … (1 open, 0 shut; a purge valve counts as open while the controller purges), and each console setpoint by its id: `stand.setOx`, `stand.setLh2`. `nil` otherwise. |

The model, and the symptom scripts, call:

| Function | What it does |
|---|---|
| `out(id, value, noise)` | Set the sensor's true reading this step, and optionally its noise (σ, in its unit). A value carries over to the next step until set again. |
| `noise(id, σ)` | Set only the noise. |
| `tone(id, hz, amplitude)` | Add a sine tone this step. |
| `band(id, hz, q, rms)` | Add a resonance this step: noise through a band-pass filter at the sample rate, with that RMS. |
| `bandnoise(hz, q)` | Returns a function giving band-pass noise with unit σ, one value per call, for slow random wander at the model rate (the biprop's cavitation flicker and helium bubbles). Call `bandnoise` once, at the top level or in `init()`, and the function once per step. |
| `scale(id, k)` | Multiply everything the sensor reports this step (value, noise, tones and resonances) by `k`: a gain error. |
| `get(id)` | The value and noise set this step. |
| `quiet(id)` | No noise, tones or resonances this step: the sensor reads exactly its value. |
| `pin(id, 'high' or 'low')` | The sensor reads the top or bottom of its range, with no noise. |
| `range(id)` | The sensor's range, `lo, hi`. |
| `lag(x, target, tau)` | `x` moved one step toward `target` with time constant `tau` seconds. |
| `rand()`, `uniform(a, b)`, `gauss()` | Seeded random numbers: the same seed gives the same run. |
| `clamp(x, a, b)` | |

The model chooses its `fx` knobs and documents them. The solid motor's are `fx.noFire` (the igniter never fires), `fx.dud` (it fires but does not light the grain), `fx.throat` (throat area ÷ design) and `fx.breach` (0–1: hot gas through failed insulation). Several failures can be active at once, so a script combines with what is there: `fx.throat = (fx.throat or 1) * (1 + mem.g)`.

## Symptom scripts

A symptom script is the body of `function(level, age, p, mem)`:

| Argument | Value |
|---|---|
| `level` | 0 → 1 while the failure ramps in, then 1 |
| `age` | Seconds since it became active |
| `p` | Its knob values: `p.channel`, `p.gain`, … |
| `mem` | A table of its own that persists while it is active: a held reading, erosion so far |

Some of the solid motor's:

```lua
-- Frozen sensor (sensors): hold the reading the sensor had when the fault started
if mem.v == nil then mem.v = get(p.channel) end
out(p.channel, mem.v)
quiet(p.channel)

-- Throat erosion (physics): the throat only wears while hot gas flows through it
if burning then mem.g = (mem.g or 0) + p.rate / 100 * level * dt end
fx.throat = (fx.throat or 1) * (1 + (mem.g or 0))

-- Load cell fault (sensors)
local v = get('LC_F')
out('LC_F', v * (1 + level * p.gain / 100))
```

`burning` in the erosion script is a global the solid's model sets each step. A physics script runs before the step, so it sees the last step's value.

## Lua modules

The model and the symptom scripts can `require` the spec's Lua modules whose `side` is `simulation` or `both` (the default). The Game Master puts them in `package.preload` before the model is loaded, so the model can require one at its top (`local stats = require 'util.stats'`). The format is in [FAILURES.md](FAILURES.md#lua-modules).

## Errors

The spec checks report structural mistakes by place, for example *failures.modes[6] (throat-erosion).symptoms.params[0] (rate): default must be between min and max*. The Game Master compiles the Lua when it starts. A syntax error names its place and line (*failures.modes[6] (throat-erosion).symptoms.physics:3: unexpected symbol near 'end'*), and the simulation does not start: the Game Master page says why. An error while it runs (*failures.modes[7] (loadcell).symptoms.sensors:1: no sensor "LC_X"*) is shown once, and that script is skipped for the step; the data keeps coming.

## Tests

## The operator console

The stand's valves are the spec's `stand` section (`stand/valves.json` in a project): each has a `tag`, a `name`, and optional `on` / `off` words (default OPEN / CLOSED; a pump is ON / OFF). HotFire shows them in its inspectors and the Log, and the schematic draws them with `standValve`. The console (`simulation.console`, `simulation/console.json`) says how the Game Master's controller runs them. The expander engine's, shortened:

```json
{
  "mainValve": { "tag": "FV-101", "name": "Main propellant valves" },
  "valves": [
    { "tag": "HV-101", "auto": true },
    { "tag": "BV-310", "auto": true, "closeAtFire": true },
    { "tag": "PG-401", "auto": false, "purge": true }
  ],
  "setpoints": [{ "id": "setLh2", "label": "LH2 tank", "unit": "bar", "min": 2.2, "max": 3.4, "value": 2.8, "step": 0.05 }],
  "permissives": [
    { "id": "tank-lh2", "label": "LH2 tank at setpoint", "ok": "math.abs(PT_LH2 - setLh2) <= 0.2", "detail": "{PT_LH2} / {setLh2} bar" },
    { "id": "chill-lh2", "label": "LH2 pump chilled", "ok": "T_FPI < 23", "detail": "{T_FPI} K" }
  ],
  "redlines": [
    { "channel": "NPSP_F", "kind": "lo", "persistMs": 100, "label": "Fuel pump cavitating", "steady": true },
    { "channel": "MR", "kind": "lo", "limit": 4.5, "persistMs": 50, "label": "Mixture ratio low", "steady": true }
  ],
  "steadyAfter": 3,
  "purgeSeconds": 4,
  "readouts": ["PC", "LC_F", "N_TP", "MR", "TBV_POS"],
  "rms": ["ACC_TP"],
  "sequence": { "pulse": false, "burnS": 8, "maxBurnS": 60, "countdownS": 10 }
}
```

| Field | Meaning |
|---|---|
| `mainValve` | The valve the sequencer opens at T−0, shown first in the plumbing table. The spec's firing command (`roles.firingCommand`) is its command. |
| `valves[]` | The stand valves the operator works, by tag. `auto`: where the automatic sequence keeps it (the model's physics in auto mode assumes exactly this). `purge`: the controller opens it after a firing or an abort, for `purgeSeconds`. `closeAtFire`: the sequencer closes it at T−0 (the expander's chill-down bleeds). |
| `setpoints[]` | Numbers the operator sets while SAFE, passed to the model as `stand.<id>`. |
| `permissives[]` | What ARM needs, besides the arm key, the cleared area and a HotFire viewer recording. `ok` is a formula in the [derived-channel language](../README.md#engine-specs) that must be true: it can name channels (100 ms means), constants, stand valves (the tag with `-` as `_`, 1 open) and setpoints. `detail` and `failing` are shown beside it, with `{name}` filled in. Checked until T−0: losing one safes the stand. |
| `redlines[]` | What aborts a firing: a channel (derived ones included), `hi` or `lo`, the `limit` (default: the channel's own redline), how long it must hold (`persistMs`), and the reason shown. `steady`: only once the valve has been open `steadyAfter` seconds. `peak`: test the window's largest excursion rather than its mean (an accelerometer). Each can be inhibited while SAFE. |
| `readouts`, `rms` | The tiles in *Stand readings*; `rms` channels show their RMS. |
| `sequence` | `pulse: false` offers only steady burns; `burnS`, `maxBurnS` and `countdownS` are the defaults and the longest burn. |

Every name is checked: *simulation.console.permissives[5] (chill-lh2): ok uses "T_FPII", which is not a channel, a constant, a stand valve or a setpoint*.

Suite 18 of the [test report](TEST_REPORT.md) checks the format and its errors (presets, phase labels and the console among them), `bandnoise` and `scale`, the samples (the firing command on its exact sample, every reading in range, a tone at its frequency, the same run from the same seed), each failure's timing, and the cost. It also closes the loop: it runs the solid motor through HotFire's GPU pipeline into its detector, healthy and with each failure injected. The healthy runs must raise nothing. Each failure must open the rule that looks for it, with its true cause likely. The one exception is an open firing circuit, which those sensors cannot tell from a dead igniter, so the cause must stay possible and never be ruled out. The biprop's simulation is tested in suites 8 (each failure's clues in the GPU's numbers), 12 (the operator console) and 14 (its detector diagnoses). Suite 23 tests the expander engine: its rated point through the GPU against the design numbers, two healthy firings, a console firing (chill-down permissives, the bleeds closed at T−0, the purge), a redline abort on a derived channel, and each of its failures diagnosed.
