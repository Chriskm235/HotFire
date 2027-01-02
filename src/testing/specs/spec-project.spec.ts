/**
 * Suite 22: the engine spec as a project of plain-text files, for git.
 *
 * A spec is kept as a folder: the engine in hotfire.json, the channels, the schematic, one file per
 * failure mode and per rule, the simulation, and every script in a Lua project under lua/. It must
 * read back to exactly the spec it was written from; the same spec must always give the same
 * files; a change to one part must change only that part's file; and a project edited by hand (a
 * rule added, a file broken) must read as far as it can and say what is wrong, by file. The
 * examples HotFire ships are kept this way, and kept exactly as the writer writes them.
 */
import { suite, test } from '../harness';
import { canonicalJson, isGenerated, specFromFiles, specToFiles, type ProjectFile } from '../../shared/spec/project';
import { exampleFiles, BIPROP_JSON, SOLID_JSON, CRYO_JSON } from '../../shared/spec/examples';
import { parseBundle, serializeBundle, validateSpec } from '../../shared/spec/validate';
import { projectFiles } from '../../hotfire/library/script-project';
import { projectStatus } from '../../hotfire/library/spec-project-panel';
import type { EngineSpec } from '../../shared/spec/types';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const same = (a: unknown, b: unknown) => (canonicalJson(a) === canonicalJson(b) ? 'same' : 'differs');
/** The paths whose text differs between two sets of files (or that only one has). */
function changed(a: ProjectFile[], b: ProjectFile[]): string {
  const ma = new Map(a.map((f) => [f.path, f.text]));
  const mb = new Map(b.map((f) => [f.path, f.text]));
  return [...new Set([...ma.keys(), ...mb.keys()])].filter((p) => ma.get(p) !== mb.get(p)).sort().join(', ') || 'none';
}
const EXAMPLES: Array<[string, EngineSpec]> = [
  ['biprop-100lbf', BIPROP_JSON],
  ['solid-motor', SOLID_JSON],
  ['expander-25kn', CRYO_JSON],
];

