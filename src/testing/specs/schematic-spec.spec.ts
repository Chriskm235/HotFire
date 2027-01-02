import { suite, test } from '../harness';
import { BIPROP } from '../../shared/channels';
import { ChannelSet } from '../../shared/spec/channel-set';
import { validateSpec } from '../../shared/spec/validate';
import { SchematicFormulas, formulaEnv, homeOf, inspectOf, linksOf, standTags, validateSchematic } from '../../shared/spec/schematic';
import type { EngineSpec, SchematicDef } from '../../shared/spec/types';
import { exportDrawio, importDrawio, parseXml } from '../../hotfire/schematic/drawio';
import { schematicSvg } from '../../hotfire/schematic/draw';
import { SOLID_JSON as solidJson } from '../../shared/spec/examples';
import solidDrawio from '../../../public/examples/solid-motor.drawio?raw';

/**
 * Phase 2 of the engine spec: the schematic lives in the spec. These tests check that a drawing
 * is validated like the rest of the spec, that its display formulas compute what the old,
 * hard-coded drawing did, and that draw.io files come in and go out without losing anything.
 */
const SOLID = new ChannelSet(validateSpec(solidJson).spec!);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** JSON with sorted keys, so two schematics compare by content, not key order. */
const canon = (x: unknown): string =>
  JSON.stringify(x, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

/** First difference between two values, as a path, for a readable failure. */
function firstDiff(a: unknown, b: unknown, path = '$'): string {
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) return `${path}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`;
  if (a && b && typeof a === 'object') {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b as object)])];
    for (const k of keys) {
      const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return '';
  }
  return a === b ? '' : `${path}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`;
}

function errorsOf(def: unknown, spec: EngineSpec = BIPROP.spec): string[] {
  const errors: string[] = [];
  const channels = new Set([...spec.sensors, ...spec.derived].map((c) => c.id));
  validateSchematic(def, channels, new Set(spec.constants.map((c) => c.id)), (where, msg) => errors.push(`${where}: ${msg}`), standTags(spec));
  return errors;
}

