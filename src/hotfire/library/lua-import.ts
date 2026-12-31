/**
 * Bringing external Lua libraries into a spec as modules (lua.modules): from .lua files or a folder
 * of them, from a URL, or from a GitHub repository (a file or a folder) at a commit, so the module
 * says exactly what it is and can be updated later. A module's name is what require calls it, from
 * its path the way Lua's own package.path finds it: pl/utils.lua is "pl.utils", pl/init.lua is "pl".
 */
import { MODULE_NAME } from '../../shared/spec/validate';
import type { EngineSpec, LuaModuleDef, LuaModuleSource } from '../../shared/spec/types';
import { GitHub, parseGitHubUrl } from './github';

/** The most a module may be: a script that size is no longer one a person can check. */
export const MAX_MODULE_BYTES = 512 * 1024;

/**
 * The name require would find a file under. `path` is relative to the library's root; a leading
 * lua/ or src/ (where many libraries keep their modules) is not part of it. null: not a Lua file,
 * or a path no require can name.
 */
export function moduleNameFromPath(path: string): string | null {
  let p = path.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!/\.lua$/i.test(p)) return null;
  p = p.replace(/\.lua$/i, '');
  p = p.replace(/^(?:lua|src)\//, '');
  const parts = p.split('/');
  if (parts.length > 1 && parts[parts.length - 1] === 'init') parts.pop();
  const name = parts.join('.');
  return MODULE_NAME.test(name) ? name : null;
}

/** Files a library is made of: tests, examples, specs, rockspecs and build scripts are not modules. */
export function isLibraryFile(path: string): boolean {
  const p = path.replace(/\\/g, '/').toLowerCase();
  if (!p.endsWith('.lua')) return false;
  return !/(^|\/)(spec|specs|test|tests|examples?|docs?|bench|benchmarks?|\.github)\//.test(p) && !/(_spec|_test|\.rockspec)\.lua$/.test(p) && !/(^|\/)(config|setup|make|build)\.lua$/.test(p);
}

/** A licence named in the first comment of a file ("MIT License", "license: MIT"), or ''. */
export function licenseIn(code: string): string {
  const head = code.slice(0, 3000);
  if (!/licen[cs]e|copyright|\(c\)/i.test(head)) return '';
  const known: Array<[RegExp, string]> = [
    [/\bMIT\b/, 'MIT'],
    [/BSD[- ]?3[- ]?Clause|3-clause BSD/i, 'BSD-3-Clause'],
    [/BSD[- ]?2[- ]?Clause|2-clause BSD/i, 'BSD-2-Clause'],
    [/Apache License,? Version 2\.0|Apache-2\.0/i, 'Apache-2.0'],
    [/Mozilla Public License,? v?(?:ersion)? ?2\.0|\bMPL-?2\.0/i, 'MPL-2.0'],
    [/\bzlib\b/i, 'Zlib'],
    [/\bUnlicense\b/i, 'Unlicense'],
    [/\bISC\b/, 'ISC'],
    [/\bLGPL/, 'LGPL'],
    [/\bGPL/, 'GPL'],
  ];
  return known.find(([re]) => re.test(head))?.[1] ?? '';
}

export interface ModuleCandidate {
  name: string;
  code: string;
  source?: LuaModuleSource;
}

/** Files picked from the disk (or a folder of them): each a module, named from its path under the folder. */
export function modulesFromFiles(files: Array<{ path: string; text: string }>, folder: boolean): { modules: ModuleCandidate[]; skipped: string[] } {
  const modules: ModuleCandidate[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    // a folder's paths start with the folder's own name
    const rel = folder ? f.path.replace(/\\/g, '/').split('/').slice(1).join('/') : (f.path.split(/[\\/]/).pop() ?? f.path);
    if (folder && !isLibraryFile(rel)) {
      skipped.push(f.path);
      continue;
    }
    const name = moduleNameFromPath(rel);
    if (!name) {
      skipped.push(f.path);
      continue;
    }
    if (new TextEncoder().encode(f.text).length > MAX_MODULE_BYTES) {
      skipped.push(`${f.path} (over ${MAX_MODULE_BYTES / 1024} KB)`);
      continue;
    }
    const lic = licenseIn(f.text);
    modules.push({ name, code: f.text, source: lic ? { license: lic } : undefined });
  }
  return { modules, skipped };
}

/**
 * A library from a URL: a github.com file or folder (or a repository: its lua files), pinned to
 * the commit its branch or tag is at; or any other URL that serves the Lua itself.
 */
