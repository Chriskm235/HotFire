# Failure libraries

An engine spec's `failures` section describes what can go wrong with the engine and how HotFire's failure detector recognises each fault. It has two parts. **Failure modes** are the possible causes: a name and a plain-language summary for each. **Rules** are the anomalies: a **check** that says when the data look wrong, and the **candidates**, the failure modes that could explain the anomaly. Each candidate has a **because** that says how that fault would cause it, and an optional **test** that weighs evidence from other channels to rule the cause out or mark it likely.

Checks and tests are [Lua 5.4](https://www.lua.org/manual/5.4/) function bodies. They are edited in a Lua editor on HotFire's Edit tab. It compiles each one as it is typed and marks any syntax error on its line, warns (with luacheck) of names nothing defines, stray globals, unused locals and channel ids the spec lacks, and completes this API with its documentation. The same panel edits the modes, rules, candidates and firing-log wording as forms (see the README's *Editing the failure library, the simulation and their Lua*). HotFire runs real Lua, compiled to WebAssembly ([wasmoon](https://github.com/ceifa/wasmoon)), in the browser. The detector runs every rule once per 100 ms monitor window, on the GPU's statistics of each channel over that window.

The 98 mm solid motor example ([`examples/solid-motor/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/solid-motor)) has a complete small library. Its rules cover a sensor pinned to a rail, a channel frozen during the burn, no ignition, a high thrust coefficient and fast case heating. The 100 lbf biprop example ([`examples/biprop-100lbf/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/biprop-100lbf)) has a full one: HotFire's original detector, ported from TypeScript to Lua. It has 21 failure modes and 26 rules, 83 once `each` rules are expanded per channel. Its library starts with the stand's datasheet numbers and each channel's typical noise, then the helpers its rules share. Suite 14 of the [test report](TEST_REPORT.md) checks it against every fault the Game Master can inject.

## Format

In a [spec project](../README.md#the-spec-as-a-project) each failure mode is a file in `failures/modes/` and each rule one in `failures/rules/`, with their Lua in `lua/modes/<mode>/` and `lua/rules/<rule>/` instead of the `check`, `test`, `physics` and `sensors` strings shown here. The bundle file holds them as below.

```json
"failures": {
  "library": "function burning() return m('PC') > minPc or m('LC_F') > 200 end",
  "steadyAfter": 0.5,
  "settledAfter": 1,
  "modes": [
    { "id": "igniter", "name": "Igniter failure", "category": "Combustion",
      "summary": "A dud igniter, or one too weak to light the grain: no pressure rise after the fire command." }
  ],
  "rules": [
    {
      "id": "hang-fire",
      "title": "No ignition: fire command on, no chamber pressure",
      "part": "igniter",
      "channels": ["IGN_CMD", "PC", "LC_F"],
      "persist": 0,
      "check": "if command ~= 'on' or onFor < 1 then return 0 end\nif m('PC') < minPc then return 2, nil, 'PC ' .. f1(m('PC')) .. ' psia' end\nreturn 0",
      "candidates": [
        { "mode": "igniter", "because": "a dud igniter gives no flame to light the grain",
          "test": "if m('LC_F') > 200 then return ruled_out('thrust reads ' .. f1(m('LC_F')) .. ' N: the motor is burning') end" }
      ]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `library` | Optional Lua run once before any rule: shared helpers (`burning()` above), tables, or your own `typical(id)` (see [Noise](#noise)). |
| `steadyAfter` | Seconds the firing command must be on before `firing` is true (default 0.5). |
| `settledAfter` | Seconds it must be off before `off` is true (default 1). |
| `episodes` | Optional wording for the log's firing milestones: `on`, `off` and `pulsing` replace *IGN-CMD on* and the like (the biprop's *Main valve opened*), and `steady` lists the channels quoted when the firing settles (default: the first three headline channels). The Edit tab's *Firing and the log* form edits these and `steadyAfter` and `settledAfter`, and shows the log entries as they will read. |
| `modes[]` | `id`, `name`, `summary`, and an optional `category`: one of *Sensors & DAQ*, *Feed system*, *Combustion*, *Engine & stand hardware*, *Facility* or *Other*. A mode's optional `symptoms` say how the Game Master produces it: see [SIMULATION.md](SIMULATION.md). |
| `rules[].id` | Unique. A rule with `each` must have `{ch}` in its id. |
| `rules[].title` | What the anomaly is called, unless the check returns a title. |
| `rules[].part` | The schematic part it shows on. Leave it out to use the part where the first channel's sensor sits. |
| `rules[].channels` | The channels it reads; the first is the main one. The rule is skipped while the source does not send any of them, and an anomaly shows on these channels' charts. |
| `rules[].each` | Optional list of channel ids. The rule is repeated for each one, with `{ch}` replaced by the id, and `{tag}` and `{unit}` by its tag and unit in titles and `because` text. Inside the Lua, `ch` is that channel's id. |
| `rules[].vars` | Optional, with `each`: more placeholders per channel, as `{ "FM_OX": { "side": "ox", "feed": "feed-ox" }, … }`. `{side}` and `{feed}` are then filled in like `{tag}`, in the id, title, part, channels, `on` and `because`, so one rule can cover both feed lines and show on the right one. |
| `rules[].needs` | Optional channels the rule reads besides its own `channels`. The rule is skipped while the source does not send any of them, but an anomaly does not show on their charts. |
| `rules[].sensor` | `true` for a rule about one sensor's own reading. |
| `rules[].persist` | Seconds the check must hold before the anomaly opens (default 0.2). |
| `rules[].clear` | Seconds it must stay clear before the anomaly closes (default 1). |
| `rules[].hold` | Seconds a test's verdict must hold before it changes (default 0.5). |
| `rules[].check` | Lua: when the data look wrong. See [Checks](#checks). |
| `candidates[].mode` | A failure mode id. |
| `candidates[].on` | For a sensor fault, the channel it would be on (it may be `{ch}`). It is shown as "Sensor open circuit on PC". |
| `candidates[].because` | How this fault would cause the anomaly, in plain language. It may use `{tag}` and `{unit}`. |
| `candidates[].test` | Optional Lua: the evidence. See [Tests](#tests). |

The spec checks report every mistake by its place, for example *failures.rules[3] (cf-high).candidates[0]: mode "gremlins" is not a failure mode id*. These checks cover unknown modes, channels and parts, `{ch}` in a rule without `each`, `vars` that leave out a channel, duplicate ids, a missing `because`, and negative times. Parts and channels filled in from `vars` are checked for each channel. The Lua is compiled when the Edit tab checks a draft and when HotFire starts on a spec. A syntax error names the rule and the line (*failures.rules[2] (hang-fire) check:3: unexpected symbol near 'end'*) and keeps the spec from being applied. An error at run time is written to the Log tab, once a minute at most, and that rule is skipped for that window.

## How the detector uses them

Each window, every check runs (a rule's [trigger](#triggers-every-sample), if it has one, is evaluated on every sample, and times the anomaly). A check that returns 1 or 2 for `persist` seconds opens an **anomaly**: a **warning** at level 1, an **error** at level 2. A warning escalates if the check later returns 2. All the candidates start as **possible**. While the anomaly shows, every candidate's test runs. A test may say **ruled out** or **likely**, and that verdict must hold for `hold` seconds before it is recorded. A ruled-out cause stays ruled out. When every cause but one is ruled out, the one left becomes likely: *every other cause has been ruled out*. Each verdict goes in the log with the reason the test gave, and the anomaly inspector shows them all, ranked. The anomaly closes after the check has returned 0 for `clear` seconds.

## Triggers: every sample

Checks run once per frame on the newest 100 ms window's statistics, so an anomaly opens on a frame, after its persist time. To time it to the sample, a rule can also have a **trigger**: a formula in the language of derived channels (Lua syntax: channel ids, constants, arithmetic, comparisons, `and`, `or`, `not`, `math.abs` and the rest), which the GPU evaluates on **every sample**:

```json
{ "id": "hard-start", "channels": ["PC", "LC_F", "ACC_X"], "trigger": "PC > 160 and FV_CMD > 0.5", "check": "...", ... }
{ "id": "rail:{ch}", "each": ["PC", "LC_F"], "channels": ["{ch}"], "trigger": "{rail}",
  "vars": { "PC": { "rail": "PC >= 1996 or PC <= 4" }, "LC_F": { "rail": "LC_F >= 5987 or LC_F <= -487" } }, ... }
```

- All of a spec's triggers compile into one generated compute shader that runs on each new chunk, after the derived channels, so a trigger can use them. For each trigger the GPU keeps the first and last sample it held on and on how many, until the page reads it back once a frame; no sample is missed between two readouts.
- **The trigger times the anomaly; the check still judges it.** A trigger's *run* is the readouts in a row that each had a sample it held on. While it runs, a check that returns 1 or 2 opens the anomaly at once (the rule's `persist` time does not apply), **starting at the first sample of the run**. The check may take a window or two to be sure (a pinned sensor's window must be flat at the rail), and the anomaly still starts where the trigger first held.
- A check that returns 0 or `nil` opens nothing, whatever the trigger says. So the trigger can be simple: `PC > 160` would also hold for a glitch to full scale, but the hard-start check only holds just after ignition.
- Everything else is as without a trigger: the check's level, title and detail, the tests (from the window it opens in), and closing after `clear` seconds of the check returning 0.
- In an `each` rule, `{ch}` and the rule's vars are filled in for each copy, so one rule can give each channel its own trigger. A trigger must give true or false, and name only channels and constants. A library may have up to 1,024 triggers, counting each copy.

The examples use triggers where the moment matters. The biprop's `pinned:{ch}` and `glitch:{ch}` trigger at each channel's rails (Pc and the injector pressures read 0 with the valve shut, so their low rail counts only with `FV_CMD > 0.5`), and `hard-start` on `PC > 160 and FV_CMD > 0.5`. The solid motor's `rail:{ch}` triggers at each channel's rails, and so does the expander engine's, whose flowmeters and turbopump speed count their low rail only with `FIRE_CMD > 0.5` (they read zero whenever the engine is stopped). In the Game Master's fault cases, a thermocouple that goes open at 0.5 s now opens at T+ 0.5002 s rather than 0.70 s, and a hard start at T+ 1.5062 s rather than 1.60 s.

## Checks

A check is the body of `function(ch, now)` and returns:

| Return | Meaning |
|---|---|
| `0` or `false` | Healthy. |
| `1` | A warning. |
| `2` | An error. |
| `nil` | The check cannot be made in the stand's state now. An open anomaly stays as it is, and its tests still run once the stand has settled (`firing` or `off`). |

After the level a check may return a title and a detail. Both are updated while the anomaly is open. The detail is the line of live numbers behind the anomaly:

```lua
local a, b = range(ch)
if lo(ch) >= b - 0.002 * (b - a) then
  return 2, tag(ch) .. ' pinned at the top of its range', tag(ch) .. ' ' .. f1(m(ch)) .. ' ' .. unit(ch)
end
return 0
```

## Tests

A test is the body of `function(ch, now)`. It runs only while it counts: while the check returns 1 or 2 (`now` is `true`), or while the anomaly is open but the check cannot be made, once the stand has settled (`now` is `nil`). Evidence from after the anomaly went away proves nothing about its cause, so tests do not run then. A test returns one of these:

- `likely(why)`: the evidence points at this cause.
- `ruled_out(why)`: the evidence rules it out.
- `nil`: no verdict.

`why` is the sentence the inspector and the log show. Write it so a reader can check it: name the channel and the number, as in *thrust reads 2600.0 N: the motor is burning*.

## Lua API

Every check and test can use these globals. A channel is named by its id (`'PC'`), or by `ch` in an `each` rule. Naming a channel the spec does not have is an error.

**The newest 100 ms window**

| Name | Value |
|---|---|
| `m(id)`, `sd(id)` | Mean and standard deviation |
| `lo(id)`, `hi(id)` | Minimum and maximum |
| `count(id)` | Samples in the window |
| `over(id)` | Samples outside the channel's redlines |

**History** (the last 3 s of windows)

| Name | Value |
|---|---|
| `slope(id, overS)` | Change per second of the mean over the last `overS` seconds (default 0.5), or `nil` until there is that much history |
| `past(id, ago)` | The mean about `ago` seconds earlier, or `nil` |
| `recentMax(id, overS)` | Highest maximum over the last `overS` seconds |
| `rampSigma(id)` | The σ the channel would show in one window from its own trend alone |

**The stand's state**, from the spec's firing command (`roles.firingCommand`, on above 0.5)

| Name | Value |
|---|---|
| `t` | Data time, seconds |
| `command` | `'on'` or `'off'` for the whole window, `'mixed'` if it changed during it, `nil` if the spec has no firing command |
| `onFor`, `offFor` | Seconds the command has been continuously on or off (0 if not) |
| `sinceOn` | Seconds since it last turned on |
| `firing` | On for at least `steadyAfter` |
| `off` | Off for at least `settledAfter` |
| `cutoff` | While off after a run of at least one whole window, `{ ago, onFor, before(id) }`: seconds since it went off (timed from the command's mean in the window that saw it), how long it had been on, and a channel's mean in the last window with the command on throughout. Otherwise `nil` |
| `pulsing` | While the command is pulsing (no whole window on, a second in), `{ seconds, perDuty(id) }`: seconds into the train, and a channel's mean over the last 2 s ÷ the command's mean over the same 2 s. That is what the channel would read with the command on throughout, so a lag that spreads each pulse out does not change it |
| `peak` | `{ hz, amplitude }` of the spectrum channel's FFT peak while the view is live, or `nil` |

**What the spec says**

| Name | Value |
|---|---|
| `tag(id)`, `unit(id)` | Chart label and unit |
| `range(id)` | The transducer's full scale, `lo, hi` (`nil` for derived channels) |
| `span(id)` | `hi − lo` of the range |
| `redline(id)` | Redlines, `lo, hi` (`nil` where there is none) |
| `expected(id)` | The expected reading and tolerance for the state now (`firing` or `off`), `value, tolerance`, or `nil` |
| constants | Every spec constant is a global: `minPc`, `throatArea`, … |
| `CHANNELS`, `SENSORS` | Every channel id in the spec's order, and the measured ones only |

**Rules and text**

| Name | Value |
|---|---|
| `isOpen(ruleId)` | Whether that rule's anomaly is open (as of the start of this window) |
| `likely(why)`, `ruled_out(why)` | A test's verdicts |
| `f1(x)`, `fmt(x, decimals)` | A number as text (`—` if it is not finite) |
| `pct(r)` | A fraction as a whole percentage: `pct(0.07)` → `7 %` |

The Lua standard library (`math`, `string`, `table`, …) is there too. Globals set in the library or a rule persist between windows, so a rule can keep its own state. Keep in mind that every rule shares them. If the library defines `on_reset()`, it is called when the detector is reset, so state kept this way (the biprop keeps how long each channel has sat at a rail) starts again with the run.

### Noise

`noisy(id, k)` is true when the channel's σ is more than `k` (default 4) times its typical σ, plus its ramp and a sliver of its span. The typical σ comes from `typical(id)`, which returns `nil` (never noisy) unless the library defines it, for example:

```lua
local QUIET = { PC = { 0.3, 4 }, LC_F = { 2, 15 } } -- σ off, σ firing
function typical(id)
  local q = QUIET[id]
  if not q then return nil end
  return (firing and q[2]) or (off and q[1]) or nil
end
```

## Lua modules

A spec's top-level `lua.modules` holds Lua the scripts load with `require`, on either side:

```json
"lua": {
  "modules": [
    { "name": "util.stats", "side": "both",
      "code": "local M = {}\nfunction M.mean(xs) ... end\nreturn M",
      "source": { "repo": "owner/luastats", "path": "src/util/stats.lua", "ref": "v1.2",
                  "commit": "3f1c…", "license": "MIT" } }
  ]
}
```

- `name` is what `require` calls it: Lua names joined by dots, not one of Lua's own libraries (`string`, `math`, …), each used once.
- `side`: `detector`, `simulation` or `both` (the default). The detector puts each module for it in `package.preload` after the constants and before the shared library, so the library and every check and test can `require` it; a module for the Game Master only is not found there.
- `require` finds only these: no file is searched. A module runs once per side, the first time it is required, in the same Lua state as the scripts, and returns what `require` gives.
- `source` (optional) says where an imported module came from; HotFire's **Update** reads it again at `ref`.

A module that does not compile is reported by its place (*lua.modules[0] (util.stats):2: unexpected symbol near 'return'*). The editor checks a module as plain Lua, so the API is not offered in it: hand it what it needs as arguments (`stats.mean({ m('PC'), m('PINJ_OX') })`).

## Cost

All the rules run in one call into Lua per window, because a call between JavaScript and Lua costs far more than the Lua it runs. Even the window's statistics go in as one string of numbers, and the results come back as one, since each value that crosses between the two costs more than a line of Lua. The solid motor's 13 rules take under a tenth of a millisecond per window, and the biprop's 83 about a third of one; suite 17 of the [test report](TEST_REPORT.md) measures both.
