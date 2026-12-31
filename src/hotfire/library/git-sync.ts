/**
 * Keeping the scripts project in step with a folder of a GitHub repository: a three-way comparison
 * of each file as it is here, as it is on GitHub, and as it was when the two last agreed (the base:
 * the commit last pulled or pushed, and each file's blob SHA in it), kept in this browser.
 *
 * A file changed only here is pushed; changed only on GitHub, pulled; changed on both, a conflict
 * the user settles file by file (take GitHub's, or keep this one and push it over GitHub's).
 */

export interface SyncBase {
  /** The commit the base is */
  commit: string;
  /** Each file's blob SHA at that commit, by its path in the folder */
  files: Record<string, string>;
}

export type SyncStatus = 'local' | 'remote' | 'both';

export interface FileSync {
  path: string;
  status: SyncStatus;
  /** Blob SHAs here, on GitHub and at the base; absent: no such file there */
  here?: string;
  there?: string;
  base?: string;
}

/**
 * Which files differ, and how. `here`: the project's files; `there`: the folder's on GitHub. Files
 * on GitHub that are not part of a project (a LICENSE, CI) are left alone: only `.lua` files and
 * the manifest there count, with every file the project has.
 */
export function syncStatus(here: Record<string, string>, there: Record<string, string>, base: SyncBase | null): FileSync[] {
  const counts = (p: string) => p in here || p.endsWith('.lua') || p === 'hotfire.json';
  const paths = [...new Set([...Object.keys(here), ...Object.keys(there).filter(counts)])].sort();
  const out: FileSync[] = [];
  for (const path of paths) {
    const h = here[path];
    const t = there[path];
    if (h === t) continue;
    const b = base?.files[path];
    // no base: never synced (a first connection), so nothing says which side is newer
    const status: SyncStatus = !base ? (t === undefined ? 'local' : h === undefined ? 'remote' : 'both') : h === b ? 'remote' : t === b ? 'local' : 'both';
    out.push({ path, status, here: h, there: t, base: b });
  }
  return out;
}

/** The base once the files in `done` agree with GitHub at `commit`; a conflict left open keeps its old base. */
export function nextBase(old: SyncBase | null, commit: string, there: Record<string, string>, open: string[]): SyncBase {
  const files: Record<string, string> = { ...there };
  for (const p of open) {
    const b = old?.files[p];
    if (b === undefined) delete files[p];
    else files[p] = b;
  }
  return { commit, files };
}

/** A file the same here and on GitHub has that as its base: what either side changes next is that side's change. */
export function withAgreed(base: SyncBase | null, commit: string, here: Record<string, string>, there: Record<string, string>): SyncBase | null {
  const agreed = Object.keys(here).filter((p) => here[p] === there[p]);
  if (!agreed.length) return base;
  const out: SyncBase = base ? { commit: base.commit, files: { ...base.files } } : { commit, files: {} };
  for (const p of agreed) out.files[p] = there[p];
  return out;
}

export interface DiffLine {
  op: ' ' | '-' | '+';
  text: string;
  /** Line numbers in the old and the new text */
  a?: number;
  b?: number;
}

/**
 * A line diff of two texts (longest common subsequence), as hunks with `context` lines around each
 * change; a gap between hunks is a line with op ' ' and text '…'. Texts too large to compare line
 * by line come back as all of one removed and all of the other added.
 */
export function lineDiff(oldText: string, newText: string, context = 2): DiffLine[] {
  const a = oldText === '' ? [] : oldText.replace(/\n$/, '').split('\n');
  const b = newText === '' ? [] : newText.replace(/\n$/, '').split('\n');
  // trim the common start and end: most edits are small
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const am = a.slice(s, a.length - e);
  const bm = b.slice(s, b.length - e);
  const all: DiffLine[] = [];
  for (let i = 0; i < s; i++) all.push({ op: ' ', text: a[i], a: i + 1, b: i + 1 });
  if (am.length * bm.length > 4_000_000) {
    am.forEach((t, i) => all.push({ op: '-', text: t, a: s + i + 1 }));
    bm.forEach((t, i) => all.push({ op: '+', text: t, b: s + i + 1 }));
  } else {
    const n = am.length;
    const m = bm.length;
    // lcs[i][j]: the longest common subsequence of am[i..] and bm[j..]
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = am[i] === bm[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) {
        all.push({ op: ' ', text: am[i], a: s + i + 1, b: s + j + 1 });
        i++;
        j++;
      } else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) {
        all.push({ op: '-', text: am[i], a: s + i + 1 });
        i++;
      } else {
        all.push({ op: '+', text: bm[j], b: s + j + 1 });
        j++;
      }
    }
  }
  for (let k = 0; k < e; k++) all.push({ op: ' ', text: a[a.length - e + k], a: a.length - e + k + 1, b: b.length - e + k + 1 });
  // keep the changes and `context` lines around each
  const keep = all.map(() => false);
  all.forEach((l, k) => {
    if (l.op === ' ') return;
    for (let q = Math.max(0, k - context); q <= Math.min(all.length - 1, k + context); q++) keep[q] = true;
  });
  const out: DiffLine[] = [];
  let gap = false;
  all.forEach((l, k) => {
    if (keep[k]) {
      if (gap && out.length) out.push({ op: ' ', text: '…' });
      gap = false;
      out.push(l);
    } else gap = true;
  });
  return out;
}
