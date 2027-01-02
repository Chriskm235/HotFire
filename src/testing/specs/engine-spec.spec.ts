import { suite, test, type TestTools } from '../harness';
import { BIPROP, CH, linearCal, quadraticCal, type Calibration } from '../../shared/channels';
import { ChannelSet } from '../../shared/spec/channel-set';
import { evaluate, parse, typeOf } from '../../shared/spec/expr';
import { parseBundle, serializeBundle, validateSpec } from '../../shared/spec/validate';
import type { EngineSpec } from '../../shared/spec/types';
import { BIPROP_JSON as bipropJson } from '../../shared/spec/examples';
import { SOLID_JSON as solidJson } from '../../shared/spec/examples';
import { CRYO_JSON as cryoJson } from '../../shared/spec/examples';
import { SourceHub } from '../../hotfire/ingest/hub';
import { Adapter } from '../../hotfire/ingest/adapter';
import { TelemetryEngine } from '../../hotfire/gpu/engine';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const SOLID = new ChannelSet(validateSpec(solidJson).spec!);

/** Deterministic uniform numbers in [lo, hi). */
function rng(seed: number) {
  return (lo: number, hi: number) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return lo + ((seed >>> 8) / 2 ** 24) * (hi - lo);
  };
}

/**
 * Compare the GPU's derived channels with ChannelSet.deriveReference (float64) on the same
 * float32 inputs: every sample of every derived channel within `rel` relative (or 1e-6 absolute near 0).
 */
async function checkDerived(t: TestTools, set: ChannelSet, rows: number[][], rel = 2e-6) {
  const rows32 = rows.map((r) => Array.from(Float32Array.from(r)));
  const sensors = set.sensors.map((c) => Float32Array.from(rows32, (r) => r[c.index]));
  const gpu = await t.gpu.derivedFor(set, sensors);
  const ref = rows32.map((r) => set.deriveReference(r));
  set.derived.forEach((c, k) => {
    const want = ref.map((r) => r[k]);
    const scale = Math.max(1, ...want.map(Math.abs));
    t.allNear(`${c.tag} on the GPU vs float64`, gpu[c.index], want, rel * scale);
  });
  return { gpu, ref };
}

/** The biprop's channel table as it was hard-coded before engine specs, for the equivalence check. */
const OLD_TABLE: Array<[tag: string, unit: string, group: string, cal: Calibration, lo: number, hi: number, minHalfSpan: number, decimals: number]> = [
  ['PC', 'psia', 'pressure', linearCal(0, 300), -Infinity, 160, 2, 1],
  ['PINJ-OX', 'psia', 'pressure', linearCal(0, 500), -Infinity, Infinity, 2, 1],
  ['PINJ-FU', 'psia', 'pressure', linearCal(0, 500), -Infinity, Infinity, 2, 1],
  ['PT-OX', 'psia', 'pressure', linearCal(0, 500), 200, 300, 2, 1],
  ['PT-FU', 'psia', 'pressure', linearCal(0, 500), 200, 300, 2, 1],
  ['FM-OX', 'g/s', 'flow', linearCal(-10, 200), -Infinity, Infinity, 1, 1],
  ['FM-FU', 'g/s', 'flow', linearCal(-10, 200), -Infinity, Infinity, 1, 1],
  ['LC-F', 'N', 'thrust', linearCal(-200, 1000), -Infinity, Infinity, 5, 1],
  ['TC-WALL', '°C', 'temperature', quadraticCal(-50, 1400), -Infinity, 1000, 2, 0],
  ['TC-THR', '°C', 'temperature', quadraticCal(-50, 1400), -Infinity, 1250, 2, 0],
  ['TC-OXF', '°C', 'temperature', linearCal(-50, 100), -Infinity, Infinity, 0.5, 2],
  ['TC-FUF', '°C', 'temperature', linearCal(-50, 100), -Infinity, Infinity, 0.5, 2],
  ['ACC-X', 'g', 'vibration', linearCal(-100, 100), -25, 25, 1, 2],
  ['ACC-Y', 'g', 'vibration', linearCal(-100, 100), -25, 25, 1, 2],
  ['P-CELL', 'torr', 'facility', linearCal(0, 50), -Infinity, 20, 0.5, 2],
  ['FV-CMD', '', 'facility', linearCal(0, 1), -Infinity, Infinity, 0.5, 0],
  ['O/F', '', 'derived', [0, 1, 0, 0], -Infinity, 2.1, 0.05, 3],
  ['ISP', 's', 'derived', [0, 1, 0, 0], -Infinity, Infinity, 5, 1],
  ['C*', 'm/s', 'derived', [0, 1, 0, 0], -Infinity, Infinity, 20, 0],
];

