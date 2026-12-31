/**
 * The script panel's project tools: adding Lua modules (empty, from files, from a URL or GitHub),
 * the scripts as a project of files (a zip or a folder, for an external IDE), and keeping that
 * project in step with a folder of a GitHub repository (pull, see what changed, commit and push),
 * all from the page. A GitHub token is kept in this browser only (this session's storage, or the
 * browser's if "remember" is ticked) and sent only to api.github.com: never into the spec, an
 * export or a commit.
 */
import type { EngineSpec, LuaModuleDef } from '../../shared/spec/types';
import { help } from '../../shared/help';
import { GitHub, gitBlobSha, parseGitHubUrl, type HeadInfo, type RepoRef } from './github';
import { addModules, modulesFromFiles, modulesFromUrl, updatedModule, type ModuleCandidate } from './lua-import';
import { applyProject, moduleFile, projectFiles, type Defined, type ImportReport, type ProjectFile } from './script-project';
import { lineDiff, nextBase, syncStatus, withAgreed, type FileSync, type SyncBase } from './git-sync';
import { makeZip, readZip } from './zip';

export interface ProjectHost {
  draft(): EngineSpec;
  changed(): void;
  /** Show an item of the list again (its form follows the state) */
  open(key: string): void;
  /** Draw the whole panel again (the list changed) */
  remount(key: string): void;
  /** Which item is open */
  selected(): string;
  defined(): Promise<Defined>;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const TOKEN_KEY = 'hotfire.github.token';
const syncKey = (spec: EngineSpec) => `hotfire.git.${spec.id}`;

interface SyncSaved {
  repo: string;
  branch: string;
  dir: string;
  base: SyncBase | null;
}

type Note = { text: string; tone: '' | 'bad' | 'warn' };

interface GitState {
  repo: RepoRef;
  branch: string;
  dir: string;
  head: HeadInfo;
  /** Blob SHAs of the folder on GitHub, and of the project here */
  there: Record<string, string>;
  here: Record<string, string>;
  local: Map<string, string>;
  base: SyncBase | null;
  status: FileSync[];
}

function store(kind: 'session' | 'local'): Storage | null {
  try {
    return kind === 'session' ? sessionStorage : localStorage;
  } catch {
    return null;
  }
}

/** The token kept in this browser, and whether it is kept beyond this session. */
export function savedToken(): { token: string; remembered: boolean } {
  const s = store('session')?.getItem(TOKEN_KEY);
  if (s) return { token: s, remembered: false };
  const l = store('local')?.getItem(TOKEN_KEY);
  return { token: l ?? '', remembered: !!l };
}

function saveToken(token: string, remember: boolean): void {
  store('session')?.removeItem(TOKEN_KEY);
  store('local')?.removeItem(TOKEN_KEY);
  if (token) store(remember ? 'local' : 'session')?.setItem(TOKEN_KEY, token);
}

/** Every file a picker or a drop gave, a zip opened into its files. */
async function readPicked(list: FileList | null): Promise<{ files: ProjectFile[]; folder: boolean }> {
  const files: ProjectFile[] = [];
  let folder = false;
  for (const f of Array.from(list ?? [])) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    if (/\.zip$/i.test(f.name)) {
      const inner = await readZip(new Uint8Array(await f.arrayBuffer()));
      files.push(...inner);
      // a zip of a folder holds everything under one folder
      const tops = new Set(inner.map((x) => x.path.split('/')[0]));
      if (tops.size === 1 && inner.every((x) => x.path.includes('/'))) folder = true;
    } else {
      files.push({ path: rel || f.name, text: await f.text() });
      if (rel) folder = true;
    }
  }
  return { files, folder };
}

