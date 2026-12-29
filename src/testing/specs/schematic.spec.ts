import { suite, test } from '../harness';
import { BIPROP, CH, CHANNELS, NUM_CH, NUM_RAW } from '../../shared/channels';
import { FEED_MODEL, NOMINAL } from '../../shared/operating-point';
import { FAULTS } from '../../gamemaster/sim/faults';
import { HEAT_GLOW_MAX, flowFraction, heatGlow, inspectOf, inspectable, linksOf, rootOf } from '../../shared/spec/schematic';
import { schematicSvg } from '../../hotfire/schematic/draw';

/**
 * The Engine schematic tab shows GPU readouts on the drawing in the engine spec. It does no
 * signal processing of its own, so what needs checking is the example biprop's map: every
 * sensor is on the drawing and on the right part, every connection points at a real part,
 * the explanations quote the simulator's own constants, and the flow animation scales with
 * the measured flow.
 */
const def = BIPROP.spec.schematic!;
const svg = schematicSvg(def, (id) => CHANNELS[BIPROP.index(id)].tag);
const part = (id: string) => def.parts.find((p) => p.id === id)!;
const ids = (chs: number[]) => chs.map((c) => CHANNELS[c].id);
const tagsOf = (list: string[]) => list.map((id) => CHANNELS[BIPROP.index(id)].tag).join(', ') || 'none';
const parts = inspectable(def);
const MODE_IDS = new Set(BIPROP.spec.failures!.modes.map((m) => m.id));