export const specProjectSuite = suite('22 · The engine spec as a project of files', 'src/shared/spec/project.ts, examples.ts, examples/<name>/; src/hotfire/library/spec-project-panel.ts', [
  test(
    'A spec leaves as a folder of plain-text files and comes back exactly as it was',
    "Every part has its own file: the engine, the channels, the schematic, one file per failure mode and per rule, the simulation, and one .lua file per script in lua/. Read back, the files give the same spec, key for key and script for script (a script's last newline included). Every file is UTF-8 text that ends with a newline, and every .json file parses.",
    async (t) => {
      for (const [name, spec] of EXAMPLES) {
        const files = specToFiles(spec);
        const back = specFromFiles(files);
        t.equal(`${name}: read back, problems`, back.errors.join(' | ') || 'none', 'none');
        t.equal(`${name}: the same spec`, same(back.spec, spec), 'same');
        t.equal(`${name}: it passes the checks`, validateSpec(back.spec).errors.join(' | ') || 'none', 'none');
        t.equal(`${name}: every file ends with a newline`, files.filter((f) => !f.text.endsWith('\n')).map((f) => f.path).join(', ') || 'all', 'all');
        t.equal(`${name}: every .json file parses`, files.filter((f) => f.path.endsWith('.json')).filter((f) => { try { JSON.parse(f.text); return false; } catch { return true; } }).map((f) => f.path).join(', ') || 'all', 'all');
        t.equal(`${name}: no tabs, no carriage returns`, files.filter((f) => /[\t\r]/.test(f.text) && f.path.endsWith('.json')).map((f) => f.path).join(', ') || 'none', 'none');
        t.note(`${name}: ${files.length} files: ${files.filter((f) => f.path.endsWith('.json')).length} JSON, ${files.filter((f) => f.path.endsWith('.lua')).length} Lua; the longest is ${Math.max(...files.map((f) => f.text.split('\n').length))} lines`);
      }
      const spec = BIPROP_JSON;
      const paths = specToFiles(spec).map((f) => f.path);
      t.equal('the biprop: one file per failure mode', paths.filter((p) => /^failures\/modes\/[^/]+\.json$/.test(p)).length, spec.failures!.modes.length);
      t.equal('… and per rule', paths.filter((p) => /^failures\/rules\/[^/]+\.json$/.test(p)).length, spec.failures!.rules.length);
      t.equal('… five rules called noisy:{ch} (one per set of channels): five files', paths.filter((p) => /^failures\/rules\/noisy_ch(-\d)?\.json$/.test(p)).join(' '), 'failures/rules/noisy_ch-2.json failures/rules/noisy_ch-3.json failures/rules/noisy_ch-4.json failures/rules/noisy_ch-5.json failures/rules/noisy_ch.json');
      t.equal('… a rule file holds no Lua (its check is in lua/)', specToFiles(spec).find((f) => f.path === 'failures/rules/pc-low.json')!.text.includes('"check"') ? 'has a check' : 'no check', 'no check');
      t.equal('… its check', String(paths.includes('lua/rules/pc-low/check.lua')), 'true');
      t.equal('the single-file bundle still reads, to the same spec', same(parseBundle(serializeBundle(spec)).spec, spec), 'same');
    },
  ),
  test(
    'The examples HotFire ships are kept as projects, exactly as the writer writes them',
    'src/shared/spec/examples/<name>/ holds each example as its project. HotFire reads the built-in examples from those folders. Written again from what they read to, they give the same files, byte for byte, so the folders are always in the form a user would get from Export, and a change to the writer shows up here.',
    async (t) => {
      for (const [name, spec] of EXAMPLES) {
        const shipped = exampleFiles(name);
        t.isTrue(`${name}: the folder has its files`, shipped.length > 10, `${shipped.length} files`);
        t.equal(`${name}: written again, the files that differ`, changed(shipped, specToFiles(spec)), 'none');
      }
    },
  ),
  test(
    'A change to one part of the spec changes only that part’s file',
    'So a commit shows what was edited and two people editing different rules never conflict: a rule’s check is its own .lua file, a sensor’s unit is in channels/sensors.json, and a new rule is a new file (with its place in the order in failures/failures.json).',
    async (t) => {
      const base = clone(BIPROP_JSON);
      const before = specToFiles(base);
      const a = clone(base);
      a.failures!.rules.find((r) => r.id === 'pc-low')!.check = 'return 0';
      t.equal('a check edited', changed(before, specToFiles(a)), 'lua/rules/pc-low/check.lua');
      const b = clone(base);
      b.sensors[0].unit = 'bar';
      t.equal('a sensor’s unit', changed(before, specToFiles(b)), 'channels/sensors.json');
      const c = clone(base);
      c.schematic!.parts[0].caption = 'changed';
      t.equal('a part of the drawing', changed(before, specToFiles(c)), 'schematic/parts.json');
      const d = clone(base);
      d.failures!.rules.push({ id: 'new-rule', title: 'New rule', channels: ['PC'], check: 'return 0', candidates: [{ mode: 'leak', because: 'it leaks', test: 'return nil' }] });
      t.equal('a rule added', changed(before, specToFiles(d)), 'failures/failures.json, failures/rules/new-rule.json, lua/rules/new-rule/check.lua, lua/rules/new-rule/tests/leak.lua');
      const e = clone(base);
      e.simulation!.phases[0].seconds += 1;
      t.equal('a phase of the test sequence', changed(before, specToFiles(e)), 'simulation/simulation.json');
      const f = clone(base);
      f.failures!.modes[0].summary = 'changed';
      t.equal('a failure mode', changed(before, specToFiles(f)), `failures/modes/${base.failures!.modes[0].id}.json`);
    },
  ),
  test(
    'A project edited by hand reads as far as it can, and says what is wrong by file',
    'A zip of the folder (everything under one folder), Windows line endings, a rule file added without listing it, a module added under lua/modules/, and files that are no part of a project (a LICENSE) all read. A listed rule with no file, a missing check, a broken JSON file or a file that is not a project each give a message naming the file.',
    async (t) => {
      const files = specToFiles(SOLID_JSON);
      const zipped = files.map((f) => ({ path: `solid-motor/${f.path}`, text: f.text.replace(/\n/g, '\r\n') }));
      zipped.push({ path: 'solid-motor/LICENSE', text: 'MIT\n' });
      const r = specFromFiles(zipped);
      t.equal('a zip of the folder, CRLF: problems', r.errors.join(' | ') || 'none', 'none');
      t.equal('… the folder it was in', r.root, 'solid-motor/');
      t.equal('… the same spec', same(r.spec, SOLID_JSON), 'same');
      t.equal('… a LICENSE is no part of it', r.ignored.join(', '), 'LICENSE');
      const rule = { id: 'by-hand', title: 'Added by hand', channels: ['PC'], candidates: [{ mode: SOLID_JSON.failures!.modes[0].id, because: 'a test' }] };
      const added = [...files, { path: 'failures/rules/by-hand.json', text: JSON.stringify(rule) }, { path: 'lua/rules/by-hand/check.lua', text: 'return 0\n' }, { path: 'lua/modules/util/extra.lua', text: 'return {}\n' }];
      const ra = specFromFiles(added);
      t.equal('a rule file not in the list: problems', ra.errors.join(' | ') || 'none', 'none');
      t.equal('… it comes last', ra.spec!.failures!.rules.at(-1)!.id, 'by-hand');
      t.equal('… with its check', ra.spec!.failures!.rules.at(-1)!.check, 'return 0');
      t.equal('… a module added by its file', ra.spec!.lua?.modules.map((m) => m.name).join(', ') ?? 'none', 'util.extra');
      t.equal('… and it all passes the checks', validateSpec(ra.spec).errors.join(' | ') || 'none', 'none');
      const gone = files.filter((f) => f.path !== 'failures/rules/rail_ch.json' && f.path !== 'lua/rules/frozen_ch/check.lua');
      t.equal('a listed rule with no file, and a check missing', specFromFiles(gone).errors.join(' | '), 'failures/failures.json lists the rule "rail_ch", but there is no failures/rules/rail_ch.json | lua/rules/frozen_ch/check.lua is missing (the check of the rule frozen:{ch})');
      const broken = files.map((f) => (f.path === 'channels/sensors.json' ? { ...f, text: f.text.replace('"id"', 'id') } : f));
      t.isTrue('broken JSON names its file', /^channels\/sensors\.json is not valid JSON/.test(specFromFiles(broken).errors.join(' | ')), specFromFiles(broken).errors.join(' | '));
      t.equal('not a project', specFromFiles([{ path: 'hotfire.json', text: '{"format":"something-else"}' }]).errors.join(' | '), 'hotfire.json is not a HotFire engine project (its format is "something-else", not "hotfire-engine-project")');
      t.equal('no hotfire.json', specFromFiles([{ path: 'a.lua', text: '' }]).errors.join(' | '), 'hotfire.json is missing');
    },
  ),
  test(
    'Kept in a GitHub folder, the project’s own files are compared; the editor configs and a README are HotFire’s',
    "What the sync compares: the project's files, and nothing else in the repository (a LICENSE, CI). The editor configs under lua/ are written from the spec, so a difference there is always this side's to push, never GitHub's to pull. A README is written only where the folder has none: one already on GitHub, perhaps written by hand, is left alone. A pull takes GitHub's files in place of these and reads the whole project again.",
    async (t) => {
      const here = { 'hotfire.json': 'a', 'channels/sensors.json': 'b', 'lua/.luacheckrc': 'c', 'README.md': 'r1', 'lua/rules/x/check.lua': 'd' };
      const base = { commit: 'c1', files: { 'hotfire.json': 'a', 'channels/sensors.json': 'b', 'lua/.luacheckrc': 'c', 'lua/rules/x/check.lua': 'd' } };
      const there = { 'hotfire.json': 'a', 'channels/sensors.json': 'B', 'lua/.luacheckrc': 'C', 'README.md': 'r2', 'lua/rules/x/check.lua': 'd', LICENSE: 'l', '.github/workflows/ci.yml': 'w' };
      const show = (list: ReturnType<typeof projectStatus>) => list.map((x) => `${x.path}:${x.status}`).join(' ') || 'none';
      t.equal('changed on GitHub: a sensor (pull it); an editor config (ours); a README there (left alone)', show(projectStatus(here, there, base)), 'channels/sensors.json:remote lua/.luacheckrc:local');
      t.equal('a README GitHub does not have is pushed', show(projectStatus(here, Object.fromEntries(Object.entries(there).filter(([p]) => p !== 'README.md')), base).filter((x) => x.path === 'README.md')), 'README.md:local');
      t.equal('generated files', ['README.md', 'lua/README.md', 'lua/.luarc.json', 'lua/.luacheckrc', 'lua/types/hotfire.lua', 'lua/library.lua', 'hotfire.json'].filter(isGenerated).join(' '), 'README.md lua/README.md lua/.luarc.json lua/.luacheckrc lua/types/hotfire.lua');
      // a pull: this side's files with GitHub's version of one swapped in, read again
      const mine = projectFiles(BIPROP_JSON);
      const theirs = clone(BIPROP_JSON);
      theirs.failures!.rules.find((r) => r.id === 'pc-low')!.title = 'Changed on GitHub';
      const theirFile = specToFiles(theirs).find((f) => f.path === 'failures/rules/pc-low.json')!;
      const merged = mine.map((f) => (f.path === theirFile.path ? theirFile : f));
      const pulled = specFromFiles(merged);
      t.equal('a pulled rule file: problems', pulled.errors.join(' | ') || 'none', 'none');
      t.equal('… the spec has GitHub’s change and nothing else', same(pulled.spec, theirs), 'same');
    },
  ),
]);
