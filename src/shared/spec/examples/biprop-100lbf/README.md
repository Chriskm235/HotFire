# 100 lbf MMH/MON-3 bipropellant thruster

The HotFire engine spec `biprop-100lbf`, as a project of plain-text files. HotFire (Edit → Engine) exports
and imports it as a zip or a folder, and keeps it in step with a GitHub repository.

A ~445 N (100 lbf-class) hypergolic MMH/MON-3 bipropellant thruster on a vacuum test stand: regulated helium pressurisation, ox and fuel run tanks, feed lines with filters and turbine flowmeters, a main propellant valve, and a vacuum cell with its pumps. 16 DAQ channels at 20 kHz; the GPU derives O/F, Isp and c* per sample.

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