export const schematicSuite = suite('9 · Engine schematic: sensor map and flow display', 'src/shared/spec/examples/biprop-100lbf.hotfire.json (schematic)', [
  test(
    'Every raw DAQ channel is drawn, on a part that lists it',
    'An operator clicking a part must see every sensor that sits on it. A channel missing from the drawing, or drawn on a part whose inspector omits it, would hide a reading.',
    async (t) => {
      const drawn = def.sensors.flatMap((m) => (m.also === undefined ? [m.sensor] : [m.sensor, m.also]));
      const raw = ids(Array.from({ length: NUM_RAW }, (_, i) => i));
      t.equal('raw channels with no sensor bubble', tagsOf(raw.filter((id) => !drawn.includes(id))), 'none');
      t.equal('sensor bubbles drawn (ACC-X and ACC-Y share one)', def.sensors.length, NUM_RAW - 1);
      const wrong = def.sensors.filter((m) => {
        const list = inspectOf(def, rootOf(def, m.part));
        return !list.includes(m.sensor) || (m.also !== undefined && !list.includes(m.also));
      });
      t.equal('bubbles whose part does not list the channel', tagsOf(wrong.map((m) => m.sensor)), 'none');
      const noValue = def.sensors.filter((m) => !svg.includes(`id="sv-${m.sensor}"`));
      t.equal('bubbles with no live-value label', tagsOf(noValue.map((m) => m.sensor)), 'none');
      t.equal('DAQ inspector lists all raw channels', inspectOf(def, 'daq').length, NUM_RAW);
    },
  ),
  test(
    'Every GPU-derived value has a home part',
    'O/F, Isp and c* are not sensors; the inspector must still show them where they mean something (chamber, nozzle, GPU).',
    async (t) => {
      for (let ch = NUM_RAW; ch < NUM_CH; ch++) {
        const homes = parts.filter((p) => inspectOf(def, p.id).includes(CHANNELS[ch].id)).map((p) => p.id);
        t.isTrue(`${CHANNELS[ch].tag} is shown on at least one part`, homes.length > 0, homes.join(', ') || 'none');
      }
      t.isTrue('O/F is shown on the chamber', inspectOf(def, 'chamber').includes('OF'), inspectOf(def, 'chamber').join(', '));
      t.isTrue('Isp is shown on the nozzle', inspectOf(def, 'nozzle').includes('ISP'), inspectOf(def, 'nozzle').join(', '));
    },
  ),
  test(
    'Every part is drawn and clickable, and every connection is real',
    'A part with no shape on the drawing could never be inspected; a connection to a part that does not exist would be a dead link in the inspector.',
    async (t) => {
      const notDrawn = parts.filter((p) => !new RegExp(`class="comp[^"]*" data-comp="${p.id}"`).test(svg)).map((p) => p.id);
      t.equal('parts with no clickable shape', notDrawn.join(', ') || 'none', 'none');
      const known = new Set(def.parts.map((p) => p.id));
      const dangling = def.lines.flatMap((l) => [l.from, l.to].filter((e): e is string => e !== undefined && !known.has(e)));
      t.equal('lines to unknown parts', dangling.join(', ') || 'none', 'none');
      const isolated = parts.filter((p) => { const l = linksOf(def, p.id); return l.inputs.length === 0 && l.outputs.length === 0; }).map((p) => p.id);
      t.equal('parts connected to nothing', isolated.join(', ') || 'none', 'none');
      const ox = ['he', 'reg-ox', 'tank-ox', 'feed-ox', 'valve', 'injector', 'chamber'];
      const chain = ox.slice(1).every((id, i) => linksOf(def, id).inputs.some((x) => x.part === ox[i]));
      t.isTrue('oxidiser path: helium → regulator → tank → feed line → valve → injector → chamber', chain, String(chain));
      const toInj = linksOf(def, 'valve').outputs.find((o) => o.part === 'injector');
      t.equal('the valve feeds the injector with ox and fuel', toInj?.media.slice().sort().join(', ') ?? 'none', 'fu, ox');
    },
  ),
  test(
    'The biprop spec’s failure modes and the Game Master’s faults are the same list, and every one shows up at a part',
    'The inspector tells the operator which failures can start at a part. The biprop spec keeps its own failure library so HotFire does not depend on the Game Master, so this test checks the two have not drifted apart: every failure the Game Master can simulate is one the operator is told about, and no part names a failure that does not exist.',
    async (t) => {
      const hotfire = [...MODE_IDS].sort();
      const gm = FAULTS.map((f) => f.kind).sort();
      t.equal('in the spec’s library, not in the Game Master', hotfire.filter((k) => !gm.includes(k as never)).join(', ') || 'none', 'none');
      t.equal('in the Game Master, not in the spec’s library', gm.filter((k) => !hotfire.includes(k)).join(', ') || 'none', 'none');
      const unknown = parts.flatMap((p) => (p.faults ?? []).filter((k) => !MODE_IDS.has(k)).map((k) => `${p.id}: ${k}`));
      t.equal('failure modes a part names that the library does not have', unknown.join(', ') || 'none', 'none');
      const used = new Set(parts.flatMap((p) => p.faults ?? []));
      const orphan = FAULTS.filter((f) => !used.has(f.kind)).map((f) => f.kind);
      t.equal('Game Master faults with no part', orphan.join(', ') || 'none', 'none');
    },
  ),
  test(
    'Explanations quote the stand’s design numbers',
    'The inspector text states set points and pressure drops. If the stand’s design numbers change and the spec’s text does not, the explanation would teach the wrong thing; this test reads the constants from the shared operating point that the simulator is also built on.',
    async (t) => {
      const text = (id: string) => (part(id).notes ?? []).join(' ');
      const has = (label: string, id: string, needle: string) => t.isTrue(`${label}: “${needle}”`, text(id).includes(needle), text(id).includes(needle) ? 'found' : 'not in text');
      has('ox regulator set point', 'reg-ox', `${FEED_MODEL.tankSet[0]} psia`);
      has('ox regulator droop', 'reg-ox', `${FEED_MODEL.droop[0]} psi`);
      has('ox tank while firing', 'reg-ox', `${FEED_MODEL.tankFiring[0]} psia`);
      has('fuel regulator set point', 'reg-fu', `${FEED_MODEL.tankSet[1]} psia`);
      has('fuel regulator droop', 'reg-fu', `${FEED_MODEL.droop[1]} psi`);
      has('fuel tank while firing', 'reg-fu', `${FEED_MODEL.tankFiring[1]} psia`);
      has('ox feed-line drop', 'feed-ox', `${FEED_MODEL.feedDrop[0]} psi`);
      has('fuel feed-line drop', 'feed-fu', `${FEED_MODEL.feedDrop[1]} psi`);
      has('ox nominal flow', 'feed-ox', `${NOMINAL.ox_gps} g/s`);
      has('fuel nominal flow', 'feed-fu', `${NOMINAL.fu_gps} g/s`);
      has('ox injector drop', 'injector', `${FEED_MODEL.injDrop[0]} psi (oxidiser)`);
      has('fuel injector drop', 'injector', `${FEED_MODEL.injDrop[1]} psi (fuel)`);
      has('leak sag', 'tank-ox', `${FEED_MODEL.leakSagPsiPerGps} psi`);
      has('nominal Pc', 'chamber', `${NOMINAL.pc_psia} psia`);
      has('thrust coefficient', 'nozzle', `Cf ≈ ${NOMINAL.cf}`);
      has('O/F redline', 'feed-ox', `redline ${CHANNELS[CH.OF].limits.hi}`);
      has('Pc and wall redlines', 'chamber', `TC-WALL redline: ${CHANNELS[CH.T_WALL].limits.hi} °C. Pc redline: ${CHANNELS[CH.PC].limits.hi} psia`);
      has('throat redline', 'nozzle', `TC-THR redline: ${CHANNELS[CH.T_THROAT].limits.hi} °C`);
      has('cell redline', 'cell', `P-CELL redline: ${CHANNELS[CH.P_CELL].limits.hi} torr`);
    },
  ),
  test(
    'Flow animation speed is the measured flow as a fraction of nominal',
    'Line speed is the one number the schematic computes itself. It must be proportional to the GPU-measured flow, stop for a closed line despite sensor noise, and never run away on a bad reading.',
    async (t) => {
      t.near('nominal ox flow (94 g/s) → 1', flowFraction(94, NOMINAL.ox_gps), 1, 1e-12);
      t.near('half fuel flow (28.5 g/s) → 0.5', flowFraction(28.5, NOMINAL.fu_gps), 0.5, 1e-12);
      t.near('starved fuel, 72 % of nominal (41.04 g/s) → 0.72', flowFraction(41.04, NOMINAL.fu_gps), 0.72, 1e-12);
      t.near('4 % of nominal (3.76 g/s) still moves → 0.04', flowFraction(3.76, NOMINAL.ox_gps), 0.04, 1e-12);
      t.equal('noise on a closed line (2.0 g/s, 2.1 %) → 0', flowFraction(2, NOMINAL.ox_gps), 0);
      t.equal('negative reading (−0.6 g/s) → 0', flowFraction(-0.6, NOMINAL.ox_gps), 0);
      t.equal('open-circuit sensor at full scale (200 g/s) → capped at 1.5', flowFraction(200, NOMINAL.ox_gps), 1.5);
      t.equal('NaN → 0', flowFraction(Number.NaN, NOMINAL.ox_gps), 0);
      t.equal('+∞ → 0', flowFraction(Number.POSITIVE_INFINITY, NOMINAL.ox_gps), 0);
      const nominal = (id: string) => BIPROP.spec.constants.find((c) => c.id === id)?.value;
      t.equal('the spec’s oxNominal constant is the stand’s nominal ox flow', nominal('oxNominal') ?? NaN, NOMINAL.ox_gps);
      t.equal('the spec’s fuNominal constant is the stand’s nominal fuel flow', nominal('fuNominal') ?? NaN, NOMINAL.fu_gps);
      t.equal('the spec’s pcNominal constant is the stand’s nominal Pc', nominal('pcNominal') ?? NaN, NOMINAL.pc_psia);
    },
  ),
  test(
    'Every part with a thermocouple glows with its heat, relative to its own expected range',
    'The orange glow tells the operator how hot a part is for that part, at a glance. Every part with a temperature sensor on it must have one, driven by that sensor. The engine glows from room temperature (dark) to its redline (full), so a full glow means a part is at its limit; a feed line\'s thermocouple bubble glows across the propellant temperature band, leaving the pipe its propellant colour.',
    async (t) => {
      const tcs = def.sensors.filter((m) => CHANNELS[BIPROP.index(m.sensor)].group === 'temperature');
      t.equal('temperature sensors on the drawing', tcs.map((m) => `${CHANNELS[BIPROP.index(m.sensor)].tag} on ${rootOf(def, m.part)}`).join(', '), 'TC-OXF on feed-ox, TC-FUF on feed-fu, TC-WALL on chamber, TC-THR on nozzle');
      const glows = (m: (typeof tcs)[number]) => !!m.heat || def.parts.some((p) => rootOf(def, p.id) === rootOf(def, m.part) && p.heat?.sensor === m.sensor);
      t.equal('of those, parts with no glow driven by their sensor', tagsOf(tcs.filter((m) => !glows(m)).map((m) => m.sensor)), 'none');
      const undrawn = def.parts.filter((p) => p.heat && !svg.includes(`data-glow="${p.id}"`)).map((p) => p.id);
      t.equal('glows missing from the drawing', undrawn.join(', ') || 'none', 'none');
      const onBubble = tcs.filter((m) => m.heat).map((m) => `${CHANNELS[BIPROP.index(m.sensor)].tag} on ${rootOf(def, m.part)}`).join(', ');
      t.equal('a feed line\'s heat shows on its thermocouple\'s bubble, not the pipe', onBubble, 'TC-OXF on feed-ox, TC-FUF on feed-fu');
      const bubble = (id: string) => { const at = svg.indexOf(`data-ch="${id}"`); return at < 0 ? '' : svg.slice(at, svg.indexOf('</g>', at)); };
      const inBubble = tcs.filter((m) => m.heat).every((m) => bubble(m.sensor).includes(`data-heat="${m.sensor}"`));
      t.isTrue('each heat fill is drawn inside its own sensor bubble', inBubble, String(inBubble));
      const range = (id: string) => { const h = part(id).heat!; return `${CHANNELS[BIPROP.index(h.sensor)].tag} ${h.cold}–${h.hot} °C`; };
      t.equal('chamber range: room temperature to the TC-WALL redline', range('chamber'), `TC-WALL 20–${CHANNELS[CH.T_WALL].limits.hi} °C`);
      t.equal('nozzle range: room temperature to the TC-THR redline', range('nozzle'), `TC-THR 20–${CHANNELS[CH.T_THROAT].limits.hi} °C`);
      const band = (id: string) => { const h = def.sensors.find((m) => m.sensor === id)!.heat!; return `${h.cold}–${h.hot} °C`; };
      t.equal('ox feed range: the propellant band', band('TC_OXF'), '10–30 °C');
      t.equal('fuel feed range: the propellant band', band('TC_FUF'), '10–30 °C');
      const wall = (c: number) => heatGlow(c, 20, CHANNELS[CH.T_WALL].limits.hi);
      t.equal('chamber at room temperature, 20 °C → dark', wall(20), 0);
      t.near('chamber wall in a steady burn, 960 °C → 0.85 × 940/980 = 0.8153', wall(960), 0.85 * 940 / 980, 1e-12);
      t.equal('chamber wall at its 1000 °C redline → full, 0.85', wall(1000), HEAT_GLOW_MAX);
      t.equal('chamber wall past its redline, 1200 °C → still 0.85', wall(1200), HEAT_GLOW_MAX);
      const feed = (c: number) => heatGlow(c, 10, 30);
      t.near('feed line at 21 °C (idle) → 0.85 × 11/20 = 0.4675', feed(21), 0.4675, 1e-12);
      t.near('feed line at 19.4 °C (flowing) → 0.85 × 9.4/20 = 0.3995', feed(19.4), 0.3995, 1e-12);
      t.equal('feed line at 10 °C → dark', feed(10), 0);
      t.equal('feed line at 35 °C → full, 0.85', feed(35), HEAT_GLOW_MAX);
      t.near('the same 21 °C on the chamber wall → 0.85 × 1/980 = 0.00087, effectively dark', wall(21), 0.85 / 980, 1e-12);
      t.equal('NaN (channel missing) → dark', heatGlow(Number.NaN, 10, 30), 0);
      t.equal('a range with no width → dark, not a division by zero', heatGlow(25, 30, 30), 0);
    },
  ),
]);