export async function modulesFromUrl(url: string, gh: GitHub, fetchFn: (u: string) => Promise<Response> = (u) => fetch(u)): Promise<{ modules: ModuleCandidate[]; skipped: string[] }> {
  const g = parseGitHubUrl(url);
  if (g) {
    const ref = g.ref ?? (await gh.defaultBranch(g));
    const commit = await gh.resolve(g, ref);
    const license = await gh.license(g);
    const repo = `${g.owner}/${g.repo}`;
    if (g.kind === 'file') {
      const c = await gh.contents(g, g.path, commit);
      if (!('file' in c)) throw new Error(`${g.path} is a folder: use its folder URL`);
      const name = moduleNameFromPath(g.path.split('/').pop()!);
      if (!name) throw new Error(`${g.path} is not a .lua file require can name`);
      return { modules: [{ name, code: c.file, source: { repo, path: g.path, ref, commit, license: license || licenseIn(c.file) || undefined } }], skipped: [] };
    }
    // a folder, or the whole repository: every library file in it, named from its path under it
    const head = await gh.head(g, commit);
    const all = await gh.files(g, head.tree, g.path);
    const modules: ModuleCandidate[] = [];
    const skipped: string[] = [];
    // in a repository, the folder's name is the package's own name (src/pl/x.lua is pl.x; tree/…/pl is pl.x too)
    const base = g.kind === 'dir' ? `${g.path.split('/').pop()}/` : '';
    for (const e of all) {
      if (!isLibraryFile(e.path)) {
        if (e.path.endsWith('.lua')) skipped.push(e.path);
        continue;
      }
      const name = moduleNameFromPath(base + e.path);
      if (!name || e.size > MAX_MODULE_BYTES) {
        skipped.push(e.path);
        continue;
      }
      const code = await gh.blob(g, e.sha);
      const path = g.path ? `${g.path}/${e.path}` : e.path;
      modules.push({ name, code, source: { repo, path, ref, commit, license: license || licenseIn(code) || undefined } });
    }
    if (!modules.length) throw new Error(`No Lua modules in ${repo}${g.path ? `/${g.path}` : ''}`);
    return { modules, skipped };
  }
  let res: Response;
  try {
    res = await fetchFn(url);
  } catch {
    throw new Error('That site does not let a page fetch from it (no CORS): download the file and upload it');
  }
  if (!res.ok) throw new Error(`The URL answered ${res.status}`);
  const code = await res.text();
  const name = moduleNameFromPath(new URL(url).pathname.split('/').pop() ?? '');
  if (!name) throw new Error('The URL does not end in a .lua file name');
  const lic = licenseIn(code);
  return { modules: [{ name, code, source: { url, license: lic || undefined } }], skipped: [] };
}

/** The newest code of a module imported from GitHub or a URL, at its branch or tag's commit now; null if it is not imported. */
export async function updatedModule(m: LuaModuleDef, gh: GitHub, fetchFn?: (u: string) => Promise<Response>): Promise<ModuleCandidate | null> {
  const s = m.source;
  if (s?.repo && s.path) {
    const [owner, repo] = s.repo.split('/');
    const r = { owner, repo };
    const commit = await gh.resolve(r, s.ref ?? (await gh.defaultBranch(r)));
    const c = await gh.contents(r, s.path, commit);
    if (!('file' in c)) throw new Error(`${s.path} is no longer a file`);
    return { name: m.name, code: c.file, source: { ...s, commit } };
  }
  if (s?.url) {
    const got = await modulesFromUrl(s.url, gh, fetchFn);
    return { ...got.modules[0], name: m.name };
  }
  return null;
}

/** Put modules in the spec: a new name is added (for `side`), an existing one has its code and source replaced. */
export function addModules(spec: EngineSpec, mods: ModuleCandidate[], side: LuaModuleDef['side'] = 'both'): { added: string[]; replaced: string[]; same: string[] } {
  spec.lua ??= { modules: [] };
  const out = { added: [] as string[], replaced: [] as string[], same: [] as string[] };
  for (const c of mods) {
    const m = spec.lua.modules.find((x) => x.name === c.name);
    if (m) {
      if (m.code === c.code && JSON.stringify(m.source ?? {}) === JSON.stringify(c.source ?? {})) out.same.push(c.name);
      else {
        m.code = c.code;
        if (c.source) m.source = c.source;
        out.replaced.push(c.name);
      }
    } else {
      spec.lua.modules.push({ name: c.name, code: c.code, ...(side && side !== 'both' ? { side } : {}), ...(c.source ? { source: c.source } : {}) });
      out.added.push(c.name);
    }
  }
  spec.lua.modules.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Rename a module, and the require of it in every script; how many requires changed. */
export function renameModule(spec: EngineSpec, from: string, to: string, scripts: Array<{ path: string; get: () => string; set: (t: string) => void }>): number {
  let n = 0;
  const re = new RegExp(`(\\brequire\\s*\\(?\\s*)(['"])${from.replace(/\./g, '\\.')}\\2`, 'g');
  for (const s of scripts) {
    const t = s.get();
    const u = t.replace(re, (_x, a: string, q: string) => {
      n++;
      return `${a}${q}${to}${q}`;
    });
    if (u !== t) s.set(u);
  }
  const m = spec.lua?.modules.find((x) => x.name === from);
  if (m) m.name = to;
  return n;
}
