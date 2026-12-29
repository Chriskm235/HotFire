/**
 * Edits to a spec's failure library that touch more than one field: adding, duplicating, moving and
 * deleting rules, candidates, failure modes and their knobs, and renaming a failure mode. A failure
 * mode is named from three other places (rule candidates, the simulation's presets and the
 * schematic's parts), so renaming one renames it there too, and deleting one removes those mentions.
 * No DOM here: suite 19 tests it directly.
 */
import type { CandidateDef, EngineSpec, FailureModeDef, RuleDef, SymptomParam } from '../../shared/spec/types';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** `base`, or `base-2`, `base-3`, … whichever is not taken. */
export function freshId(base: string, taken: Iterable<string>): string {
  const t = new Set(taken);
  if (!t.has(base)) return base;
  let n = 2;
  while (t.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** The spec's failure library, made empty if it has none. */
export function ensureLibrary(spec: EngineSpec): NonNullable<EngineSpec['failures']> {
  spec.failures ??= { modes: [], rules: [] };
  return spec.failures;
}

export function addMode(spec: EngineSpec): number {
  const f = ensureLibrary(spec);
  f.modes.push({ id: freshId('new-failure', f.modes.map((m) => m.id)), name: 'New failure', category: 'Other', summary: '' });
  return f.modes.length - 1;
}

export function addRule(spec: EngineSpec): number {
  const f = ensureLibrary(spec);
  const ch = spec.sensors.find((s) => s.id !== spec.roles.firingCommand)?.id ?? spec.sensors[0]?.id ?? '';
  f.rules.push({ id: freshId('new-rule', f.rules.map((r) => r.id)), title: 'New rule', channels: ch ? [ch] : [], persist: 0.2, check: 'return 0', candidates: [] });
  return f.rules.length - 1;
}

/** A copy of rule i, just after it, with an id of its own. */
export function duplicateRule(spec: EngineSpec, i: number): number {
  const f = ensureLibrary(spec);
  const r = clone(f.rules[i]);
  const ids = f.rules.map((x) => x.id);
  r.id = r.id.includes('{ch}') ? freshId(r.id.replace('{ch}', 'copy:{ch}'), ids) : freshId(`${r.id}-copy`, ids);
  r.title = `${r.title} (copy)`;
  f.rules.splice(i + 1, 0, r);
  return i + 1;
}

/** Move rule i by d places; its new index. */
export function moveRule(spec: EngineSpec, i: number, d: number): number {
  const rules = ensureLibrary(spec).rules;
  const j = Math.max(0, Math.min(rules.length - 1, i + d));
  const [r] = rules.splice(i, 1);
  rules.splice(j, 0, r);
  return j;
}

export function deleteRule(spec: EngineSpec, i: number): void {
  ensureLibrary(spec).rules.splice(i, 1);
}

export function addCandidate(spec: EngineSpec, rule: RuleDef): number {
  const used = new Set(rule.candidates.map((c) => c.mode));
  const mode = spec.failures?.modes.find((m) => !used.has(m.id))?.id ?? spec.failures?.modes[0]?.id ?? '';
  const c: CandidateDef = { mode, because: '' };
  rule.candidates.push(c);
  return rule.candidates.length - 1;
}

/** Where a failure mode is named, as readable places. */
export function modeUses(spec: EngineSpec, id: string): { rules: string[]; presets: string[]; parts: string[] } {
  return {
    rules: (spec.failures?.rules ?? []).filter((r) => r.candidates.some((c) => c.mode === id)).map((r) => r.id),
    presets: (spec.simulation?.presets ?? []).filter((p) => p.mode === id).map((p) => p.id),
    parts: (spec.schematic?.parts ?? []).filter((p) => p.faults?.includes(id)).map((p) => p.id),
  };
}

/** A failure mode's id changed from `from` to `to`: rename it wherever it is named. Returns how many places changed. */
export function renameMode(spec: EngineSpec, from: string, to: string): number {
  if (from === to) return 0;
  let n = 0;
  for (const r of spec.failures?.rules ?? [])
    for (const c of r.candidates)
      if (c.mode === from) {
        c.mode = to;
        n++;
      }
  for (const p of spec.simulation?.presets ?? [])
    if (p.mode === from) {
      p.mode = to;
      n++;
    }
  for (const p of spec.schematic?.parts ?? []) {
    const k = p.faults?.indexOf(from) ?? -1;
    if (k >= 0) {
      p.faults![k] = to;
      n++;
    }
  }
  return n;
}

/** Delete failure mode i and every mention of it. Returns what else was removed, as readable lines. */
export function deleteMode(spec: EngineSpec, i: number): string[] {
  const f = ensureLibrary(spec);
  const [m] = f.modes.splice(i, 1);
  const removed: string[] = [];
  for (const r of f.rules) {
    const before = r.candidates.length;
    r.candidates = r.candidates.filter((c) => c.mode !== m.id);
    if (r.candidates.length < before) removed.push(`its candidate in rule ${r.id}`);
  }
  if (spec.simulation?.presets) {
    const gone = spec.simulation.presets.filter((p) => p.mode === m.id);
    spec.simulation.presets = spec.simulation.presets.filter((p) => p.mode !== m.id);
    for (const p of gone) removed.push(`the quick anomaly ${p.label}`);
    if (!spec.simulation.presets.length) delete spec.simulation.presets;
  }
  for (const p of spec.schematic?.parts ?? [])
    if (p.faults?.includes(m.id)) {
      p.faults = p.faults.filter((x) => x !== m.id);
      if (!p.faults.length) delete p.faults;
      removed.push(`its link from part ${p.id}`);
    }
  return removed;
}

/** Give a failure mode symptoms the Game Master can inject: clues to write and an empty physics script. */
export function addSymptoms(m: FailureModeDef): void {
  m.symptoms ??= { clues: '', physics: '' };
}

/** Stop simulating a failure mode. Presets that injected it go too. Returns what else was removed. */
export function removeSymptoms(spec: EngineSpec, m: FailureModeDef): string[] {
  delete m.symptoms;
  const removed: string[] = [];
  if (spec.simulation?.presets) {
    for (const p of spec.simulation.presets.filter((q) => q.mode === m.id)) removed.push(`the quick anomaly ${p.label}`);
    spec.simulation.presets = spec.simulation.presets.filter((p) => p.mode !== m.id);
    if (!spec.simulation.presets.length) delete spec.simulation.presets;
  }
  return removed;
}

/** A knob of the right shape for its type, keeping its key and label. */
export function paramOfType(p: Pick<SymptomParam, 'key' | 'label'>, type: SymptomParam['type'], spec: EngineSpec): SymptomParam {
  const { key, label } = p;
  if (type === 'choice') return { key, label, type, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], default: 'a' };
  if (type === 'channel') return { key, label, type, default: spec.sensors.find((s) => s.id !== spec.roles.firingCommand)?.id ?? spec.sensors[0]?.id ?? '' };
  return { key, label, type: 'number', min: 0, max: 100, step: 1, unit: '%', default: 50 };
}

export function addParam(spec: EngineSpec, m: FailureModeDef): void {
  const s = m.symptoms;
  if (!s) return;
  s.params ??= [];
  s.params.push(paramOfType({ key: freshId('amount', s.params.map((p) => p.key)).replace(/-/g, '_'), label: 'Amount' }, 'number', spec));
}

/** `value: Label, value2: Label 2` ↔ choice options. */
export function optionsText(o: Array<{ value: string; label: string }>): string {
  return o.map((x) => (x.label === x.value ? x.value : `${x.value}: ${x.label}`)).join(', ');
}
export function parseOptions(text: string): Array<{ value: string; label: string }> {
  return text
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const k = x.indexOf(':');
      return k < 0 ? { value: x, label: x } : { value: x.slice(0, k).trim(), label: x.slice(k + 1).trim() };
    });
}
