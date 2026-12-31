/**
 * Suite 20: Lua modules, the scripts as a project of files, and GitHub.
 *
 * A spec can carry Lua modules (lua.modules) that its scripts load with require: they must be
 * checked like any script, loaded on the side they are for and no other, and imported from files
 * or GitHub at a pinned commit. Every script can leave as a zip of files for an external editor and
 * come back without anything else in the spec changing; and the same files can be kept in a GitHub
 * repository, compared file by file, pulled and pushed.
 */
import { suite, test } from '../harness';
import { luaSyntaxError, scriptsOf } from '../../hotfire/library/scripts-panel';
import { complete, contextOf, unknownModules } from '../../hotfire/library/lua-api';
import { lintScript } from '../../hotfire/library/luacheck';
import { addModules, isLibraryFile, licenseIn, moduleNameFromPath, modulesFromFiles, modulesFromUrl, renameModule } from '../../hotfire/library/lua-import';
import { GitHub, gitBlobSha, parseGitHubUrl, toBase64 } from '../../hotfire/library/github';
import { crc32, makeZip, readZip } from '../../hotfire/library/zip';
import { applyProject, projectFiles, safeName, scriptFiles } from '../../hotfire/library/script-project';
import { lineDiff, nextBase, syncStatus, withAgreed } from '../../hotfire/library/git-sync';
import { checkFailures } from '../../hotfire/detect/lua-host';
import { checkSimulation } from '../../gamemaster/sim/spec-sim';
import { checkModules } from '../../shared/spec/lua-modules';
import { ChannelSet } from '../../shared/spec/channel-set';
import type { EngineSpec } from '../../shared/spec/types';
import { validateSpec } from '../../shared/spec/validate';
import bipropJson from '../../shared/spec/examples/biprop-100lbf.hotfire.json';

const fresh = (): EngineSpec => JSON.parse(JSON.stringify(bipropJson)) as EngineSpec;
const problems = (spec: EngineSpec) => validateSpec(spec).errors.join(' | ') || 'none';
const STATS = "-- stats: small helpers\nlocal M = {}\nfunction M.twice(x) return 2 * x end\nreturn M";
const get = (spec: EngineSpec, path: string) => path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], spec);

