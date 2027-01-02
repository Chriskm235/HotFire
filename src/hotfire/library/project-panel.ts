/**
 * The script panel's module tools: adding Lua modules (empty, from files, from a URL or GitHub) and
 * fetching an imported one again. The whole spec as files, and GitHub, are on the Engine tab
 * (spec-project-panel.ts), whose GitHub token this uses to read a repository.
 */
import type { EngineSpec, LuaModuleDef } from '../../shared/spec/types';
import { help } from '../../shared/help';
import { GitHub } from './github';
import { addModules, modulesFromFiles, modulesFromUrl, updatedModule, type ModuleCandidate } from './lua-import';
import type { ProjectFile } from './script-project';
import { savedToken } from './spec-project-panel';
import { readZip } from './zip';

export interface ProjectHost {
  draft(): EngineSpec;
  changed(): void;
  /** Show an item of the list again (its form follows the state) */
  open(key: string): void;
  /** Draw the whole panel again (the list changed) */
  remount(key: string): void;
  /** Which item is open */
  selected(): string;
}

type Note = { text: string; tone: '' | 'bad' | 'warn' };

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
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

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export class ProjectTools {
  private notes = new Map<string, Note>();
  private busy = '';
  private sideNew: LuaModuleDef['side'] = 'both';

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
    return key === 'mod:add' ? this.addForm() : '';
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

  private value(name: string): string {
    const el = document.querySelector<HTMLInputElement>(`.scripts-head [data-pj="${name}"]`);
    return el?.type === 'checkbox' ? (el.checked ? '1' : '') : (el?.value.trim() ?? '');
  }

  private gh(): GitHub {
    return new GitHub(savedToken().token);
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
    return true;
  }
}