export const engineSpecSuite = suite('15 · Engine spec: any engine, from one bundle file', 'src/shared/spec/ (types, validate, expr, channel-set) · src/hotfire/gpu/kernels/derived.ts', [
  test(
    'The example biprop spec reproduces the old hard-coded channel table exactly: 19 channels, calibrations, redlines, chart scales',
    'The biprop was converted to the spec format to be the worked example. If any number moved, every earlier test, recording and Game Master fault would be checked against a different stand.',
    async (t) => {
      t.equal('channels', BIPROP.numCh, OLD_TABLE.length);
      t.equal('measured channels', BIPROP.numRaw, 16);
      let mismatches: string[] = [];
      OLD_TABLE.forEach(([tag, unit, group, cal, lo, hi, mhs, dec], ch) => {
        const c = BIPROP.channels[ch];
        const diff = [
          c.tag !== tag && `tag ${c.tag}`,
          c.unit !== unit && `unit ${c.unit}`,
          c.group !== group && `group ${c.group}`,
          c.cal.some((v, i) => Math.abs(v - cal[i]) > 1e-12 * Math.max(1, Math.abs(cal[i]))) && `cal [${c.cal}]`,
          c.limits.lo !== lo && `lo ${c.limits.lo}`,
          c.limits.hi !== hi && `hi ${c.limits.hi}`,
          c.minHalfSpan !== mhs && `minHalfSpan ${c.minHalfSpan}`,
          c.decimals !== dec && `decimals ${c.decimals}`,
        ].filter(Boolean);
        if (diff.length) mismatches.push(`${tag}: ${diff.join(', ')}`);
      });
      t.equal('channels that differ from the old table', mismatches.join('; ') || 'none', 'none');
      mismatches = [];
      const ids: Record<string, string> = { PC: 'PC', PTANK_OX: 'PT_OX', MDOT_OX: 'FM_OX', MDOT_FU: 'FM_FU', THRUST: 'LC_F', VALVE: 'FV_CMD', ACC_X: 'ACC_X', OF: 'OF', ISP: 'ISP', CSTAR: 'CSTAR' };
      for (const [k, id] of Object.entries(ids)) if (BIPROP.index(id) !== CH[k as keyof typeof CH]) mismatches.push(k);
      t.equal('CH constants that point at a different channel id', mismatches.join(', ') || 'none', 'none');
      t.equal('firing command role', BIPROP.firingCommand, CH.VALVE);
      t.equal('spectrum role', BIPROP.spectrum, CH.ACC_X);
    },
  ),

  test(
    'Both example specs pass every check; a broken spec is refused with a message naming the field at fault',
    'An imported bundle can come from anywhere. A bad one must be refused whole, with a message a test engineer can act on, never half-loaded into the GPU pipeline.',
    async (t) => {
      t.equal('biprop example: problems', validateSpec(bipropJson).errors.join(' | ') || 'none', 'none');
      t.equal('solid motor example: problems', validateSpec(solidJson).errors.join(' | ') || 'none', 'none');
      const cases: Array<[string, (s: EngineSpec) => void, string]> = [
        ['wrong format tag', (s) => ((s as { format: string }).format = 'something-else'), 'format'],
        ['newer version', (s) => (s.version = 99), 'version'],
        ['sensor id with a dash', (s) => (s.sensors[3].id = 'PT-OX'), 'sensors[3]'],
        ['two sensors with one id', (s) => (s.sensors[1].id = 'PC'), 'PC'],
        ['range with lo above hi', (s) => (s.sensors[0].range = { lo: 300, hi: 0 }), 'range'],
        ['group that does not exist', (s) => (s.sensors[0].group = 'nowhere'), 'nowhere'],
        ['formula naming an unknown id', (s) => (s.derived[0].expression = 'FM_OX / FUEL'), 'FUEL'],
        ['formula with a syntax error', (s) => (s.derived[0].expression = 'FM_OX / '), 'derived[0]'],
        ['formula using a later derived channel', (s) => (s.derived[0].expression = 'ISP * 2'), 'ISP'],
        ['condition that is a number, not true/false', (s) => (s.derived[0].when = 'FM_OX + 1'), 'when'],
        ['formula that is true/false, not a number', (s) => (s.derived[0].expression = 'FM_OX > 1'), 'derived[0]'],
        ['spectrum role on a derived channel', (s) => (s.roles.spectrum = 'ISP'), 'spectrum'],
        ['headline id that does not exist', (s) => (s.headline = ['PC', 'NOPE']), 'NOPE'],
      ];
      for (const [what, mutate, mentions] of cases) {
        const s = clone(bipropJson) as unknown as EngineSpec;
        mutate(s);
        const c = validateSpec(s);
        const hit = c.errors.find((e) => e.includes(mentions));
        t.isTrue(`${what}: refused, message mentions "${mentions}"`, c.spec === null && !!hit, c.errors.length > 1 && hit ? `${hit} (and ${c.errors.length - 1} more)` : c.errors.join(' | ') || 'accepted');
      }
      const tooMany = clone(bipropJson) as unknown as EngineSpec;
      for (let i = 0; i < 60; i++) tooMany.sensors.push({ ...tooMany.sensors[0], id: `X${i}`, tag: `X${i}`, aliases: [] });
      const c = validateSpec(tooMany);
      t.isTrue('79 channels (over the 64 the GPU layout allows): refused', c.spec === null && c.errors.some((e) => e.includes('64')), c.errors.join(' | ') || 'accepted');
    },
  ),

  test(
    'Formulas: Lua operator precedence and semantics, evaluated in float64; unsupported syntax is refused',
    'Derived channels are written as Lua expressions, so a formula must mean what it means in Lua: ^ binds tighter than unary minus and is right-associative, % is floored, and/or/not are the logic words.',
    async (t) => {
      const env = (id: string) => ({ a: 3, b: -7, c: 2 })[id]!;
      const cases: Array<[string, number | boolean]> = [
        ['1 + 2 * 3 ^ 2', 19],
        ['2 ^ 3 ^ 2', 512],
        ['-2 ^ 2', -4],
        ['(1 + 2) * 3', 9],
        ['b % a', 2],
        ['7 % -3', -2],
        ['a / c', 1.5],
        ['math.max(a, b, c) + math.min(a, c)', 5],
        ['math.sqrt(16) + math.abs(b)', 11],
        ['math.floor(-2.5) + math.ceil(2.1)', 0],
        ['a > c and b < 0', true],
        ['not (a == 3) or c ~= 2', false],
        ['1e3 * 2.5e-1', 250],
        ['a / (c - c)', 0],
        ['a % 0', 0],
      ];
      for (const [src, want] of cases) {
        const n = parse(src);
        const got = evaluate(n, env);
        if (typeof want === 'boolean') t.equal(`${src}`, String(got), String(want));
        else t.near(`${src}`, got as number, want, 1e-12);
        t.equal(`${src}: type`, typeOf(n), typeof want === 'boolean' ? 'boolean' : 'number');
      }
      t.near('math.pi', evaluate(parse('math.pi'), env) as number, Math.PI, 0);
      for (const bad of ['a &&& b', 'a -- a comment', 'a | b', '!a', 'a +', 'math.tan(a)', '(a']) {
        let msg = 'accepted';
        try {
          parse(bad);
        } catch (e) {
          msg = (e as Error).message;
        }
        t.isTrue(`"${bad}" is refused`, msg !== 'accepted', msg);
      }
    },
  ),

  test(
    'Biprop: the shader generated from the spec gives O/F, Isp and c* equal to the float64 reference, firing and off',
    'The derived shader is no longer hand-written: it is compiled from the spec\'s formulas. This checks the compiler against an independent float64 evaluation of the same formulas, including the "only where" condition that zeroes ratios of noise between pulses.',
    async (t) => {
      const r = rng(15);
      const rows = Array.from({ length: 2048 }, (_, i) => {
        const row = new Array(BIPROP.numRaw).fill(0);
        const off = i % 4 === 0;
        row[CH.PC] = off ? r(0, 2) : r(80, 150);
        row[CH.THRUST] = off ? r(-1, 1) : r(300, 600);
        row[CH.MDOT_OX] = off ? r(-0.5, 12) : r(60, 120);
        row[CH.MDOT_FU] = off ? r(-0.5, 12) : r(35, 75);
        return row;
      });
      const { gpu } = await checkDerived(t, BIPROP, rows);
      const zeroOff = rows.every((row, i) => (row[CH.MDOT_OX] >= 10 && row[CH.MDOT_FU] >= 10) || (gpu[CH.OF][i] === 0 && gpu[CH.ISP][i] === 0 && gpu[CH.CSTAR][i] === 0));
      t.isTrue('below 10 g/s on either side: all three are exactly 0', zeroOff, zeroOff ? 'all zero' : 'a non-zero value');
    },
  ),

  test(
    'Solid motor: the generated shader derives the thrust coefficient Cf = F / ((Pc − Pa)·At) and thrust in lbf',
    'The second example has no propellant flow, so no O/F or Isp: it shows a spec deriving different quantities. 2601 N at 780 psia and sea level through a 3.4 cm² throat is Cf = 1.450.',
    async (t) => {
      const pc = SOLID.index('PC');
      const f = SOLID.index('LC_F');
      const pa = SOLID.index('P_AMB');
      const row = new Array(SOLID.numRaw).fill(0);
      row[pc] = 780;
      row[f] = 2601;
      row[pa] = 101.325;
      const [g] = await t.gpu.derivedFor(SOLID, row.map((v) => [v])).then((out) => [out]);
      const cfWant = 2601 / ((780 - 101.325 * 0.1450377377) * 6894.757293168 * 0.00034);
      t.relNear('Cf at 780 psia, 2601 N', g[SOLID.index('CF')][0], cfWant, 1e-5);
      t.near('Cf is the nominal 1.45', cfWant, 1.45, 0.005);
      t.relNear('thrust in lbf', g[SOLID.index('F_LBF')][0], 2601 * 0.2248089431, 1e-6);
      const r = rng(98);
      const rows = Array.from({ length: 1024 }, () => {
        const v = new Array(SOLID.numRaw).fill(0);
        v[pc] = r(0, 1100);
        v[f] = r(-20, 4000);
        v[pa] = r(95, 103);
        return v;
      });
      await checkDerived(t, SOLID, rows);
    },
  ),

  test(
    'A user-written formula with every operator and function compiles to WGSL and matches float64, including a chain of derived channels',
    'Engineers will write their own formulas. Every operator the formula language has must compile to the same arithmetic on the GPU, and a derived channel must be able to build on an earlier one.',
    async (t) => {
      const spec = clone(solidJson) as unknown as EngineSpec;
      spec.derived = [
        { id: 'D1', name: 'Powers and modulo', unit: '', group: 'performance', expression: 'PC ^ 2 / 1000 + (LC_F % 7) - 2 ^ 3 ^ 0.5 + -PC ^ 2 / 1e4' },
        { id: 'D2', name: 'Functions', unit: '', group: 'performance', expression: 'math.sqrt(math.abs(LC_F)) + math.exp(-PC / 500) + math.log(P_AMB) + math.floor(PC / 3) - math.ceil(LC_F / 9) + math.max(PC, LC_F, 50) - math.min(PC, 10) + math.pi' },
        { id: 'D3', name: 'Chain', unit: '', group: 'performance', expression: 'D1 * 0.5 + D2 / 3', when: '(PC > 100 and not (LC_F < 0)) or P_AMB >= 102' },
        { id: 'D4', name: 'Division by zero is 0', unit: '', group: 'performance', expression: 'LC_F / (PC - PC)' },
      ];
      spec.headline = ['PC'];
      delete spec.schematic; // its drawing shows the Cf and F (lbf) channels replaced here
      delete spec.failures; // and its failure library reads Cf
      const c = validateSpec(spec);
      t.equal('the spec passes the checks', c.errors.join(' | ') || 'none', 'none');
      if (!c.spec) return;
      const set = new ChannelSet(c.spec);
      const r = rng(7);
      const rows = Array.from({ length: 1024 }, () => {
        const v = new Array(set.numRaw).fill(0);
        v[set.index('PC')] = r(1, 1000);
        v[set.index('LC_F')] = r(-300, 4000);
        v[set.index('P_AMB')] = r(95, 105);
        return v;
      });
      const { gpu } = await checkDerived(t, set, rows, 1e-5);
      t.isTrue('a division by zero is exactly 0 on every sample', gpu[set.index('D4')].every((v) => v === 0), 'checked every sample');
    },
  ),

  test(
    'A bundle file round-trips: export, then import, gives the same spec and the same channels',
    'The bundle is how a spec moves between test stands. Exporting and importing it must not change a single field.',
    async (t) => {
      for (const json of [bipropJson, solidJson, cryoJson]) {
        const spec = validateSpec(json).spec!;
        const text = serializeBundle(spec);
        const back = parseBundle(text);
        t.equal(`${spec.id}: problems on import`, back.errors.join(' | ') || 'none', 'none');
        t.equal(`${spec.id}: re-exported text is identical`, serializeBundle(back.spec!) === text ? 'identical' : 'differs', 'identical');
        const a = new ChannelSet(spec);
        const b = new ChannelSet(back.spec!);
        t.equal(`${spec.id}: derived shader is identical`, a.derivedWgsl() === b.derivedWgsl() ? 'identical' : 'differs', 'identical');
      }
      t.isTrue('a file that is not JSON is refused', parseBundle('{ not json').spec === null, parseBundle('{ not json').errors[0]);
    },
  ),

  test(
    'Solid motor end to end: CSV (columns in any order, by alias) → hub → GPU engine; window means equal a float64 reference',
    'The whole pipeline (column matching, calibration, the generated derived shader, the window statistics) must work for an engine that is not the biprop, sized from its spec.',
    async (t) => {
      const fs = 1000;
      const n = 2000;
      const r = rng(4);
      const cols = ['P_AMB', 'time', 'LC_F', 'TC_NOZ', 'chamber pressure', 'IGN_CMD']; // 'chamber pressure' is PC by its name
      const rows: number[][] = [];
      for (let i = 0; i < n; i++) {
        const firing = i >= 500;
        rows.push([101.3 + r(-0.05, 0.05), i / fs, firing ? 2600 + r(-80, 80) : r(-3, 3), 22 + i * 0.1, firing ? 780 + r(-20, 20) : 14.7 + r(-0.3, 0.3), firing ? 1 : 0]);
      }
      const text = [cols.join(','), ...rows.map((v) => v.map((x) => +x.toFixed(4)).join(','))].join('\n');
      const hub = new SourceHub(() => 0, SOLID);
      const a = new Adapter(hub, 'test', {}, 'test');
      a.receive(text);
      a.finish();
      const s = hub.active;
      t.equal('sample rate from the time column', s?.meta.sampleRate ?? null, fs);
      t.equal('matched sensors', s?.plan.matched.length ?? 0, 5);
      t.equal('PC found by its name', s ? s.plan.columnOf[SOLID.index('PC')] : -1, 4);
      const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: fs, capacity: 1 << 12, maxChunk: n, fftSize: 1024, channels: SOLID });
      const staging = new Float32Array(SOLID.numRaw * n);
      const got = hub.queue.take(n, staging);
      t.equal('samples queued', got.count, n);
      let enc = t.gpu.device.createCommandEncoder();
      engine.ingest(enc, staging.subarray(0, SOLID.numRaw * got.count), got.count, got.units);
      t.gpu.ctx.submit(enc);
      enc = t.gpu.device.createCommandEncoder();
      engine.analyze(enc, 1000, 50, 64);
      t.gpu.ctx.submit(enc);
      await engine.afterSubmit();
      const w = engine.latest!.window;
      // float64 reference over the last 1000 samples, from the same float32 values the GPU holds
      const last = rows.slice(n - 1000).map((v) => {
        const sensors = new Array(SOLID.numRaw).fill(0);
        sensors[SOLID.index('P_AMB')] = Math.fround(+v[0].toFixed(4));
        sensors[SOLID.index('LC_F')] = Math.fround(+v[2].toFixed(4));
        sensors[SOLID.index('TC_NOZ')] = Math.fround(+v[3].toFixed(4));
        sensors[SOLID.index('PC')] = Math.fround(+v[4].toFixed(4));
        sensors[SOLID.index('IGN_CMD')] = v[5];
        return [...sensors, ...SOLID.deriveReference(sensors)];
      });
      const mean = (ch: number) => last.reduce((acc, v) => acc + v[ch], 0) / last.length;
      for (const id of ['PC', 'LC_F', 'TC_NOZ', 'P_AMB', 'CF', 'F_LBF']) {
        const ch = SOLID.index(id);
        t.relNear(`${id} window mean`, w[ch].mean, mean(ch), 1e-5);
      }
      t.equal('channels the engine reduced', w.length, SOLID.numCh);
      t.note(`Cf over the firing window: ${w[SOLID.index('CF')].mean.toFixed(4)} (nominal 1.45).`);
    },
  ),
]);