/** A stand-in for api.github.com: each "METHOD /path" answers with JSON (or a status), and every request is kept. */
function fakeGitHub(routes: Record<string, unknown>) {
  const calls: Array<{ url: string; method: string; auth: string; body?: Record<string, unknown> }> = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    const method = init?.method ?? 'GET';
    calls.push({ url, method, auth: h.Authorization ?? '', body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
    const r = routes[`${method} ${url.replace('https://api.github.com', '')}`];
    if (r === undefined) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    if (typeof r === 'object' && r !== null && 'status' in r && 'message' in r) return new Response(JSON.stringify({ message: (r as { message: string }).message }), { status: (r as { status: number }).status });
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchFn, calls };
}

export const luaProjectSuite = suite('20 · Lua modules, project files and GitHub', 'src/hotfire/library/lua-import.ts, script-project.ts, zip.ts, github.ts, git-sync.ts; src/shared/spec/lua-modules.ts', [
  test(
    'A module is checked like any script, and loaded only on the side it is for',
    "A script loads a module with require. The detector and the Game Master each put the spec's modules for their side in package.preload before any script runs, so the shared library and the model can require one at their top. A module for the other side must not be found, and one that does not compile must be named by its place, as every other script is.",
    async (t) => {
      const spec = fresh();
      spec.lua = { modules: [{ name: 'util.stats', code: STATS }] };
      spec.failures!.library = `local st = require 'util.stats'\nassert(st.twice(2) == 4, 'twice')\n${spec.failures!.library}`;
      spec.simulation!.model = `local st = require('util.stats')\nassert(st.twice(3) == 6, 'twice')\n${spec.simulation!.model}`;
      t.equal('spec problems', problems(spec), 'none');
      const v = () => validateSpec(spec).spec!;
      t.equal('the detector: the library requires it at its top', (await checkFailures(new ChannelSet(v()), v().failures!)).join(' | ') || 'none', 'none');
      t.equal('the Game Master: the model requires it at its top', (await checkSimulation(v())).join(' | ') || 'none', 'none');
      spec.lua.modules[0].side = 'simulation';
      const det = (await checkFailures(new ChannelSet(v()), v().failures!)).join(' | ');
      t.equal("loaded for the Game Master only: the detector's require fails", det.replace(/\s+/g, ' '), "failures.library:1: module 'util.stats' not found: no field package.preload['util.stats']");
      t.equal('… and the Game Master still has it', (await checkSimulation(v())).join(' | ') || 'none', 'none');
      spec.lua.modules[0].side = 'detector';
      const sim = (await checkSimulation(v())).join(' | ');
      t.equal('loaded for the detector only: the model fails', sim.replace(/\s+/g, ' '), "simulation.model:1: module 'util.stats' not found: no field package.preload['util.stats']");
      delete spec.lua.modules[0].side;
      spec.lua.modules[0].code = 'local M = {\nreturn M';
      t.equal('a module that does not compile, named by its place', (await checkModules(v())).join(' | '), "lua.modules[0] (util.stats):2: unexpected symbol near 'return'");
      const bad = fresh();
      bad.lua = {
        modules: [
          { name: 'ok.name', code: '' },
          { name: 'bad name', code: '' },
          { name: 'string', code: '' },
          { name: 'ok.name', code: '' },
          { name: 'x', code: '', side: 'both-ways' as 'both' },
        ],
      };
      t.equal(
        'a bad name, a name of one of Lua\'s own libraries, a duplicate and a bad side',
        problems(bad),
        [
          'lua.modules[1] (bad name): name must be Lua names joined by dots, as require names it: "json", "pl.utils"',
          'lua.modules[2] (string): "string" is one of Lua\'s own libraries',
          'lua.modules[3] (ok.name): duplicate module name "ok.name"',
          'lua.modules[4] (x): side must be "both", "detector" or "simulation"',
        ].join(' | '),
      );
    },
  ),
  test(
    'The editor knows the modules: require completes their names and marks one the spec does not have',
    "A require of a module that is not in the spec, or that is loaded only for the other side, fails when the script runs: the editor must say so where it is typed. Lua's own libraries need no module. Renaming a module rewrites every require of it, and nothing else.",
    async (t) => {
      const spec = fresh();
      spec.lua = { modules: [{ name: 'util.stats', code: STATS }, { name: 'gm.noise', code: 'return {}', side: 'simulation' }] };
      const check = contextOf(spec, 'failures.rules.0.check');
      const warn = (src: string) => unknownModules(src, check).map((d) => `${d.message} @ "${src.slice(d.from, d.to)}"`).join('; ') || 'none';
      t.equal('a module the spec has, and Lua\'s own', warn("local s = require 'util.stats'\nlocal str = require('string')\nreturn 0"), 'none');
      t.equal('a module it does not have', warn("local s = require 'util.stat'\nreturn 0"), 'no module "util.stat" in this spec @ "util.stat"');
      t.equal("the Game Master's module, from a check", warn('local n = require("gm.noise")\nreturn 0'), 'the module "gm.noise" is loaded only for the Game Master: set it to both @ "gm.noise"');
      t.equal('… not in a comment', warn("-- require 'nope'\nreturn 0"), 'none');
      const labels = (before: string, path: string) => (complete(before, 0, contextOf(spec, path), [], true)?.options ?? []).map((o) => o.label).join(', ') || 'nothing';
      t.equal("after require ' in a check: the detector's modules", labels("local s = require '", 'failures.rules.0.check'), 'util.stats');
      t.equal('… in the model: both', labels('local s = require("', 'simulation.model'), 'util.stats, gm.noise');
      t.equal('a module is listed with the scripts', scriptsOf(spec).filter((s) => s.kind === 'module').map((s) => `${s.path}=${s.label}`).join(', '), 'lua.modules.0.code=util.stats, lua.modules.1.code=gm.noise');
      const mod = contextOf(spec, 'lua.modules.0.code');
      t.equal('a module is plain Lua: its own globals, no warning', (await lintScript('M = {}\nfunction M.f(x) return x end\nreturn M', mod)).map((d) => d.message).join('; ') || 'none', 'none');
      t.equal('… and the API is not there', (await lintScript("return m('PC')", mod)).map((d) => d.message).join('; '), "accessing undefined variable 'm'");
      spec.failures!.library = "local st = require 'util.stats' -- 'util.stats' in a comment\nlocal other = require 'util.statsx'";
      spec.simulation!.model = `local st = require("util.stats")\n${spec.simulation!.model}`;
      const n = renameModule(
        spec,
        'util.stats',
        'hf.stats',
        scriptsOf(spec).map((x) => ({ path: x.path, get: () => String(get(spec, x.path) ?? ''), set: (s: string) => ((x.path === 'failures.library' ? (spec.failures!.library = s) : x.path === 'simulation.model' ? (spec.simulation!.model = s) : undefined), undefined) })),
      );
      t.equal('renamed: requires changed', n, 2);
      t.equal('… the library', spec.failures!.library!.split('\n').join(' ⏎ '), "local st = require 'hf.stats' -- 'util.stats' in a comment ⏎ local other = require 'util.statsx'");
      t.equal('… the model', spec.simulation!.model!.split('\n')[0], 'local st = require("hf.stats")');
      t.equal('… the module', spec.lua.modules[0].name, 'hf.stats');
    },
  ),
  test(
    "Imported files are named the way Lua's require finds them, and a library's tests and examples are left out",
    "A library's files become modules named from their path (pl/utils.lua is pl.utils, pl/init.lua is pl), without the lua/ or src/ folder many keep them in. Tests, specs, examples and build scripts are not part of it. A licence stated in a file's header is kept with it.",
    async (t) => {
      const names: Array<[string, string | null]> = [
        ['stats.lua', 'stats'],
        ['pl/utils.lua', 'pl.utils'],
        ['pl/init.lua', 'pl'],
        ['src/pl/path.lua', 'pl.path'],
        ['lua/json.lua', 'json'],
        ['README.md', null],
        ['bad-name.lua', null],
      ];
      for (const [p, want] of names) t.equal(p, moduleNameFromPath(p) ?? 'not a module', want ?? 'not a module');
      const lib = ['pl/utils.lua', 'spec/utils_spec.lua', 'tests/a.lua', 'examples/demo.lua', 'pl/x_test.lua', 'rockspec/lpl-1.0.rockspec', 'config.lua', 'pl/data.lua'].filter(isLibraryFile);
      t.equal('library files of a repository', lib.join(', '), 'pl/utils.lua, pl/data.lua');
      t.equal('an MIT header', licenseIn('-- json.lua\n--\n-- Copyright (c) 2020 rxi\n--\n-- Permission is hereby granted ... MIT license'), 'MIT');
      t.equal('… BSD-3-Clause', licenseIn('--[[ Licensed under the BSD 3-Clause License ]]'), 'BSD-3-Clause');
      t.equal('… none: a word MIT with no licence nearby', licenseIn('-- a module from MIT'), '');
      const got = modulesFromFiles(
        [
          { path: 'mylib/init.lua', text: 'return {}' },
          { path: 'mylib/sub/two.lua', text: '-- MIT License\nreturn {}' },
          { path: 'mylib/test/two_test.lua', text: '' },
          { path: 'mylib/readme.txt', text: '' },
        ],
        true,
      );
      t.equal('a folder picked', got.modules.map((m) => `${m.name}${m.source?.license ? ` (${m.source.license})` : ''}`).join(', '), 'init, sub.two (MIT)');
      t.equal('… skipped', got.skipped.join(', '), 'mylib/test/two_test.lua, mylib/readme.txt');
      const spec = fresh();
      const r1 = addModules(spec, [{ name: 'b', code: '1' }, { name: 'a', code: '2' }], 'detector');
      const r2 = addModules(spec, [{ name: 'a', code: '2' }, { name: 'b', code: 'new' }]);
      t.equal('added, then the same and a new version', `${r1.added.join(',')} | same ${r2.same.join(',')} · replaced ${r2.replaced.join(',')}`, 'b,a | same a · replaced b');
      t.equal('… sorted by name, keeping their side', spec.lua!.modules.map((m) => `${m.name}:${m.side ?? 'both'}:${m.code}`).join(' '), 'a:detector:2 b:detector:new');
    },
  ),
  test(
    'A library from GitHub is read at the commit its branch or tag is at, and says so',
    "A module imported from GitHub keeps the repository, the path, the branch or tag asked for and the commit it was at, and the repository's licence, so it can be checked against its source and updated on purpose. A folder brings every library file under it. Every request goes to api.github.com.",
    async (t) => {
      const commit = 'c0ffee'.padEnd(40, '0');
      const code = '-- stats\nreturn { n = 1 }';
      const gh1 = fakeGitHub({
        'GET /repos/acme/luastats/commits/v1.2': { sha: commit },
        'GET /repos/acme/luastats/license': { license: { spdx_id: 'MIT' } },
        [`GET /repos/acme/luastats/contents/src/stats.lua?ref=${commit}`]: { content: toBase64(code), encoding: 'base64' },
      });
      const one = await modulesFromUrl('https://github.com/acme/luastats/blob/v1.2/src/stats.lua', new GitHub('', gh1.fetchFn));
      const m = one.modules[0];
      t.equal('a file at a tag', `${m.name} · ${m.source?.repo}/${m.source?.path} @ ${m.source?.ref} = ${m.source?.commit?.slice(0, 6)} · ${m.source?.license}`, 'stats · acme/luastats/src/stats.lua @ v1.2 = c0ffee · MIT');
      t.equal('… its code', m.code, code);
      const tree = 't1'.padEnd(40, '0');
      const gh2 = fakeGitHub({
        'GET /repos/acme/pl/commits/main': { sha: commit },
        [`GET /repos/acme/pl/commits/${commit}`]: { sha: commit, commit: { message: 'x', tree: { sha: tree }, author: { name: 'a', date: '2026-01-01T00:00:00Z' } } },
        [`GET /repos/acme/pl/git/trees/${tree}?recursive=1`]: {
          truncated: false,
          tree: [
            { path: 'README.md', type: 'blob', sha: 'r', size: 3 },
            { path: 'src/pl', type: 'tree', sha: 'd' },
            { path: 'src/pl/init.lua', type: 'blob', sha: 'b1', size: 9 },
            { path: 'src/pl/utils.lua', type: 'blob', sha: 'b2', size: 9 },
            { path: 'src/pl/spec/utils_spec.lua', type: 'blob', sha: 'b3', size: 9 },
          ],
        },
        'GET /repos/acme/pl/git/blobs/b1': { content: toBase64('return {}'), encoding: 'base64' },
        'GET /repos/acme/pl/git/blobs/b2': { content: toBase64('return {u=1}'), encoding: 'base64' },
      });
      const dir = await modulesFromUrl('https://github.com/acme/pl/tree/main/src/pl', new GitHub('', gh2.fetchFn));
      t.equal('a folder: named from the folder down', dir.modules.map((x) => `${x.name}=${x.source?.path}`).join(', '), 'pl=src/pl/init.lua, pl.utils=src/pl/utils.lua');
      t.equal('… its tests left out', dir.skipped.join(', '), 'spec/utils_spec.lua');
      t.equal('… no licence file: none claimed', dir.modules[0].source?.license ?? 'none', 'none');
      t.equal('every request went to api.github.com', [...gh1.calls, ...gh2.calls].filter((c) => !c.url.startsWith('https://api.github.com/')).length, 0);
      const urls: Array<[string, string]> = [
        ['acme/pl', 'acme/pl   repo'],
        ['https://github.com/acme/pl.git', 'acme/pl   repo'],
        ['https://raw.githubusercontent.com/acme/pl/main/src/pl/init.lua', 'acme/pl main src/pl/init.lua file'],
        ['https://github.com/acme/pl/tree/dev', 'acme/pl dev  repo'],
      ];
      for (const [u, want] of urls) {
        const p = parseGitHubUrl(u);
        t.equal(u, p ? `${p.owner}/${p.repo} ${p.ref ?? ''} ${p.path} ${p.kind}` : 'not GitHub', want);
      }
    },
  ),
  test(
    'Every script leaves as a file named from its ids, with what an external editor needs, and comes back unchanged',
    "The export is for auditing in an IDE and for git: one .lua file per script, named from the rule's or mode's id (so a diff shows what changed, not what moved), a manifest, a README, and configs for lua-language-server and luacheck that declare the API, the constants and the channel ids. Imported back as it is, nothing changes; a changed file changes only its script.",
    async (t) => {
      const spec = fresh();
      spec.lua = { modules: [{ name: 'util.stats', code: STATS }] };
      const files = projectFiles(spec);
      const paths = files.map((f) => f.path);
      const withText = scriptFiles(spec).filter((s) => String(get(spec, s.at) ?? '').trim());
      t.equal('a file for every script with Lua', paths.filter((p) => p.endsWith('.lua') && !p.startsWith('types/')).length, withText.length);
      t.equal('… and the rest', paths.filter((p) => !p.endsWith('.lua') || p.startsWith('types/')).join(', '), '.luacheckrc, .luarc.json, hotfire.json, README.md, types/hotfire.lua');
      t.equal('a rule named from its id', paths.filter((p) => /^rules\/[^/]+\/check\.lua$/.test(p)).length, spec.failures!.rules.length);
      t.equal('a module in its folder', String(paths.includes('modules/util/stats.lua')), 'true');
      t.equal('a file name from an id', safeName('pinned:{ch}'), 'pinned_ch');
      t.equal('the same spec, the same files (no date in them)', JSON.stringify(projectFiles(spec)) === JSON.stringify(files) ? 'same' : 'differ', 'same');
      const stubs = files.find((f) => f.path === 'types/hotfire.lua')!.text;
      t.equal('types/hotfire.lua compiles', (await luaSyntaxError(stubs)) ?? 'compiles', 'compiles');
      t.isTrue('… declares the channel ids', stubs.includes(`---@alias ChannelId "${spec.sensors[0].id}"`), stubs.slice(0, 300));
      t.isTrue('… and the constants', spec.constants.every((c) => stubs.includes(`\n${c.id} = ${c.value}`)), spec.constants.map((c) => c.id).join(', '));
      t.equal('.luacheckrc compiles', (await luaSyntaxError(files.find((f) => f.path === '.luacheckrc')!.text)) ?? 'compiles', 'compiles');
      t.equal('.luarc.json: Lua 5.4, modules on the path', (() => {
        const j = JSON.parse(files.find((f) => f.path === '.luarc.json')!.text) as Record<string, unknown>;
        return `${String(j['runtime.version'])} ${(j['runtime.path'] as string[]).join(' ')}`;
      })(), 'Lua 5.4 modules/?.lua modules/?/init.lua');
      const back = fresh();
      back.lua = { modules: [{ name: 'util.stats', code: STATS }] };
      const r0 = applyProject(back, files);
      t.equal('imported back as it is', `${r0.changed.length} changed, ${r0.unchanged} unchanged, ${r0.unmatched.length} unmatched`, `0 changed, ${withText.length} unchanged, 0 unmatched`);
      t.equal('… the spec', JSON.stringify(back) === JSON.stringify(spec) ? 'same' : 'differs', 'same');
      // a zip of the folder: every path under it; one check changed, one test emptied, a module added, a stray file
      const check = paths.find((p) => /^rules\/[^/]+\/check\.lua$/.test(p))!;
      const test1 = paths.find((p) => /^rules\/[^/]+\/tests\/[^/]+\.lua$/.test(p))!;
      const edited = files.map((f) => ({ path: `biprop-scripts/${f.path}`, text: f.path === check ? 'return 0\n' : f.path === test1 ? '\n' : f.text.replace(/\n/g, '\r\n') }));
      edited.push({ path: 'biprop-scripts/modules/util/more.lua', text: 'return {}\n' }, { path: 'biprop-scripts/rules/nope/check.lua', text: 'return 0' }, { path: 'other/x.lua', text: '' });
      const r = applyProject(back, edited);
      t.equal('… changed', r.changed.join(', '), check);
      t.equal('… cleared', r.cleared.join(', '), test1);
      t.equal('… added', r.added.join(', '), 'util.more');
      t.equal('… matched nothing', r.unmatched.join(', '), 'rules/nope/check.lua');
      const at = scriptFiles(back).find((s) => s.file === check)!.at;
      t.equal('… the check', String(get(back, at)), 'return 0');
      t.equal('… Windows line endings are not a change', r.unchanged, withText.length - 2);
      t.equal('… problems', problems(back), 'none');
    },
  ),
  test(
    'A zip made in the page opens with its names and bytes intact, and a damaged one is refused',
    'The export is a standard zip (deflated where that is smaller, UTF-8 names). Reading one checks every file against its CRC-32, so a damaged zip is refused rather than half imported.',
    async (t) => {
      t.equal('CRC-32 of "123456789"', crc32(new TextEncoder().encode('123456789')).toString(16), 'cbf43926');
      const files = [
        { path: 'a.lua', text: 'return 1\n' },
        { path: 'modules/ünï/cödé.lua', text: '-- °C, σ, ≥\n'.repeat(200) },
        { path: 'empty.lua', text: '' },
      ];
      const zip = await makeZip(files, new Date(2026, 0, 2, 3, 4, 6));
      const raw = files.reduce((a, f) => a + new TextEncoder().encode(f.text).length, 0);
      t.isTrue('smaller than its files (deflated)', zip.length < raw, `${zip.length} bytes for ${raw}`);
      const back = await readZip(zip);
      t.equal('read back', JSON.stringify(back), JSON.stringify(files));
      const bad = zip.slice();
      const at = 30 + new TextEncoder().encode('a.lua').length + 2; // inside a.lua's stored bytes
      bad[at] ^= 0xff;
      const err = await readZip(bad).then(
        () => 'read',
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      t.equal('a damaged byte', err, 'a.lua is damaged (its checksum does not match)');
    },
  ),
  test(
    'Files are compared three ways: here, on GitHub, and when they last agreed',
    "Git's own blob SHA-1 tells whether a file differs, without reading it. A file changed on one side only goes the other way; changed on both, it is a conflict, never overwritten without asking. Files in the repository that are not part of a project (a LICENSE) are left alone. After a pull or a push, the base moves to the new commit, except for a conflict still open.",
    async (t) => {
      t.equal('blob SHA of an empty file (as git hash-object)', await gitBlobSha(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
      t.equal('… of "hello⏎"', await gitBlobSha('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a');
      t.equal('… of "é⏎" (UTF-8)', await gitBlobSha('é\n'), 'c6003325155f475bd7c87731607525dce73be9cf');
      const show = (list: ReturnType<typeof syncStatus>) => list.map((x) => `${x.path}:${x.status}`).join(' ') || 'none';
      const base = { commit: 'c1', files: { 'a.lua': '1', 'b.lua': '2', 'c.lua': '0', 'd.lua': '4' } };
      const here = { 'a.lua': '1', 'b.lua': '2', 'c.lua': '3', 'e.lua': '5' };
      const there = { 'a.lua': '1', 'b.lua': 'X', 'c.lua': 'Y', 'd.lua': '4', LICENSE: 'L' };
      t.equal('changed on GitHub, on both, deleted here, new here', show(syncStatus(here, there, base)), 'b.lua:remote c.lua:both d.lua:local e.lua:local');
      t.equal('never synced: a file on both sides that differs is a conflict', show(syncStatus({ 'a.lua': '1', 'b.lua': '2' }, { 'b.lua': '3', 'c.lua': '4' }, null)), 'a.lua:local b.lua:both c.lua:remote');
      t.equal('the same: nothing', show(syncStatus(here, { ...here }, base)), 'none');
      const nb = nextBase(base, 'c2', there, ['c.lua']);
      t.equal('the next base: GitHub, but the open conflict keeps its old base', `${nb.commit} ${JSON.stringify(nb.files)}`, 'c2 {"a.lua":"1","b.lua":"X","c.lua":"0","d.lua":"4","LICENSE":"L"}');
      t.equal('… pulled: the conflict is still one', show(syncStatus({ ...here, 'b.lua': 'X' }, there, nb)), 'c.lua:both d.lua:local e.lua:local');
      const first = withAgreed(null, 'c1', { 'a.lua': '1', 'b.lua': '2' }, { 'a.lua': '1', 'b.lua': '9' });
      t.equal('first connection: a file the same on both sides is the base', JSON.stringify(first), '{"commit":"c1","files":{"a.lua":"1"}}');
      t.equal('… so editing it here is a change here, not a conflict', show(syncStatus({ 'a.lua': '7', 'b.lua': '2' }, { 'a.lua': '1', 'b.lua': '9' }, first)), 'a.lua:local b.lua:both');
      const d = lineDiff('a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nb\nC\nd\ne\nf\ng\nh\ni\n', 1);
      t.equal('a line diff with one line of context', d.map((l) => `${l.op}${l.text}`).join('|'), ' b|-c|+C| d| …| h|+i');
      t.equal('… its line numbers (old, new)', d.map((l) => `${l.a ?? ''}/${l.b ?? ''}`).join(' '), '2/2 3/ /3 4/4 / 8/8 /9');
      t.equal('… a new file', lineDiff('', 'x\ny').map((l) => `${l.op}${l.text}`).join('|'), '+x|+y');
    },
  ),
  test(
    'A push is one commit on top of the commit last read, and the token goes only to api.github.com',
    "Committing makes a tree on the branch's tree (new and changed files written, deleted ones removed), a commit whose parent is the head as last read, then moves the branch without force: if the branch has moved on since, GitHub refuses and the page says to refresh, so no one's commit is lost. The token is sent as a bearer token to api.github.com and nowhere else.",
    async (t) => {
      const head = { commit: 'p'.repeat(40), tree: 't'.repeat(40), message: 'm', date: '', author: '' };
      const gh = fakeGitHub({
        'POST /repos/acme/hf/git/trees': { sha: 'n'.repeat(40) },
        'POST /repos/acme/hf/git/commits': { sha: 'c'.repeat(40) },
        'PATCH /repos/acme/hf/git/refs/heads/main': { ref: 'refs/heads/main' },
      });
      const sha = await new GitHub('tok', gh.fetchFn).commit({ owner: 'acme', repo: 'hf' }, 'main', head, 'scripts/', [{ path: 'library.lua', text: 'x = 1\n' }, { path: 'rules/old/check.lua', text: null }], 'Update');
      t.equal('the new commit', sha.slice(0, 4), 'cccc');
      t.equal('requests', gh.calls.map((c) => `${c.method} ${c.url.replace('https://api.github.com', '')}`).join(' · '), 'POST /repos/acme/hf/git/trees · POST /repos/acme/hf/git/commits · PATCH /repos/acme/hf/git/refs/heads/main');
      const tree = gh.calls[0].body as { base_tree: string; tree: Array<{ path: string; sha?: null; content?: string }> };
      t.equal('… the tree: on the head, a file written, one deleted', `${tree.base_tree === head.tree} ${tree.tree.map((e) => `${e.path}=${e.content === undefined ? String(e.sha) : JSON.stringify(e.content)}`).join(' ')}`, 'true scripts/library.lua="x = 1\\n" scripts/rules/old/check.lua=null');
      t.equal('… the commit: its parent the head', JSON.stringify((gh.calls[1].body as { parents: string[] }).parents), JSON.stringify([head.commit]));
      t.equal('… the branch moved without force', String((gh.calls[2].body as { force: boolean }).force), 'false');
      t.equal('… the token, on every request, to api.github.com only', gh.calls.map((c) => `${c.url.startsWith('https://api.github.com/')}:${c.auth}`).join(' '), 'true:Bearer tok true:Bearer tok true:Bearer tok');
      const moved = fakeGitHub({
        'POST /repos/acme/hf/git/trees': { sha: 'n'.repeat(40) },
        'POST /repos/acme/hf/git/commits': { sha: 'c'.repeat(40) },
        'PATCH /repos/acme/hf/git/refs/heads/main': { status: 422, message: 'Update is not a fast forward' },
      });
      const err = await new GitHub('tok', moved.fetchFn)
        .commit({ owner: 'acme', repo: 'hf' }, 'main', head, '', [{ path: 'a.lua', text: '' }], 'm')
        .then(
          () => 'pushed',
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        );
      t.equal('the branch moved on: refused', err, 'The branch has moved on since it was read: refresh and push again');
      const anon = fakeGitHub({});
      const e404 = await new GitHub('', anon.fetchFn).defaultBranch({ owner: 'acme', repo: 'secret' }).then(
        () => 'found',
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      t.equal('no token, a private repository', e404, 'No such repository, branch or file (a private repository needs a token)');
      t.equal('… and no token sent', anon.calls[0].auth || 'none', 'none');
    },
  ),
]);