function download(name: string, bytes: Uint8Array, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export class ProjectTools {
  private notes = new Map<string, Note>();
  private busy = '';
  private git: GitState | null = null;
  /** Files whose diff is shown, and the text of GitHub's blobs read so far */
  private shown = new Set<string>();
  private blobs = new Map<string, string>();
  private sideNew: LuaModuleDef['side'] = 'both';
  private gitForm = (() => {
    try {
      const raw = localStorage.getItem('hotfire.git.last');
      return raw ? (JSON.parse(raw) as { repo: string; branch: string; dir: string }) : { repo: '', branch: '', dir: '' };
    } catch {
      return { repo: '', branch: '', dir: '' };
    }
  })();

  constructor(private readonly host: ProjectHost) {}

  private say(key: string, text: string, tone: Note['tone'] = ''): void {
    this.notes.set(key, { text, tone });
  }

  private noteHtml(key: string): string {
    const n = this.notes.get(key);
    if (this.busy) return `<p class="lib-note" role="status">${esc(this.busy)}…</p>`;
    return n?.text ? `<p class="lib-note${n.tone ? ` ${n.tone}` : ''}" role="status">${esc(n.text)}</p>` : '';
  }

  /** Run a step that waits on files or the network, saying so meanwhile; an error goes in the note. */
  private async run(key: string, doing: string, step: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = doing;
    this.notes.delete(key);
    this.host.open(this.host.selected());
    try {
      await step();
    } catch (e) {
      this.say(key, e instanceof Error ? e.message : String(e), 'bad');
    } finally {
      this.busy = '';
      if (this.host.selected() === key) this.host.open(key);
    }
  }

  form(key: string): string {
    if (key === 'mod:add') return this.addForm();
    if (key === 'proj:files') return this.filesForm();
    if (key === 'proj:git') return this.gitFormHtml();
    return '';
  }

  // ── modules ────────────────────────────────────────────────────────────────
  private sideSelect(name: string, value: LuaModuleDef['side']): string {
    const opts: Array<[string, string]> = [
      ['both', 'both sides'],
      ['detector', 'the detector'],
      ['simulation', 'the Game Master'],
    ];
    return `<label class="lf w-m"><span>Loaded by</span><select class="field" data-pj="${name}" aria-label="Loaded by">${opts.map(([v, t]) => `<option value="${v}"${(value ?? 'both') === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
  }

  private addForm(): string {
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Add Lua modules</b> ${help('A module is plain Lua that the scripts load with <code>local m = require "name"</code>; it returns its table. Add an empty one to write, <code>.lua</code> files or a folder (<code>a/b.lua</code> is the module <code>a.b</code>, <code>a/init.lua</code> is <code>a</code>), or a library from the web: a GitHub file, folder or repository is read at the commit its branch is at now, and keeps that commit and its licence. <b>Loaded by</b>: the detector\'s scripts, the Game Master\'s, or both.')}</div>
        ${this.noteHtml('mod:add')}
        <div class="lib-row">${this.sideSelect('side-new', this.sideNew)}</div>
        <h3>Empty</h3>
        <div class="lib-row">
          <label class="lf w-l mono"><span>Name</span><input class="field" data-pj="mod-name" placeholder="util.stats" spellcheck="false" aria-label="Module name" /></label>
          <button type="button" data-do="pj-mod-empty">+ Add</button>
        </div>
        <h3>Files</h3>
        <div class="lib-row">
          <label class="lib-file"><input type="file" data-pj="mod-files" accept=".lua,.zip" multiple /> <span>.lua files or a zip…</span></label>
          <label class="lib-file"><input type="file" data-pj="mod-folder" webkitdirectory /> <span>A folder…</span></label>
        </div>
        <h3>From the web</h3>
        <div class="lib-row">
          <label class="lf grow mono"><span>URL or owner/repo</span><input class="field" data-pj="mod-url" placeholder="https://github.com/owner/repo/blob/main/lib.lua" spellcheck="false" aria-label="URL" /></label>
          <button type="button" data-do="pj-mod-url"${this.busy ? ' disabled' : ''}>Fetch</button>
        </div>
      </div>`;
  }

  private added(spec: EngineSpec, mods: ModuleCandidate[], skipped: string[]): string {
    const r = addModules(spec, mods, this.sideNew);
    const parts = [r.added.length ? `Added ${r.added.join(', ')}` : '', r.replaced.length ? `updated ${r.replaced.join(', ')}` : '', r.same.length ? `${r.same.join(', ')} unchanged` : '', skipped.length ? `skipped ${plural(skipped.length, 'file')} (${skipped.slice(0, 4).join(', ')}${skipped.length > 4 ? ', …' : ''})` : ''].filter(Boolean);
    if (r.added.length || r.replaced.length) this.host.changed();
    return parts.length ? `${parts.join('; ')}.` : 'No Lua modules found.';
  }

  /** The module's head: where it came from, and a button to fetch it again. */
  sourceHtml(m: LuaModuleDef, i: number): string {
    const s = m.source;
    if (!s) return '';
    const where = s.repo ? `${s.repo}/${s.path ?? ''}${s.ref ? ` @ ${s.ref}` : ''}` : (s.url ?? '');
    const link = s.repo ? `https://github.com/${s.repo}/blob/${s.commit ?? s.ref ?? 'HEAD'}/${s.path ?? ''}` : s.url;
    return `<span class="mod-source">from <a href="${esc(link)}" target="_blank" rel="noopener">${esc(where)}</a>${s.commit ? ` <code title="${esc(s.commit)}">${esc(s.commit.slice(0, 7))}</code>` : ''}${s.license ? ` · ${esc(s.license)}` : ''}</span><button type="button" data-do="pj-mod-update" data-i="${i}"${this.busy ? ' disabled' : ''} title="Fetch it again at its branch or tag now">Update</button>${this.noteHtml(`mod:${i}`)}`;
  }

  // ── the project as files ─────────────────────────────────────────────────────
  private filesForm(): string {
    const d = this.host.draft();
    return `
      <div class="lib-form">
        <div class="scripts-title"><b>Scripts as files</b> ${help(`Every script as a <code>.lua</code> file, for an editor such as VS Code: <code>library.lua</code>, <code>rules/&lt;rule&gt;/check.lua</code> and <code>tests/&lt;mode&gt;.lua</code>, <code>modes/&lt;mode&gt;/physics.lua</code> and <code>sensors.lua</code>, <code>simulation/model.lua</code> and <code>modules/</code>. It comes with what lua-language-server (<code>.luarc.json</code>, <code>types/hotfire.lua</code>: the API, the constants and the channel ids) and luacheck (<code>.luacheckrc</code>) need, and a README. Import it back, as a zip or a folder, to take its scripts: a file replaces its script, an empty one clears an optional script, a new file under <code>modules/</code> adds a module. Nothing else in the spec changes.`)}</div>
        ${this.noteHtml('proj:files')}
        <div class="lib-row">
          <button type="button" data-do="pj-export"${this.busy ? ' disabled' : ''}>Export ${esc(d.id)}-scripts.zip</button>
          <label class="lib-file"><input type="file" data-pj="proj-zip" accept=".zip,.lua,.json" multiple /> <span>Import a zip…</span></label>
          <label class="lib-file"><input type="file" data-pj="proj-folder" webkitdirectory /> <span>Import a folder…</span></label>
        </div>
      </div>`;
  }

  private reportText(r: ImportReport): Note {
    const parts = [
      r.changed.length ? `changed ${plural(r.changed.length, 'script')}` : '',
      r.cleared.length ? `cleared ${r.cleared.join(', ')}` : '',
      r.added.length ? `added the module${r.added.length === 1 ? '' : 's'} ${r.added.join(', ')}` : '',
      r.unchanged ? `${r.unchanged} unchanged` : '',
    ].filter(Boolean);
    const odd = [r.unmatched.length ? `${plural(r.unmatched.length, 'file')} matched no script: ${r.unmatched.slice(0, 5).join(', ')}${r.unmatched.length > 5 ? ', …' : ''}` : '', r.otherEngine ? `it was exported from ${r.otherEngine}` : ''].filter(Boolean);
    const text = `${parts.length ? parts.join('; ') : 'No scripts in it'}.${odd.length ? ` Note: ${odd.join('; ')}.` : ''}`;
    return { text: text[0].toUpperCase() + text.slice(1), tone: odd.length || !parts.length ? 'warn' : '' };
  }

  // ── GitHub ───────────────────────────────────────────────────────────────────
  private gitFormHtml(): string {
    const g = this.git;
    const { token, remembered } = savedToken();
    const f = g ? { repo: `${g.repo.owner}/${g.repo.repo}`, branch: g.branch, dir: g.dir } : this.gitForm;
    const conn = `
        <div class="lib-row">
          <label class="lf w-l mono"><span>Repository</span><input class="field" data-pj="git-repo" value="${esc(f.repo)}" placeholder="owner/repo or its URL" spellcheck="false" aria-label="Repository" /></label>
          <label class="lf w-m mono"><span>Branch</span><input class="field" data-pj="git-branch" value="${esc(f.branch)}" placeholder="its default" spellcheck="false" aria-label="Branch" /></label>
          <label class="lf w-m mono"><span>Folder</span><input class="field" data-pj="git-dir" value="${esc(f.dir)}" placeholder="the top" spellcheck="false" aria-label="Folder" /></label>
          <label class="lf w-l"><span>Token ${help('A fine-grained personal access token (github.com → Settings → Developer settings) for this one repository, with <b>Contents: read and write</b>. It is kept in this browser and sent only to api.github.com. A public repository can be read without one.')}</span><input class="field" type="password" data-pj="git-token" placeholder="${token ? 'kept in this browser' : 'github_pat_…'}" autocomplete="off" spellcheck="false" aria-label="Token" /></label>
          <label class="lf-check"><input type="checkbox" data-pj="git-remember"${remembered ? ' checked' : ''} /> remember</label>
          <button type="button" data-do="pj-connect"${this.busy ? ' disabled' : ''}>${g ? 'Refresh' : 'Connect'}</button>
          ${token ? `<button type="button" data-do="pj-forget" title="Remove the token from this browser">Forget token</button>` : ''}
        </div>`;
    const head = `<div class="scripts-title"><b>GitHub</b> ${help('Keep the scripts (as the files Export makes) in a folder of a GitHub repository: <b>Pull</b> takes what changed there, <b>Push</b> commits what changed here, and each file shows its changes. A file changed on both sides is settled file by file. Only <code>.lua</code> files and <code>hotfire.json</code> there are read; anything else in the repository is left alone.')}</div>`;
    if (!g) return `<div class="lib-form">${head}${this.noteHtml('proj:git')}${conn}</div>`;
    const by = (s: string) => g.status.filter((x) => x.status === s);
    const push = by('local');
    const pull = by('remote');
    const both = by('both');
    const word = (x: FileSync, side: 'here' | 'on GitHub') => (side === 'here' ? (x.here === undefined ? 'deleted' : x.there === undefined ? 'new' : 'changed') : x.there === undefined ? 'deleted' : x.here === undefined ? 'new' : 'changed');
    const row = (x: FileSync) => {
      const label = x.status === 'local' ? `${word(x, 'here')} here` : x.status === 'remote' ? `${word(x, 'on GitHub')} on GitHub` : 'changed on both';
      const glyph = x.status === 'local' ? '↑' : x.status === 'remote' ? '↓' : '⇅';
      const fix =
        x.status === 'both'
          ? `<button type="button" data-do="pj-theirs" data-path="${esc(x.path)}" title="Take GitHub's version of this file">Take GitHub's</button><button type="button" data-do="pj-mine" data-path="${esc(x.path)}" title="Keep this one, to push over GitHub's">Keep mine</button>`
          : '';
      const diff = this.shown.has(x.path) ? this.diffHtml(x) : '';
      return `<li class="git-file st-${x.status}"><button type="button" class="git-path" data-do="pj-diff" data-path="${esc(x.path)}" aria-expanded="${this.shown.has(x.path)}"><span class="git-glyph" aria-hidden="true">${glyph}</span><code>${esc(x.path)}</code><span class="git-what">${label}</span></button>${fix}${diff}</li>`;
    };
    const short = g.head.commit.slice(0, 7);
    const status = g.status.length
      ? `<ul class="git-files">${[...both, ...pull, ...push].map(row).join('')}</ul>`
      : `<p class="muted">The same as GitHub.</p>`;
    return `
      <div class="lib-form">
        ${head}
        ${this.noteHtml('proj:git')}
        ${conn}
        <p class="git-head"><a href="https://github.com/${esc(g.repo.owner)}/${esc(g.repo.repo)}/tree/${esc(g.head.commit)}${g.dir ? `/${esc(g.dir)}` : ''}" target="_blank" rel="noopener">${esc(g.repo.owner)}/${esc(g.repo.repo)}</a> · ${esc(g.branch)} at <code title="${esc(g.head.commit)}">${esc(short)}</code> <span class="muted">${esc(g.head.message.split('\n')[0])} · ${esc(g.head.author)}, ${esc(new Date(g.head.date).toLocaleString())}</span></p>
        ${status}
        <div class="lib-row">
          <button type="button" data-do="pj-pull"${pull.length && !this.busy ? '' : ' disabled'}>↓ Pull ${pull.length || ''}</button>
          <label class="lf grow"><span>Commit message</span><input class="field" data-pj="git-message" placeholder="Update the scripts" aria-label="Commit message" /></label>
          <button type="button" data-do="pj-push"${push.length && !this.busy ? '' : ' disabled'}>↑ Commit and push ${push.length || ''}</button>
          ${both.length > 1 ? `<button type="button" data-do="pj-theirs-all">Take all GitHub's</button><button type="button" data-do="pj-mine-all">Keep all mine</button>` : ''}
        </div>
      </div>`;
  }

  private diffHtml(x: FileSync): string {
    const theirs = x.there === undefined ? '' : this.blobs.get(x.there);
    if (theirs === undefined) return '<pre class="git-diff muted">Reading…</pre>';
    const mine = this.git?.local.get(x.path) ?? '';
    const lines = lineDiff(theirs, mine);
    if (!lines.length) return '<pre class="git-diff muted">Only the line endings differ.</pre>';
    const num = (n?: number) => (n === undefined ? '' : String(n));
    return `<pre class="git-diff" aria-label="GitHub's version, then this one">${lines.map((l) => `<span class="d${l.op === '+' ? 'a' : l.op === '-' ? 'd' : 'c'}"><i>${num(l.a)}</i><i>${num(l.b)}</i>${l.op === ' ' ? ' ' : l.op} ${esc(l.text)}</span>`).join('')}</pre>`;
  }

  private value(name: string): string {
    const el = document.querySelector<HTMLInputElement>(`.scripts-head [data-pj="${name}"]`);
    return el?.type === 'checkbox' ? (el.checked ? '1' : '') : (el?.value.trim() ?? '');
  }

  private saved(): SyncSaved | null {
    try {
      const raw = localStorage.getItem(syncKey(this.host.draft()));
      return raw ? (JSON.parse(raw) as SyncSaved) : null;
    } catch {
      return null;
    }
  }

  private save(g: GitState): void {
    const s: SyncSaved = { repo: `${g.repo.owner}/${g.repo.repo}`, branch: g.branch, dir: g.dir, base: g.base };
    try {
      localStorage.setItem(syncKey(this.host.draft()), JSON.stringify(s));
      localStorage.setItem('hotfire.git.last', JSON.stringify({ repo: s.repo, branch: s.branch, dir: s.dir }));
    } catch {
      /* a private window: it holds for this page */
    }
  }

  private gh(): GitHub {
    return new GitHub(savedToken().token);
  }

  /** The project here, as files and blob SHAs. */
  private async local(): Promise<{ local: Map<string, string>; here: Record<string, string> }> {
    const files = projectFiles(this.host.draft(), await this.host.defined());
    const here: Record<string, string> = {};
    for (const f of files) here[f.path] = await gitBlobSha(f.text);
    return { local: new Map(files.map((f) => [f.path, f.text])), here };
  }

  private async connect(v: { repo: string; branch: string; dir: string; token: string; remember: boolean }): Promise<void> {
    this.gitForm = { repo: v.repo, branch: v.branch, dir: v.dir };
    const parsed = parseGitHubUrl(v.repo);
    if (!parsed) throw new Error('Give the repository as owner/repo, or its github.com URL');
    saveToken(v.token || savedToken().token, v.remember);
    const gh = this.gh();
    const repo = { owner: parsed.owner, repo: parsed.repo };
    const branch = v.branch || parsed.ref || (await gh.defaultBranch(repo));
    const dir = (v.dir || (parsed.kind === 'dir' ? parsed.path : '')).replace(/^\/+|\/+$/g, '');
    this.gitForm = { repo: `${repo.owner}/${repo.repo}`, branch, dir };
    await this.refresh(repo, branch, dir);
  }

  /** Read the branch again and compare; `open`: after a pull or a push, the base moves to GitHub except for these conflicts. */
  private async refresh(repo: RepoRef, branch: string, dir: string, open?: string[]): Promise<void> {
    const gh = this.gh();
    const head = await gh.head(repo, branch);
    const there: Record<string, string> = {};
    for (const e of await gh.files(repo, head.tree, dir)) there[e.path] = e.sha;
    const { local, here } = await this.local();
    const s = this.saved();
    const same = s && s.repo === `${repo.owner}/${repo.repo}` && s.branch === branch && s.dir === dir;
    let base = same ? s.base : this.git && this.git.repo.owner === repo.owner && this.git.repo.repo === repo.repo && this.git.branch === branch && this.git.dir === dir ? this.git.base : null;
    if (open) base = nextBase(base, head.commit, there, open);
    base = withAgreed(base, head.commit, here, there);
    this.git = { repo, branch, dir, head, there, here, local, base, status: syncStatus(here, there, base) };
    this.save(this.git);
    this.say('proj:git', !Object.keys(there).length ? `The folder is empty on GitHub: push to put the scripts there.` : '');
  }

  /** Recount what differs after the scripts changed here (cheap: GitHub is not asked). */
  async recount(): Promise<void> {
    const g = this.git;
    if (!g || this.busy) return;
    const { local, here } = await this.local();
    const status = syncStatus(here, g.there, g.base);
    if (JSON.stringify(status) === JSON.stringify(g.status)) return;
    g.local = local;
    g.here = here;
    g.status = status;
    if (this.host.selected() === 'proj:git') this.host.open('proj:git');
  }

  private async blob(sha: string): Promise<string> {
    let t = this.blobs.get(sha);
    if (t === undefined) {
      const g = this.git!;
      t = await this.gh().blob(g.repo, sha);
      this.blobs.set(sha, t);
    }
    return t;
  }

  /** Put GitHub's version of these files into the spec (a module deleted there is deleted here). */
  private async take(paths: string[]): Promise<ImportReport> {
    const g = this.git!;
    const d = this.host.draft();
    const files: ProjectFile[] = [];
    let removed = 0;
    for (const p of paths) {
      const sha = g.there[p];
      if (sha === undefined) {
        const mods = d.lua?.modules ?? [];
        const k = mods.findIndex((m) => moduleFile(m.name) === p);
        if (k >= 0) {
          mods.splice(k, 1);
          removed++;
          if (!mods.length) delete d.lua;
        } else if (p.endsWith('.lua')) files.push({ path: p, text: '' });
        continue;
      }
      files.push({ path: p, text: await this.blob(sha) });
    }
    // a new module's side and source are in the manifest
    if (g.there['hotfire.json'] && files.some((f) => f.path.startsWith('modules/'))) files.push({ path: 'hotfire.json', text: await this.blob(g.there['hotfire.json']) });
    const r = applyProject(d, files);
    if (removed) r.changed.push(`${removed} module${removed === 1 ? '' : 's'} removed`);
    this.host.changed();
    return r;
  }

  private async pull(): Promise<void> {
    const g = this.git!;
    const paths = g.status.filter((x) => x.status === 'remote').map((x) => x.path);
    const r = await this.take(paths);
    const open = g.status.filter((x) => x.status === 'both').map((x) => x.path);
    g.base = nextBase(g.base, g.head.commit, g.there, open);
    this.save(g);
    await this.refresh(g.repo, g.branch, g.dir);
    const n = this.reportText(r);
    this.say('proj:git', `Pulled ${plural(paths.length, 'file')}: ${n.text}`, n.tone);
  }

  private async push(typed: string): Promise<void> {
    const g = this.git!;
    const out = g.status.filter((x) => x.status === 'local');
    const changes = out.map((x) => ({ path: x.path, text: x.here === undefined ? null : (g.local.get(x.path) ?? '') }));
    const message = typed || `Update the scripts of ${this.host.draft().id}`;
    const sha = await this.gh().commit(g.repo, g.branch, g.head, g.dir, changes, message);
    const open = g.status.filter((x) => x.status === 'both').map((x) => x.path);
    await this.refresh(g.repo, g.branch, g.dir, open);
    this.say('proj:git', `Pushed ${plural(changes.length, 'file')} as ${sha.slice(0, 7)}.`);
  }

  /** Settle a conflict: GitHub's version here, or this one marked to push over it. */
  private async settle(paths: string[], theirs: boolean): Promise<void> {
    const g = this.git!;
    g.base ??= { commit: g.head.commit, files: {} };
    if (theirs) {
      const r = await this.take(paths);
      const n = this.reportText(r);
      this.say('proj:git', n.text, n.tone);
    }
    for (const p of paths) {
      if (g.there[p] === undefined) delete g.base.files[p];
      else g.base.files[p] = g.there[p];
    }
    const { local, here } = await this.local();
    g.local = local;
    g.here = here;
    g.base = withAgreed(g.base, g.head.commit, here, g.there);
    g.status = syncStatus(here, g.there, g.base);
    this.save(g);
  }

  // ── events ────────────────────────────────────────────────────────────────
  /** A click on one of its buttons (data-do="pj-…"); false if it is not one. */
  onClick(act: string, b: HTMLElement): boolean {
    const key = this.host.selected();
    const d = this.host.draft();
    switch (act) {
      case 'pj-mod-empty': {
        const name = this.value('mod-name');
        const r = addModules(d, [{ name, code: 'local M = {}\n\nreturn M\n' }], this.sideNew);
        if (r.added.length) {
          this.host.changed();
          const i = d.lua!.modules.findIndex((m) => m.name === name);
          this.host.remount(`lua.modules.${i}.code`);
        } else {
          this.say(key, `There is already a module named ${name}.`, 'warn');
          this.host.open(key);
        }
        return true;
      }
      case 'pj-mod-url': {
        const url = this.value('mod-url');
        if (!url) return true;
        void this.run(key, 'Fetching', async () => {
          const got = await modulesFromUrl(url, this.gh());
          this.say(key, this.added(d, got.modules, got.skipped));
          this.host.remount(key);
        });
        return true;
      }
      case 'pj-mod-update': {
        const i = Number(b.dataset.i);
        const m = d.lua?.modules[i];
        if (!m) return true;
        const at = `mod:${i}`;
        void this.run(at, 'Fetching', async () => {
          const got = await updatedModule(m, this.gh());
          if (!got) return;
          const was = m.source?.commit;
          const same = got.code === m.code;
          m.code = got.code;
          if (got.source) m.source = got.source;
          this.host.changed();
          this.say(at, same ? `Up to date${was && got.source?.commit && was !== got.source.commit ? ` (the file is the same at ${got.source.commit.slice(0, 7)})` : ''}.` : `Updated${got.source?.commit ? ` to ${got.source.commit.slice(0, 7)}` : ''}.`);
          this.host.remount(this.host.selected());
        });
        return true;
      }
      case 'pj-export':
        void this.run(key, 'Packing', async () => {
          const files = projectFiles(d, await this.host.defined());
          download(`${d.id}-scripts.zip`, await makeZip(files), 'application/zip');
          this.say(key, `Exported ${plural(files.filter((f) => f.path.endsWith('.lua') && !f.path.startsWith('types/')).length, 'script')}.`);
        });
        return true;
      case 'pj-connect': {
        const v = { repo: this.value('git-repo'), branch: this.value('git-branch'), dir: this.value('git-dir'), token: this.value('git-token'), remember: !!this.value('git-remember') };
        void this.run(key, 'Reading GitHub', () => this.connect(v));
        return true;
      }
      case 'pj-forget':
        saveToken('', false);
        this.say(key, 'The token is removed from this browser.');
        this.host.open(key);
        return true;
      case 'pj-pull':
        void this.run(key, 'Pulling', () => this.pull());
        return true;
      case 'pj-push': {
        const message = this.value('git-message');
        void this.run(key, 'Committing', () => this.push(message));
        return true;
      }
      case 'pj-theirs':
      case 'pj-mine':
        void this.run(key, 'Settling', () => this.settle([b.dataset.path!], act === 'pj-theirs'));
        return true;
      case 'pj-theirs-all':
      case 'pj-mine-all':
        void this.run(key, 'Settling', () => this.settle(this.git!.status.filter((x) => x.status === 'both').map((x) => x.path), act === 'pj-theirs-all'));
        return true;
      case 'pj-diff': {
        const p = b.dataset.path!;
        if (this.shown.has(p)) this.shown.delete(p);
        else {
          this.shown.add(p);
          const sha = this.git?.there[p];
          if (sha && !this.blobs.has(sha))
            void this.blob(sha)
              .catch((e: unknown) => {
                this.blobs.set(sha, `-- ${e instanceof Error ? e.message : String(e)}`);
              })
              .then(() => this.host.open(this.host.selected()));
        }
        this.host.open(key);
        return true;
      }
    }
    return false;
  }

  /** A change in one of its fields (a file picked, a side chosen); false if it is not one. */
  onChange(e: Event): boolean {
    const el = e.target as HTMLInputElement;
    const name = el.dataset?.pj;
    if (!name) return false;
    const key = this.host.selected();
    const d = this.host.draft();
    if (name === 'side-new') this.sideNew = el.value as LuaModuleDef['side'];
    else if (name === 'mod-files' || name === 'mod-folder')
      void this.run(key, 'Reading', async () => {
        const { files, folder } = await readPicked(el.files);
        const got = modulesFromFiles(files, folder || name === 'mod-folder');
        this.say(key, this.added(d, got.modules, got.skipped));
        this.host.remount(key);
      });
    else if (name === 'proj-zip' || name === 'proj-folder')
      void this.run(key, 'Reading', async () => {
        const { files } = await readPicked(el.files);
        if (!files.length) return;
        const r = applyProject(d, files);
        if (r.changed.length || r.cleared.length || r.added.length) this.host.changed();
        const n = this.reportText(r);
        this.say(key, n.text, n.tone);
        this.host.remount(key);
      });
    return true;
  }

  /** The saved connection for this engine, to fill the form when the panel opens. */
  restore(): void {
    const s = this.saved();
    if (s && !this.git) this.gitForm = { repo: s.repo, branch: s.branch, dir: s.dir };
  }
}