/** draw.io's compressed form: base64 of raw deflate of the URI-encoded model. */
async function compress(xml: string): Promise<string> {
  const stream = new Blob([new TextEncoder().encode(encodeURIComponent(xml))]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** A small diagram as someone would draw it in draw.io, with no HotFire properties at all. */
const HAND_DRAWN = `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="app.diagrams.net">
  <diagram name="Cold flow" id="x1">
    <mxGraphModel dx="800" dy="600" grid="1" gridSize="10"><root>
      <mxCell id="0"/><mxCell id="1" parent="0"/>
      <!-- an oxidiser tank, drawn as a cylinder -->
      <mxCell id="tank" value="OX&lt;br&gt;MON-3" style="shape=cylinder3;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="100" y="100" width="60" height="100" as="geometry"/></mxCell>
      <mxCell id="v" value="" style="shape=mxgraph.pid.valves.gate_valve;" vertex="1" parent="1"><mxGeometry x="300" y="240" width="40" height="20" as="geometry"/></mxCell>
      <mxCell id="pt" value="PT-OX" style="ellipse;whiteSpace=wrap;" vertex="1" parent="1"><mxGeometry x="30" y="40" width="34" height="34" as="geometry"/></mxCell>
      <mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;endArrow=none;strokeColor=#3399EE;strokeWidth=6;" edge="1" parent="1" source="tank" target="v"><mxGeometry relative="1" as="geometry"/></mxCell>
      <mxCell id="e2" style="endArrow=none;" edge="1" parent="1" source="pt" target="tank"><mxGeometry relative="1" as="geometry"/></mxCell>
      <mxCell id="e3" style="endArrow=none;dashed=1;strokeColor=#ff00ff;" edge="1" parent="1" source="v"><mxGeometry relative="1" as="geometry"><mxPoint x="420" y="250" as="targetPoint"/></mxGeometry></mxCell>
      <mxCell id="note" value="to vent" style="text;html=1;align=left;fontSize=9;" vertex="1" parent="1"><mxGeometry x="430" y="240" width="60" height="20" as="geometry"/></mxCell>
      <mxCell id="g" value="" style="group" vertex="1" parent="1"><mxGeometry x="500" y="300" width="100" height="60" as="geometry"/></mxCell>
      <mxCell id="box" value="DAQ" style="rounded=1;" vertex="1" parent="g"><mxGeometry x="10" y="20" width="80" height="30" as="geometry"/></mxCell>
    </root></mxGraphModel>
  </diagram>
</mxfile>`;

export const schematicSpecSuite = suite('16 · Engine spec schematics and draw.io', 'src/shared/spec/schematic.ts, src/hotfire/schematic/drawio.ts', [
  test(
    'Both example specs carry a schematic that validates and draws every one of their sensors',
    'The schematic moved from code into the engine spec. Each shipped example must pass validation and put a bubble with a live-value label on the drawing for every measured channel, or the Schematic tab would hide a reading.',
    async (t) => {
      for (const set of [BIPROP, SOLID]) {
        const def = set.spec.schematic!;
        t.equal(`${set.spec.name}: validation errors`, errorsOf(def, set.spec).join('; ') || 'none', 'none');
        const svg = schematicSvg(def, (id) => set.channels[set.index(id)].tag);
        const drawn = new Set(def.sensors.flatMap((m) => (m.also ? [m.sensor, m.also] : [m.sensor])));
        t.equal(`${set.spec.name}: sensors with no bubble`, set.sensors.filter((c) => !drawn.has(c.id)).map((c) => c.tag).join(', ') || 'none', 'none');
        t.equal(`${set.spec.name}: bubbles with no live value`, def.sensors.filter((m) => !svg.includes(`id="sv-${m.sensor}"`)).map((m) => m.sensor).join(', ') || 'none', 'none');
        const homeless = set.derived.filter((c) => !homeOf(def, c.id)).map((c) => c.tag);
        t.equal(`${set.spec.name}: derived channels no part shows`, homeless.join(', ') || 'none', 'none');
      }
      t.equal('solid motor: the plume belongs to the nozzle', SOLID.spec.schematic!.parts.find((p) => p.id === 'plume')!.partOf ?? 'none', 'nozzle');
      t.equal('solid motor: Cf is shown on the nozzle', homeOf(SOLID.spec.schematic!, 'CF') ?? 'none', 'nozzle');
      t.equal('solid motor: the load path, motor → load cell → thrust wall', [...linksOf(SOLID.spec.schematic!, 'cell').inputs, ...linksOf(SOLID.spec.schematic!, 'cell').outputs].map((l) => `${l.part} (${l.media.join(', ')})`).join(', '), 'motor (mech), stand (mech)');
    },
  ),
  test(
    'Validation names what is wrong in a schematic, and where',
    'A schematic typed by hand or imported from draw.io is checked before it is used: a line to a part that does not exist, a medium that is not defined, a formula over an unknown channel, a sensor that is not in the spec. Each message names the item so the user can find it.',
    async (t) => {
      const base = BIPROP.spec.schematic!;
      const bad = (label: string, change: (d: SchematicDef) => void, needle: string) => {
        const d = clone(base);
        change(d);
        const errs = errorsOf(d);
        t.isTrue(`${label} → “${needle}”`, errs.some((e) => e.includes(needle)), errs.join(' | ') || 'no errors');
      };
      bad('a line to a part that does not exist', (d) => (d.lines[0].to = 'nowhere'), 'nowhere');
      bad('a line in an undefined medium', (d) => (d.lines[0].medium = 'plasma'), 'plasma');
      bad('a line with one point', (d) => (d.lines[0].points = [[1, 2]]), 'schematic.lines[0]');
      bad('two parts with one id', (d) => d.parts.push({ ...d.parts[0] }), `duplicate part id "${base.parts[0].id}"`);
      bad('a symbol that is not in the library', (d) => ((d.parts[0] as { symbol: string }).symbol = 'teapot'), 'teapot');
      bad('a part turned 45°', (d) => ((d.parts[0] as { rotate: number }).rotate = 45), 'rotate');
      bad('a shape that belongs to a shape', (d) => {
        d.parts.find((p) => p.id === 'plume')!.partOf = 'valve-ox';
      }, 'is itself part of another part');
      bad('a flow formula over an unknown channel', (d) => (d.media[0].flow = 'FM_XX / 2'), '"FM_XX"');
      bad('an open formula that is not a condition or number', (d) => (d.parts.find((p) => p.open)!.open = 'FV_CMD >'), 'schematic.parts');
      bad('a sensor that is not in the spec', (d) => (d.sensors[0].sensor = 'PT_NOPE'), 'PT_NOPE');
      bad('a sensor on a part that does not exist', (d) => (d.sensors[0].part = 'ghost'), 'ghost');
      bad('a colour that is not #rrggbb', (d) => (d.media[0].color = 'blue'), 'color must be #rrggbb');
      bad('a stand valve that the stand does not have', (d) => (d.parts.find((p) => p.standValve)!.standValve = 'XV-999'), 'XV-999');
      t.equal('the shipped biprop schematic: no errors', errorsOf(base).join('; ') || 'none', 'none');
      const whole = clone(BIPROP.spec) as EngineSpec;
      whole.schematic!.lines[0].to = 'nowhere';
      t.isTrue('validateSpec reports schematic errors with the rest of the spec', validateSpec(whole).errors.some((e) => e.includes('nowhere')), validateSpec(whole).errors.join(' | '));
    },
  ),
  test(
    'The display formulas reproduce the old drawing: flow speeds, valve state, plume brightness',
    'The live drawing used to compute its animation in code; now each line, valve and plume has a formula in the spec. At the stand’s nominal point the biprop’s propellant lines must run at nominal speed, the main valve must show open while FV-CMD is high, the plume must be full at nominal Pc, and the purge line must move only while the stand reports PG-401 open.',
    async (t) => {
      const def = BIPROP.spec.schematic!;
      const f = new SchematicFormulas(def);
      const nominal: Record<string, number> = { FM_OX: 94, FM_FU: 57, PC: 125, FV_CMD: 1 };
      const env = (vals: Record<string, number>, purge: boolean) => formulaEnv(BIPROP.spec, (id) => vals[id] ?? 0, (tag) => (tag === 'PG-401' ? purge : false));
      const speeds = f.lineSpeeds(env(nominal, false));
      const speedOf = (medium: string) => [...new Set(def.lines.map((l, i) => (l.medium === medium && l.points.length >= 2 ? speeds[i] : NaN)).filter((v) => !Number.isNaN(v)))].join(', ');
      t.equal('oxidiser lines at nominal ox flow: pipe speed 70', speedOf('ox'), '70');
      t.equal('fuel lines at nominal fuel flow: pipe speed 70', speedOf('fu'), '70');
      t.equal('purge line with PG-401 closed: still', speedOf('n2'), '0');
      t.equal('purge line with PG-401 open: 30', [...new Set(f.lineSpeeds(env(nominal, true)).filter((_, i) => def.lines[i].medium === 'n2'))].join(', '), '30');
      const half = f.lineSpeeds(env({ ...nominal, FM_OX: 47 }, false));
      t.equal('ox lines at half ox flow: half speed', [...new Set(half.filter((_, i) => def.lines[i].medium === 'ox' && def.lines[i].points.length >= 2))].join(', '), '35');
      const valve = def.parts.find((p) => p.open)!;
      t.equal(`${valve.id} with FV-CMD = 1`, String(f.isOpen(valve.id, env(nominal, false))), 'true');
      t.equal(`${valve.id} with FV-CMD = 0`, String(f.isOpen(valve.id, env({ ...nominal, FV_CMD: 0 }, false))), 'false');
      t.equal('a part with no open formula', String(f.isOpen('tank-ox', env(nominal, false))), 'null');
      t.near('plume at nominal Pc', f.levelOf('plume', env(nominal, false))!, 1, 1e-12);
      t.near('plume at 62.5 psia: half', f.levelOf('plume', env({ ...nominal, PC: 62.5 }, false))!, 0.5, 1e-12);
      t.near('plume above nominal: capped at 1', f.levelOf('plume', env({ ...nominal, PC: 400 }, false))!, 1, 1e-12);
      t.near('plume at NaN Pc (channel missing): dark', f.levelOf('plume', env({ ...nominal, PC: Number.NaN }, false))!, 0, 1e-12);
      const solid = new SchematicFormulas(SOLID.spec.schematic!);
      const sEnv = (cmd: number) => formulaEnv(SOLID.spec, (id) => (id === 'IGN_CMD' ? cmd : id === 'PC' ? 780 : 0), () => null);
      const fire = SOLID.spec.schematic!.lines.findIndex((l) => l.medium === 'fire');
      t.equal('solid: igniter circuit still while IGN-CMD is low', solid.lineSpeeds(sEnv(0))[fire], 0);
      t.equal('solid: igniter circuit moves while IGN-CMD is high (dashed: 45)', solid.lineSpeeds(sEnv(1))[fire], 45);
    },
  ),
  test(
    'The inspector’s connections and channel lists come from the drawing’s lines and sensors',
    'Clicking a part lists what feeds it and what it feeds, by medium. Those lists are read off the spec’s lines (including connections that are not drawn, such as injector → chamber), with shapes folded into the part they belong to.',
    async (t) => {
      const def = BIPROP.spec.schematic!;
      const show = (l: ReturnType<typeof linksOf>['inputs']) => l.map((x) => `${x.part} (${x.media.join(', ')})`).join(', ') || 'none';
      t.equal('chamber inputs (not drawn: the injector face is the chamber head)', show(linksOf(def, 'chamber').inputs), 'injector (ox, fu)');
      t.equal('injector outputs: propellant to the chamber, its PINJ wires to the DAQ', show(linksOf(def, 'injector').outputs), 'chamber (ox, fu), daq (signal)');
      t.equal('tank-ox inputs', show(linksOf(def, 'tank-ox').inputs), 'reg-ox (he)');
      t.equal('the valve’s two poppets fold into the valve: its inputs', show(linksOf(def, 'valve').inputs), 'feed-ox (ox), feed-fu (fu), driver (power)');
      t.equal('channels the chamber inspector shows', inspectOf(def, 'chamber').join(', '), 'PC, TC_WALL, OF, CSTAR');
      t.equal('where a P-CELL redline shows', homeOf(def, 'P_CELL') ?? 'none', 'cell');
      t.equal('where an O/F redline shows (no bubble: the first part that lists it, as on the old drawing)', homeOf(def, 'OF') ?? 'none', 'chamber');
    },
  ),
  test(
    'A minimal XML reader that handles what draw.io writes',
    'HotFire reads draw.io files without a library, in the browser and in Node. It must decode entities (including &#10; line breaks inside labels), skip comments and the prolog, and refuse a broken file with a message rather than import half of it.',
    async (t) => {
      const doc = parseXml('<?xml version="1.0"?><!-- c --><a x="1 &amp; 2" y=\'&#10;z&#x41;\'><b/><c>t &lt; u<![CDATA[<raw>]]></c></a>');
      const a = doc.children[0];
      t.equal('root element', a.name, 'a');
      t.equal('attribute with &amp;', a.attrs.x, '1 & 2');
      t.equal('single-quoted attribute with &#10; and &#x41;', a.attrs.y, '\nzA');
      t.equal('children (self-closing and with text)', a.children.map((c) => c.name).join(','), 'b,c');
      t.equal('text with an entity and CDATA', a.children[1].text, 't < u<raw>');
      const fails = (src: string) => {
        try {
          parseXml(src);
          return 'parsed';
        } catch (e) {
          return (e as Error).message;
        }
      };
      t.isTrue('an unclosed element is refused', fails('<a><b></a>').includes('does not close'), fails('<a><b></a>'));
      t.isTrue('a truncated file is refused', fails('<a><b>').includes('unclosed'), fails('<a><b>'));
    },
  ),
  test(
    'A schematic goes out to draw.io and comes back unchanged, plain or compressed',
    'Export writes every spec field as draw.io properties, so a drawing can be edited in draw.io and imported again without losing sensors, formulas or inspector text. draw.io saves pages compressed by default (deflate + base64), so both forms must read back to the same schematic.',
    async (t) => {
      for (const set of [BIPROP, SOLID]) {
        const def = set.spec.schematic!;
        const xml = exportDrawio(def, set.spec.name, (id) => set.channels[set.index(id)].tag);
        const back = (await importDrawio(xml)).schematic;
        t.equal(`${set.spec.name}: plain round trip, first difference`, firstDiff(JSON.parse(canon(back)), JSON.parse(canon(def))) || 'none', 'none');
        const model = /<mxGraphModel[\s\S]*<\/mxGraphModel>/.exec(xml)![0];
        const packed = `<mxfile><diagram name="p1" id="a">${await compress(model)}</diagram></mxfile>`;
        const back2 = (await importDrawio(packed)).schematic;
        t.equal(`${set.spec.name}: compressed round trip`, canon(back2) === canon(def) ? 'identical' : firstDiff(JSON.parse(canon(back2)), JSON.parse(canon(def))), 'identical');
      }
      const shipped = (await importDrawio(solidDrawio)).schematic;
      t.equal('public/examples/solid-motor.drawio is the solid spec’s drawing', canon(shipped) === canon(SOLID.spec.schematic) ? 'identical' : firstDiff(JSON.parse(canon(shipped)), JSON.parse(canon(SOLID.spec.schematic))), 'identical');
    },
  ),
  test(
    'A diagram drawn in draw.io with no HotFire properties imports by its looks',
    'Someone may draw their stand in draw.io from scratch. Shapes become parts with a symbol guessed from their style, edges become lines between the parts they join with the medium nearest their colour (or a new one), an elbow edge keeps its elbow, a circle labelled with a channel tag becomes that sensor tapped into the part it is joined to, text becomes text, and shapes inside a group keep their place on the page.',
    async (t) => {
      const r = await importDrawio(HAND_DRAWN, { media: BIPROP.spec.schematic!.media, channels: BIPROP.channels.map((c) => ({ id: c.id, tag: c.tag })) });
      const d = r.schematic;
      t.equal('parts and symbols', d.parts.map((p) => `${p.id}:${p.symbol}`).join(', '), 'ox-mon-3:tank, part-v:valve, daq:box');
      const tank = d.parts[0];
      t.equal('a two-line label: label and sublabel', `${tank.label} / ${tank.sublabel}`, 'OX / MON-3');
      t.equal('moved so the drawing (with room for the PT-OX bubble at its top left) starts at (20, 20): the tank, from (100, 100)', `${tank.x}, ${tank.y}`, '93, 83');
      t.equal('a shape in a group keeps its page position (group at 500, 300 + 10, 20 inside it, then moved by −7, −17)', `${d.parts[2].x}, ${d.parts[2].y}`, '503, 303');
      t.equal('lines', d.lines.length, 2);
      const pipe = d.lines[0];
      t.equal('the blue edge joins tank → valve', `${pipe.from} → ${pipe.to}`, 'ox-mon-3 → part-v');
      t.equal('…in the oxidiser medium (nearest colour to #3399ee)', pipe.medium, 'ox');
      t.equal('…in right angles, as draw.io routes it: out of the tank’s right side, along, down into the valve’s top', JSON.stringify(pipe.points), '[[153,133],[313,133],[313,223]]');
      t.equal('the magenta dashed edge makes a new medium', `${d.lines[1].medium} (${d.media.find((m) => m.id === d.lines[1].medium)?.kind}, ${d.media.find((m) => m.id === d.lines[1].medium)?.style})`, 'line-ff00ff-dashed (electrical, dashed)');
      t.equal('…from the valve to open air', `${d.lines[1].from ?? '—'} → ${d.lines[1].to ?? '—'}`, 'part-v → —');
      t.equal('…a straight edge, leaving the valve’s right side', JSON.stringify(d.lines[1].points), '[[333,233],[413,233]]');
      t.equal('the circle “PT-OX” is sensor PT_OX on the tank it is joined to', `${d.sensors[0]?.sensor} on ${d.sensors[0]?.part}`, 'PT_OX on ox-mon-3');
      t.equal('…its edge is the tap, ending on the tank’s outline', JSON.stringify([d.sensors[0]?.x, d.sensors[0]?.y, d.sensors[0]?.tap]), '[40,40,[93,99.4]]');
      t.equal('text', JSON.stringify(d.texts), '[{"x":423,"y":237,"text":"to vent","size":"small","anchor":"start"}]');
      t.equal('only the media in use are kept', d.media.map((m) => m.id).join(', '), 'ox, line-ff00ff-dashed');
      t.equal('validation of the import', errorsOf(d).join('; ') || 'none', 'none');
      t.isTrue('the import explains its guesses', r.notes.some((n) => n.includes('sensor PT_OX')) && r.notes.some((n) => n.includes('line-ff00ff-dashed')), r.notes.join(' | '));
      t.equal('page names', r.pages.join(', '), 'Cold flow');
    },
  ),
]);
