# 98 mm solid rocket motor (static fire)

The HotFire engine spec `solid-98mm`, as a project of plain-text files. HotFire (Edit → Engine) exports
and imports it as a zip or a folder, and keeps it in step with a GitHub repository.

A 98 mm ammonium-perchlorate composite motor fired horizontally on a thrust stand at sea level: one chamber pressure transducer at the forward closure, a load cell, thermocouples on the case and the nozzle housing, two accelerometers on the forward closure, and the igniter command. No propellant flow to meter, so the GPU derives the thrust coefficient instead of Isp.

| Path | What |
|---|---|
| `hotfire.json` | the engine: id, name, description, roles (firing command, spectrum channel) and the headline gauges |
| `channels/` | `groups.json`, `sensors.json` (in the order the DAQ sends them), `derived.json` (formulas the GPU runs per sample), `constants.json` |
| `schematic/` | the drawing: `drawing.json` (size, media, text), `parts.json`, `lines.json`, `sensors.json` (the bubbles) |
| `failures/failures.json` | the failure library's settings, and the order of its modes and rules (by file name) |
| `failures/modes/<mode>.json` | a failure mode: what it is, and how the Game Master produces it (its knobs and clues) |
| `failures/rules/<rule>.json` | a rule: the channels it watches, its timing and trigger, and the failures that could explain it |
| `simulation/simulation.json` | the Game Master's sample and model rates, test sequence, one-click presets and console |
| `lua/` | every script, as its own Lua project: open the folder in an editor (see `lua/README.md`) |

A file name comes from its mode's or rule's id, with characters a file name cannot have as `_`
(`pinned:{ch}` is `pinned_ch.json`, its Lua in `lua/rules/pinned_ch/`). Rule ids need not be unique
(one `noisy:{ch}` rule per set of channels): the second is `noisy_ch-2.json`. A mode or rule file that
`failures.json` does not list comes after the listed ones. The format is described in
[HotFire's README](https://github.com/Chriskm235/HotFire#the-spec-as-a-project).
