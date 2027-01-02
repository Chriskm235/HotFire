/**
 * The Engine tab's project tools: the whole spec as a project of plain-text files
 * (shared/spec/project.ts), exported and imported as a zip or a folder, and kept in step with a
 * folder of a GitHub repository (pull, see what changed, commit and push), all from the page.
 * The single-file bundle (.hotfire.json) is still offered, and read.
 *
 * A GitHub token is kept in this browser only (this session's storage, or the browser's if
 * "remember" is ticked) and sent only to api.github.com: never into the spec, an export or a commit.
 */
import type { EngineSpec } from '../../shared/spec/types';
import { isGenerated, isProjectPath, isSeedOnly, normalise, specFromFiles, type ProjectFile } from '../../shared/spec/project';
import { bundleFileName, serializeBundle } from '../../shared/spec/validate';
import { help } from '../../shared/help';
import { GitHub, gitBlobSha, parseGitHubUrl, type HeadInfo, type RepoRef } from './github';
import { projectFiles, type Defined } from './script-project';
import { lineDiff, nextBase, syncStatus, withAgreed, type FileSync, type SyncBase } from './git-sync';
import { makeZip, readZip } from './zip';

export interface SpecProjectHost {
  draft(): EngineSpec;
  /** The draft if it passes the checks, else null (export and push need one that does) */
  valid(): EngineSpec | null;
  /** Put a spec read from files in the draft (shown with its problems, if it has any) */
  replace(spec: EngineSpec): void;
  /** Load a single-file bundle's text */
  importBundle(text: string, name: string): void;
  defined(): Promise<Defined>;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const TOKEN_KEY = 'hotfire.github.token';
const syncKey = (spec: EngineSpec) => `hotfire.spec-git.${spec.id}`;
const LAST_KEY = 'hotfire.spec-git.last';
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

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

/** Every file a picker gave, a zip opened into its files. */
async function readPicked(list: File[]): Promise<ProjectFile[]> {
  const files: ProjectFile[] = [];
  for (const f of list) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    if (/\.zip$/i.test(f.name)) files.push(...(await readZip(new Uint8Array(await f.arrayBuffer()))));
    else files.push({ path: rel || f.name, text: await f.text() });
  }
  return files;
}

