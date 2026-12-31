/**
 * Just enough of GitHub's REST API for HotFire's scripts, from the page itself (api.github.com
 * answers browsers directly, so no server or proxy is involved): read a branch's files at a commit,
 * commit changed files on top of it, and resolve a branch or tag to the commit it is at. A token
 * (a fine-grained personal access token with Contents read and write on the one repository) is
 * sent only to api.github.com; a public repository can be read without one.
 */

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface TreeEntry {
  path: string;
  /** The git blob's SHA-1 */
  sha: string;
  size: number;
}

export interface HeadInfo {
  commit: string;
  tree: string;
  message: string;
  date: string;
  author: string;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A GitHub API error, with the status and what GitHub said. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const API = 'https://api.github.com';

/** UTF-8 text to base64 and back, for the blob API. */
export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function fromBase64(b64: string): string {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** The SHA-1 git gives a file's content ("blob <bytes>\0<content>"), so a file can be compared with GitHub's without fetching it. */
export async function gitBlobSha(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const enc = encodeURIComponent;
const encPath = (p: string) => p.split('/').map(enc).join('/');

export class GitHub {
  constructor(
    private readonly token = '',
    private readonly fetchFn: Fetch = (i, o) => fetch(i, o),
  ) {}

  private async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (init.body) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchFn(`${API}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
    } catch (e) {
      throw new GitHubError(0, `GitHub could not be reached (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = ((await res.json()) as { message?: string }).message ?? msg;
      } catch {
        /* no JSON */
      }
      throw new GitHubError(res.status, explain(res.status, msg, !!this.token));
    }
    return (await res.json()) as T;
  }

  /** The commit a branch, tag or SHA is at. */
  async resolve(r: RepoRef, ref: string): Promise<string> {
    return (await this.api<{ sha: string }>(`/repos/${enc(r.owner)}/${enc(r.repo)}/commits/${enc(ref)}`)).sha;
  }

  /** A branch's newest commit: its SHA, its tree, and who made it when, saying what. */
  async head(r: RepoRef, branch: string): Promise<HeadInfo> {
    const c = await this.api<{ sha: string; commit: { message: string; tree: { sha: string }; author: { name: string; date: string } } }>(`/repos/${enc(r.owner)}/${enc(r.repo)}/commits/${enc(branch)}`);
    return { commit: c.sha, tree: c.commit.tree.sha, message: c.commit.message, date: c.commit.author.date, author: c.commit.author.name };
  }

  /** The repository's default branch. */
  async defaultBranch(r: RepoRef): Promise<string> {
    return (await this.api<{ default_branch: string }>(`/repos/${enc(r.owner)}/${enc(r.repo)}`)).default_branch;
  }

  /** Every file of a tree (recursively), under `dir` ('' for all), with paths relative to it. */
  async files(r: RepoRef, tree: string, dir = ''): Promise<TreeEntry[]> {
    const t = await this.api<{ tree: Array<{ path: string; type: string; sha: string; size?: number }>; truncated: boolean }>(`/repos/${enc(r.owner)}/${enc(r.repo)}/git/trees/${enc(tree)}?recursive=1`);
    if (t.truncated) throw new GitHubError(0, 'The repository is too large for GitHub to list in one go: keep the scripts in a smaller repository');
    const pre = dir ? `${dir.replace(/\/+$/, '')}/` : '';
    return t.tree.filter((e) => e.type === 'blob' && e.path.startsWith(pre)).map((e) => ({ path: e.path.slice(pre.length), sha: e.sha, size: e.size ?? 0 }));
  }

  /** A blob's text. */
  async blob(r: RepoRef, sha: string): Promise<string> {
    const b = await this.api<{ content: string; encoding: string }>(`/repos/${enc(r.owner)}/${enc(r.repo)}/git/blobs/${enc(sha)}`);
    return b.encoding === 'base64' ? fromBase64(b.content) : b.content;
  }

  /** A file's text at a commit, or a folder's files (one level). */
  async contents(r: RepoRef, path: string, ref: string): Promise<{ file: string } | { dir: Array<{ path: string; type: string }> }> {
    const c = await this.api<{ content?: string; encoding?: string } | Array<{ path: string; type: string }>>(`/repos/${enc(r.owner)}/${enc(r.repo)}/contents/${encPath(path)}?ref=${enc(ref)}`);
    if (Array.isArray(c)) return { dir: c.map((x) => ({ path: x.path, type: x.type })) };
    return { file: c.encoding === 'base64' ? fromBase64(c.content ?? '') : (c.content ?? '') };
  }

  /** The repository's licence as GitHub names it (an SPDX id such as "MIT"), or ''. */
  async license(r: RepoRef): Promise<string> {
    try {
      const l = await this.api<{ license?: { spdx_id?: string } }>(`/repos/${enc(r.owner)}/${enc(r.repo)}/license`);
      const id = l.license?.spdx_id ?? '';
      return id === 'NOASSERTION' ? '' : id;
    } catch {
      return '';
    }
  }

  /**
   * Commit files on top of `parent` (the branch's head, as last read) and move the branch to it.
   * `text: null` deletes a file. GitHub refuses if the branch has moved on since: read it again.
   */
  async commit(r: RepoRef, branch: string, parent: HeadInfo, dir: string, changes: Array<{ path: string; text: string | null }>, message: string): Promise<string> {
    const pre = dir ? `${dir.replace(/\/+$/, '')}/` : '';
    const repo = `/repos/${enc(r.owner)}/${enc(r.repo)}`;
    const tree = await this.api<{ sha: string }>(`${repo}/git/trees`, {
      method: 'POST',
      body: JSON.stringify({
        base_tree: parent.tree,
        tree: changes.map((c) => (c.text === null ? { path: pre + c.path, mode: '100644', type: 'blob', sha: null } : { path: pre + c.path, mode: '100644', type: 'blob', content: c.text })),
      }),
    });
    const commit = await this.api<{ sha: string }>(`${repo}/git/commits`, { method: 'POST', body: JSON.stringify({ message, tree: tree.sha, parents: [parent.commit] }) });
    await this.api(`${repo}/git/refs/heads/${encPath(branch)}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha, force: false }) });
    return commit.sha;
  }
}

/** GitHub's answer, in words that say what to do. */
function explain(status: number, msg: string, withToken: boolean): string {
  if (status === 401) return 'GitHub did not accept the token: check it, or make a new one';
  if (status === 403 && /rate limit/i.test(msg)) return withToken ? 'GitHub\'s rate limit for this token is used up: wait a while' : 'GitHub\'s limit for reading without a token is used up: add a token';
  if (status === 403) return `GitHub refused: the token needs Contents read${withToken ? ' and write' : ''} on this repository (${msg})`;
  if (status === 404) return withToken ? 'No such repository, branch or file, or the token cannot see it' : 'No such repository, branch or file (a private repository needs a token)';
  if (status === 409) return 'The repository is empty: give it a first commit (a README) on GitHub, then connect again';
  if (status === 422 && /fast.forward|not a fast/i.test(msg)) return 'The branch has moved on since it was read: refresh and push again';
  return `GitHub answered ${status}: ${msg}`;
}

/** owner/repo, a branch or tag, and a path, from a github.com or raw.githubusercontent.com URL (or "owner/repo"). */
export function parseGitHubUrl(input: string): (RepoRef & { ref?: string; path: string; kind: 'repo' | 'file' | 'dir' }) | null {
  const u = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  let m = /^(?:https?:\/\/)?raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(u);
  if (m) return { owner: m[1], repo: m[2], ref: decodeURIComponent(m[3]), path: decodeURIComponent(m[4]), kind: 'file' };
  m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/]+)(?:\/(blob|tree)\/([^/]+)(?:\/(.+))?)?$/.exec(u);
  if (m) return { owner: m[1], repo: m[2], ref: m[4] ? decodeURIComponent(m[4]) : undefined, path: m[5] ? decodeURIComponent(m[5]) : '', kind: m[3] === 'blob' ? 'file' : m[3] === 'tree' && m[5] ? 'dir' : 'repo' };
  m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(u);
  if (m) return { owner: m[1], repo: m[2], path: '', kind: 'repo' };
  return null;
}
