import { suite, test } from '../harness';
import { CH, CHANNELS, NUM_CH, NUM_RAW } from '../../config/channels';
import { FEED_MODEL, NOMINAL } from '../../sim/hotfire';
import { FAULTS, FAULT_BY_KIND } from '../../sim/faults';
import { COMPONENTS, COMPONENT_BY_ID, SENSOR_MARKS, flowFraction, outputsOf, schematicSvg } from '../../ui/schematic-model';

/**
 * The Engine schematic tab shows GPU readouts on a drawing of the stand. It does no
 * signal processing of its own, so what needs checking is the map: every sensor is
 * on the drawing and on the right part, every connection points at a real part,
 * the explanations quote the simulator's own constants, and the flow animation
 * scales with the measured flow.
 */
const svg = schematicSvg();
const tagsOf = (chs: number[]) => chs.map((c) => CHANNELS[c].tag).join(', ') || 'none';

export const schematicSuite = suite('9 · Engine schematic: sensor map and flow display', 'ui/schematic-model.ts', [
  test(
    'Every raw DAQ channel is drawn, on a part that lists it',
    'An operator clicking a part must see every sensor that sits on it. A channel missing from the drawing, or drawn on a part whose inspector omits it, would hide a reading.',
    async (t) => {
      const drawn = SENSOR_MARKS.flatMap((m) => (m.also === undefined ? [m.ch] : [m.ch, m.also]));
      const missing = Array.from({ length: NUM_RAW }, (_, i) => i).filter((ch) => !drawn.includes(ch));
      t.equal('raw channels with no sensor bubble', tagsOf(missing), 'none');
      t.equal('sensor bubbles drawn (ACC-X and ACC-Y share one)', SENSOR_MARKS.length, NUM_RAW - 1);
      const wrong = SENSOR_MARKS.filter((m) => !COMPONENT_BY_ID[m.comp].sensors.includes(m.ch) || (m.also !== undefined && !COMPONENT_BY_ID[m.comp].sensors.includes(m.also)));
      t.equal('bubbles whose part does not list the channel', tagsOf(wrong.map((m) => m.ch)), 'none');
      const noValue = SENSOR_MARKS.filter((m) => !svg.includes(`id="sv-${m.ch}"`));
      t.equal('bubbles with no live-value label', tagsOf(noValue.map((m) => m.ch)), 'none');
      const daq = COMPONENT_BY_ID.daq.sensors;
      t.equal('DAQ inspector lists all raw channels', daq.length, NUM_RAW);
    },
  ),
  test(
    'Every GPU-derived value has a home part',
    'O/F, Isp and c* are not sensors; the inspector must still show them where they mean something (chamber, nozzle, GPU).',
    async (t) => {
      for (let ch = NUM_RAW; ch < NUM_CH; ch++) {
        const homes = COMPONENTS.filter((c) => c.sensors.includes(ch)).map((c) => c.id);
        t.isTrue(`${CHANNELS[ch].tag} is shown on at least one part`, homes.length > 0, homes.join(', ') || 'none');
      }
      t.isTrue('O/F is shown on the chamber', COMPONENT_BY_ID.chamber.sensors.includes(CH.OF), String(COMPONENT_BY_ID.chamber.sensors.includes(CH.OF)));
      t.isTrue('Isp is shown on the nozzle', COMPONENT_BY_ID.nozzle.sensors.includes(CH.ISP), String(COMPONENT_BY_ID.nozzle.sensors.includes(CH.ISP)));
    },
  ),
  test(
    'Every part is drawn and clickable, and every connection is real',
    'A part in the model with no shape on the drawing could never be inspected; a connection to a part that does not exist would be a dead link in the inspector.',
    async (t) => {
      const notDrawn = COMPONENTS.filter((c) => !svg.includes(`class="comp" data-comp="${c.id}"`)).map((c) => c.id);
      t.equal('parts with no clickable shape', notDrawn.join(', ') || 'none', 'none');
      const dangling = COMPONENTS.flatMap((c) => c.inputs.filter((i) => !(i.from in COMPONENT_BY_ID)).map((i) => `${i.from} → ${c.id}`));
      t.equal('connections from unknown parts', dangling.join(', ') || 'none', 'none');
      const isolated = COMPONENTS.filter((c) => c.inputs.length === 0 && outputsOf(c.id).length === 0).map((c) => c.id);
      t.equal('parts connected to nothing', isolated.join(', ') || 'none', 'none');
      const ox = ['he', 'reg-ox', 'tank-ox', 'feed-ox', 'valve', 'injector', 'chamber'];
      const chain = ox.slice(1).every((id, i) => COMPONENT_BY_ID[id as keyof typeof COMPONENT_BY_ID].inputs.some((x) => x.from === ox[i]));
      t.isTrue('oxidiser path: helium → regulator → tank → feed line → valve → injector → chamber', chain, String(chain));
      t.isTrue('outputs are inputs reversed: the valve feeds the injector with ox and fuel', outputsOf('valve').filter((o) => o.to === 'injector').length === 2, JSON.stringify(outputsOf('valve')));
    },
  ),
  test(
    'Failure modes in the inspector are real Game Master faults, and every fault shows up somewhere',
    'The inspector tells the operator which failures can start at a part. Each must exist in the Game Master, and no fault should be left with no part to look at.',
    async (t) => {
      const unknown = COMPONENTS.flatMap((c) => c.faults.filter((k) => !FAULT_BY_KIND[k]).map((k) => `${c.id}: ${k}`));
      t.equal('fault kinds the Game Master does not have', unknown.join(', ') || 'none', 'none');
      const used = new Set(COMPONENTS.flatMap((c) => c.faults));
      const orphan = FAULTS.filter((f) => !used.has(f.kind)).map((f) => f.kind);
      t.equal('Game Master faults with no part', orphan.join(', ') || 'none', 'none');
    },
  ),
  test(
    'Explanations quote the simulator’s own numbers',
    'The inspector text states set points and pressure drops. If the model changes and the text does not, the explanation would teach the wrong thing; this test reads the constants from the simulator.',
    async (t) => {
      const text = (id: keyof typeof COMPONENT_BY_ID) => COMPONENT_BY_ID[id].interactions.join(' ');
      const has = (label: string, id: keyof typeof COMPONENT_BY_ID, needle: string) => t.isTrue(`${label}: “${needle}”`, text(id).includes(needle), text(id).includes(needle) ? 'found' : 'not in text');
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
    },
  ),
]);