function download(name: string, bytes: Uint8Array | string, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Which differences to show. HotFire writes the editor configs from the spec, so GitHub's copy of
 * one is never taken: a difference there is always this side's. A README is written only where the
 * folder has none, so one there (perhaps written by hand) is left alone.
 */
export function projectStatus(here: Record<string, string>, there: Record<string, string>, base: SyncBase | null): FileSync[] {
  const h = { ...here };
  const t: Record<string, string> = {};
  for (const [p, sha] of Object.entries(there)) if (isProjectPath(p) || p in h) t[p] = sha;
  for (const p of Object.keys(h))
    if (isSeedOnly(p) && p in t) {
      delete h[p];
      delete t[p];
    }
  return syncStatus(h, t, base).map((x) => (isGenerated(x.path) ? { ...x, status: 'local' as const } : x));
}

export class SpecProjectPanel {
  private el: HTMLElement | null = null;
  private note: Note | null = null;
  private busy = '';
  private git: GitState | null = null;
  /** Files whose diff is shown, and the text of GitHub's blobs read so far */
  private shown = new Set<string>();
  private blobs = new Map<string, string>();
  private form = (() => {
    try {
      const raw = localStorage.getItem(LAST_KEY);
      return raw ? (JSON.parse(raw) as { repo: string; branch: string; dir: string }) : { repo: '', branch: '', dir: '' };
    } catch {
      return { repo: '', branch: '', dir: '' };
    }
  })();

  constructor(private readonly host: SpecProjectHost) {
    const s = this.saved();
    if (s) this.form = { repo: s.repo, branch: s.branch, dir: s.dir };
  }

  /** Draw into `el` (the tab re-renders it), and see again what differs from GitHub. */
  mount(el: HTMLElement): void {
    this.el = el;
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('change', (e) => this.onChange(e));
    this.draw();
    void this.recount();
  }

  private draw(): void {
    if (this.el) this.el.innerHTML = this.html();
  }

  private say(text: string, tone: Note['tone'] = ''): void {
    this.note = { text, tone };
  }

  private noteHtml(): string {
    if (this.busy) return `<p class="lib-note" role="status">${esc(this.busy)}…</p>`;
    const n = this.note;
    return n?.text ? `<p class="lib-note${n.tone ? ` ${n.tone}` : ''}" role="status">${esc(n.text)}</p>` : '';
  }

  /** Run a step that waits on files or the network, saying so meanwhile; an error goes in the note. */
  private async run(doing: string, step: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = doing;
    this.note = null;
    this.draw();
    try {
      await step();
    } catch (e) {
      this.say(e instanceof Error ? e.message : String(e), 'bad');
    } finally {
      this.busy = '';
      this.draw();
    }
  }

  private html(): string {
    const d = this.host.draft();
    const off = this.busy ? ' disabled' : '';
    const files = `
      <h3>Project ${help('The spec as a folder of plain-text files, made for git: <code>hotfire.json</code> (the engine), <code>channels/</code> (groups, sensors, derived channels, constants), <code>schematic/</code> (the drawing, its parts, lines and sensor bubbles), <code>failures/</code> (one file per failure mode and per rule), <code>simulation/</code> (the Game Master\'s sequence and presets), and <code>lua/</code>: every script as its own Lua project, with what lua-language-server and luacheck need. A change to one rule or one script is a change to one file. <b>Import</b> takes a project (a zip or a folder) or a single <code>.hotfire.json</code> file into the editor, problems and all.')}</h3>
      <div class="inline-row proj-row">
        <button type="button" data-pjs="export-zip"${off} title="Download the draft as a project of files, zipped">Export ${esc(d.id)}.zip</button>
        <button type="button" data-pjs="export-one"${off} title="Download the draft as one .hotfire.json file">Export one file</button>
        <label class="lib-file"><input type="file" data-pjs="import-files" accept=".zip,.json" /> <span>Import a zip or file…</span></label>
        <label class="lib-file"><input type="file" data-pjs="import-folder" webkitdirectory /> <span>Import a folder…</span></label>
      </div>`;
    return `${files}${this.gitHtml()}${this.noteHtml()}`;
  }

  // ── GitHub ─────────────────────────────────────────────────────────────────
  private gitHtml(): string {
    const g = this.git;
    const { token, remembered } = savedToken();
    const f = g ? { repo: `${g.repo.owner}/${g.repo.repo}`, branch: g.branch, dir: g.dir } : this.form;
    const off = this.busy ? ' disabled' : '';
    const head = `<h3>GitHub ${help('Keep the project in a folder of a GitHub repository: <b>Pull</b> takes what changed there, <b>Commit and push</b> sends what changed here, and each file shows its changes. A file changed on both sides is settled file by file. Only the project\'s files there are read (<code>hotfire.json</code>, <code>channels/</code>, <code>schematic/</code>, <code>failures/</code>, <code>simulation/</code>, <code>lua/</code>); anything else in the repository is left alone. The editor configs under <code>lua/</code> are written from the spec, and a README only where there is none.')}</h3>`;
    const conn = `
      <div class="inline-row proj-row">
        <label class="lf w-l mono"><span>Repository</span><input class="field" data-pjs-v="repo" value="${esc(f.repo)}" placeholder="owner/repo or its URL" spellcheck="false" aria-label="Repository" /></label>
        <label class="lf w-m mono"><span>Branch</span><input class="field" data-pjs-v="branch" value="${esc(f.branch)}" placeholder="its default" spellcheck="false" aria-label="Branch" /></label>
        <label class="lf w-m mono"><span>Folder</span><input class="field" data-pjs-v="dir" value="${esc(f.dir)}" placeholder="the top" spellcheck="false" aria-label="Folder" /></label>
        <label class="lf w-l"><span>Token ${help('A fine-grained personal access token (github.com → Settings → Developer settings) for this one repository, with <b>Contents: read and write</b>. It is kept in this browser and sent only to api.github.com. A public repository can be read without one.')}</span><input class="field" type="password" data-pjs-v="token" placeholder="${token ? 'kept in this browser' : 'github_pat_…'}" autocomplete="off" spellcheck="false" aria-label="Token" /></label>
        <label class="lf-check"><input type="checkbox" data-pjs-v="remember"${remembered ? ' checked' : ''} /> remember</label>
        <button type="button" data-pjs="connect"${off}>${g ? 'Refresh' : 'Connect'}</button>
        ${token ? `<button type="button" data-pjs="forget" title="Remove the token from this browser">Forget token</button>` : ''}
      </div>`;
    if (!g) return head + conn;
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
          ? `<button type="button" data-pjs="theirs" data-path="${esc(x.path)}" title="Take GitHub's version of this file">Take GitHub's</button><button type="button" data-pjs="mine" data-path="${esc(x.path)}" title="Keep this one, to push over GitHub's">Keep mine</button>`
          : '';
      return `<li class="git-file st-${x.status}"><button type="button" class="git-path" data-pjs="diff" data-path="${esc(x.path)}" aria-expanded="${this.shown.has(x.path)}"><span class="git-glyph" aria-hidden="true">${glyph}</span><code>${esc(x.path)}</code><span class="git-what">${label}</span></button>${fix}${this.shown.has(x.path) ? this.diffHtml(x) : ''}</li>`;
    };
    const status = g.status.length ? `<ul class="git-files">${[...both, ...pull, ...push].map(row).join('')}</ul>` : `<p class="muted">The same as GitHub.</p>`;
    return `${head}${conn}
      <p class="git-head"><a href="https://github.com/${esc(g.repo.owner)}/${esc(g.repo.repo)}/tree/${esc(g.head.commit)}${g.dir ? `/${esc(g.dir)}` : ''}" target="_blank" rel="noopener">${esc(g.repo.owner)}/${esc(g.repo.repo)}</a> · ${esc(g.branch)} at <code title="${esc(g.head.commit)}">${esc(g.head.commit.slice(0, 7))}</code> <span class="muted">${esc(g.head.message.split('\n')[0])} · ${esc(g.head.author)}, ${esc(new Date(g.head.date).toLocaleString())}</span></p>
      ${status}
      <div class="inline-row proj-row">
        <button type="button" data-pjs="pull"${pull.length && !this.busy ? '' : ' disabled'}>↓ Pull ${pull.length || ''}</button>
        <label class="lf grow"><span>Commit message</span><input class="field" data-pjs-v="message" placeholder="Update ${esc(this.host.draft().id)}" aria-label="Commit message" /></label>
        <button type="button" data-pjs="push"${push.length && !this.busy ? '' : ' disabled'}>↑ Commit and push ${push.length || ''}</button>
        ${both.length > 1 ? `<button type="button" data-pjs="theirs-all">Take all GitHub's</button><button type="button" data-pjs="mine-all">Keep all mine</button>` : ''}
      </div>`;
  }

  private diffHtml(x: FileSync): string {
    const theirs = x.there === undefined ? '' : this.blobs.get(x.there);
    if (theirs === undefined) return '<pre class="git-diff muted">Reading…</pre>';
    const mine = x.here === undefined ? '' : (this.git?.local.get(x.path) ?? '');
    const lines = lineDiff(theirs, mine);
    if (!lines.length) return '<pre class="git-diff muted">Only the line endings differ.</pre>';
    const num = (n?: number) => (n === undefined ? '' : String(n));
    return `<pre class="git-diff" aria-label="GitHub's version, then this one">${lines.map((l) => `<span class="d${l.op === '+' ? 'a' : l.op === '-' ? 'd' : 'c'}"><i>${num(l.a)}</i><i>${num(l.b)}</i>${l.op === ' ' ? ' ' : l.op} ${esc(l.text)}</span>`).join('')}</pre>`;
  }

  private value(name: string): string {
    const el = this.el?.querySelector<HTMLInputElement>(`[data-pjs-v="${name}"]`);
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
      localStorage.setItem(LAST_KEY, JSON.stringify({ repo: s.repo, branch: s.branch, dir: s.dir }));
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
    this.form = { repo: v.repo, branch: v.branch, dir: v.dir };
    const parsed = parseGitHubUrl(v.repo);
    if (!parsed) throw new Error('Give the repository as owner/repo, or its github.com URL');
    saveToken(v.token || savedToken().token, v.remember);
    const gh = this.gh();
    const repo = { owner: parsed.owner, repo: parsed.repo };
    const branch = v.branch || parsed.ref || (await gh.defaultBranch(repo));
    const dir = (v.dir || (parsed.kind === 'dir' ? parsed.path : '')).replace(/^\/+|\/+$/g, '');
    this.form = { repo: `${repo.owner}/${repo.repo}`, branch, dir };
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
    this.git = { repo, branch, dir, head, there, here, local, base, status: projectStatus(here, there, base) };
    this.save(this.git);
    if (!Object.keys(there).some(isProjectPath)) this.say('The folder has no project on GitHub yet: Commit and push puts this one there.');
  }

  /** Recount what differs after the spec changed here (cheap: GitHub is not asked). */
  async recount(): Promise<void> {
    const g = this.git;
    if (!g || this.busy) return;
    const { local, here } = await this.local();
    const status = projectStatus(here, g.there, g.base);
    g.local = local;
    g.here = here;
    if (JSON.stringify(status) === JSON.stringify(g.status)) return;
    g.status = status;
    this.draw();
  }

  private async blob(sha: string): Promise<string> {
    let t = this.blobs.get(sha);
    if (t === undefined) {
      t = await this.gh().blob(this.git!.repo, sha);
      this.blobs.set(sha, t);
    }
    return t;
  }

  /**
   * The spec with GitHub's version of these files: the project here, those files swapped for (or,
   * deleted there, taken out like) GitHub's, read back. Nothing changes if the result cannot be read.
   */
  private async take(paths: string[]): Promise<void> {
    const g = this.git!;
    const files = new Map(g.local);
    for (const p of paths) {
      if (isGenerated(p)) continue;
      const sha = g.there[p];
      if (sha === undefined) files.delete(p);
      else files.set(p, await this.blob(sha));
    }
    const r = specFromFiles([...files].map(([path, text]) => ({ path, text })));
    if (!r.spec || r.errors.length) throw new Error(`GitHub's files do not make a spec: ${r.errors.slice(0, 3).join('; ')}${r.errors.length > 3 ? ` (and ${r.errors.length - 3} more)` : ''}. Nothing was changed.`);
    this.host.replace(r.spec);
  }

  private async pull(): Promise<void> {
    const g = this.git!;
    const paths = g.status.filter((x) => x.status === 'remote').map((x) => x.path);
    await this.take(paths);
    const open = g.status.filter((x) => x.status === 'both').map((x) => x.path);
    g.base = nextBase(g.base, g.head.commit, g.there, open);
    this.save(g);
    await this.refresh(g.repo, g.branch, g.dir);
    this.say(`Pulled ${plural(paths.length, 'file')} into the draft: Apply runs it.`);
  }

  private async push(typed: string): Promise<void> {
    const g = this.git!;
    if (!this.host.valid()) throw new Error('The draft has problems (listed at the top): fix them before pushing it.');
    const out = g.status.filter((x) => x.status === 'local');
    const changes = out.map((x) => ({ path: x.path, text: x.here === undefined ? null : (g.local.get(x.path) ?? '') }));
    const message = typed || `Update ${this.host.draft().id}`;
    const sha = await this.gh().commit(g.repo, g.branch, g.head, g.dir, changes, message);
    const open = g.status.filter((x) => x.status === 'both').map((x) => x.path);
    await this.refresh(g.repo, g.branch, g.dir, open);
    this.say(`Pushed ${plural(changes.length, 'file')} as ${sha.slice(0, 7)}.`);
  }

  /** Settle a conflict: GitHub's version here, or this one marked to push over it. */
  private async settle(paths: string[], theirs: boolean): Promise<void> {
    const g = this.git!;
    if (theirs) await this.take(paths);
    g.base ??= { commit: g.head.commit, files: {} };
    for (const p of paths) {
      if (g.there[p] === undefined) delete g.base.files[p];
      else g.base.files[p] = g.there[p];
    }
    const { local, here } = await this.local();
    g.local = local;
    g.here = here;
    g.base = withAgreed(g.base, g.head.commit, here, g.there);
    g.status = projectStatus(here, g.there, g.base);
    this.save(g);
  }

  // ── files ──────────────────────────────────────────────────────────────────
  /** Files picked or dropped: one .hotfire.json file is a bundle; anything else, a project. */
  private async import(files: ProjectFile[]): Promise<void> {
    if (!files.length) return;
    const jsons = files.filter((f) => f.path.endsWith('.json'));
    if (files.length === 1 && jsons.length === 1 && !normalise(files).files.some((f) => f.path === 'hotfire.json')) {
      this.host.importBundle(files[0].text, files[0].path);
      return;
    }
    const r = specFromFiles(files);
    if (!r.spec) throw new Error(`Not a HotFire engine project: ${r.errors.join('; ') || 'there is no hotfire.json'}.`);
    this.host.replace(r.spec);
    const odd = [r.errors.length ? `${plural(r.errors.length, 'problem')} reading it: ${r.errors.slice(0, 3).join('; ')}` : '', r.ignored.length ? `${plural(r.ignored.length, 'file')} that are not part of a project left out (${r.ignored.slice(0, 3).join(', ')}${r.ignored.length > 3 ? ', …' : ''})` : ''].filter(Boolean);
    this.say(`Imported ${r.spec.name || r.spec.id} into the draft.${odd.length ? ` ${odd.join('. ')}.` : ''}`, r.errors.length ? 'warn' : '');
  }

  // ── events ─────────────────────────────────────────────────────────────────
  private onClick(e: Event): void {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-pjs]');
    if (!b || b.tagName === 'INPUT') return;
    const act = b.dataset.pjs!;
    switch (act) {
      case 'export-zip':
      case 'export-one': {
        const spec = this.host.valid();
        if (!spec) {
          this.say('The draft has problems (listed at the top): fix them before exporting it.', 'bad');
          this.draw();
          return;
        }
        if (act === 'export-one') return download(bundleFileName(spec), serializeBundle(spec), 'application/json');
        void this.run('Packing', async () => {
          const files = projectFiles(spec, await this.host.defined());
          // under one folder, so unzipping makes the project's folder
          download(`${spec.id}.zip`, await makeZip(files.map((f) => ({ path: `${spec.id}/${f.path}`, text: f.text }))), 'application/zip');
          this.say(`Exported ${plural(files.length, 'file')}.`);
        });
        return;
      }
      case 'connect': {
        const v = { repo: this.value('repo'), branch: this.value('branch'), dir: this.value('dir'), token: this.value('token'), remember: !!this.value('remember') };
        void this.run('Reading GitHub', () => this.connect(v));
        return;
      }
      case 'forget':
        saveToken('', false);
        this.say('The token is removed from this browser.');
        this.draw();
        return;
      case 'pull':
        void this.run('Pulling', () => this.pull());
        return;
      case 'push': {
        const message = this.value('message');
        void this.run('Committing', () => this.push(message));
        return;
      }
      case 'theirs':
      case 'mine':
        void this.run('Settling', () => this.settle([b.dataset.path!], act === 'theirs'));
        return;
      case 'theirs-all':
      case 'mine-all':
        void this.run('Settling', () => this.settle(this.git!.status.filter((x) => x.status === 'both').map((x) => x.path), act === 'theirs-all'));
        return;
      case 'diff': {
        const p = b.dataset.path!;
        if (this.shown.has(p)) this.shown.delete(p);
        else {
          this.shown.add(p);
          const sha = this.git?.there[p];
          if (sha && !this.blobs.has(sha))
            void this.blob(sha)
              .catch((err: unknown) => {
                this.blobs.set(sha, `${err instanceof Error ? err.message : String(err)}`);
              })
              .then(() => this.draw());
        }
        this.draw();
        return;
      }
    }
  }

  private onChange(e: Event): void {
    const el = e.target as HTMLInputElement;
    const act = el.dataset?.pjs;
    if (act !== 'import-files' && act !== 'import-folder') return;
    const list = Array.from(el.files ?? []);
    void this.run('Reading', async () => {
      await this.import(await readPicked(list));
    });
    el.value = '';
  }
}
