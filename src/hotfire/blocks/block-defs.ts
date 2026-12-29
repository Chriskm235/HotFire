/**
 * The block editor's blocks, drawn with Blockly. Each block's fields, inputs and extra state are
 * the ones to-blocks.ts writes and to-lua.ts reads, so this file only decides how they look and
 * how a block with a list (call arguments, returned values, table items, elseifs) grows and
 * shrinks: the + and − on the block. Those inputs are made from the block's extra state, never in
 * init(): Blockly does not draw a child plugged into an input that init() made and then moved.
 */
import * as Blockly from 'blockly/core';
import { ARITH_OPS, BIT_OPS, COMPARE_OPS, LOGIC_OPS, STAT_FNS, UNARY_OPS } from './to-blocks';

export const COLOURS = {
  control: '#4f7cac',
  vars: '#a5677c',
  math: '#5b6aa5',
  logic: '#4f9363',
  text: '#3f9488',
  func: '#8a5ba5',
  table: '#6b5ba5',
  hotfire: '#c8752a',
  sim: '#b0553a',
  comment: '#5d6066',
  raw: '#45484d',
};

const icon = (path: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14"><rect width="14" height="14" rx="3" fill="rgba(255,255,255,0.18)"/><path d="${path}" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>`)}`;
const PLUS = icon('M7 3.5v7M3.5 7h7');
const MINUS = icon('M3.5 7h7');
const KEYED = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="22" height="14" viewBox="0 0 22 14"><rect width="22" height="14" rx="3" fill="rgba(255,255,255,0.18)"/><text x="11" y="10.5" font-family="sans-serif" font-size="10" font-weight="700" fill="#fff" text-anchor="middle">k=</text></svg>')}`;

/** The channel ids the channel picker offers (set by the editor from the spec being edited). */
let channelIds: string[] = [];
export function setChannels(ids: string[]): void {
  channelIds = ids;
}

type B = Blockly.Block & Record<string, unknown>;

/**
 * A block whose inputs `${prefix}0…` grow and shrink with + and −, between the input `before`
 * (which stays last) and whatever comes first. `n` is kept in the block's extra state.
 */
function listMixin(prefix: string, min: number, sep: string, before: string, key = 'n') {
  return {
    [`${key}Count`]: 0,
    saveExtraState(this: B) {
      return { ...((this.extraBase as (() => object) | undefined)?.call(this) ?? {}), [key]: this[`${key}Count`] };
    },
    loadExtraState(this: B, s: Record<string, unknown>) {
      (this.extraLoad as ((s: Record<string, unknown>) => void) | undefined)?.call(this, s);
      (this.setCount as (n: number) => void)(Number(s[key] ?? 0));
    },
    setCount(this: B, n: number) {
      n = Math.max(min, n);
      let have = this[`${key}Count`] as number;
      while (have > n) this.removeInput(`${prefix}${--have}`);
      while (have < n) {
        const inp = this.appendValueInput(`${prefix}${have}`);
        if (have > 0 && sep) inp.appendField(sep);
        if (before) this.moveInputBefore(`${prefix}${have}`, before);
        have++;
      }
      this[`${key}Count`] = n;
    },
  };
}

/**
 * Change a block's shape as a user edit: one 'mutation' change event, so the editor writes the Lua
 * and undo puts the shape back (Blockly reloads the old extra state).
 */
function mutate(block: B, change: () => void): void {
  const state = () => JSON.stringify((block as unknown as { saveExtraState(): object }).saveExtraState());
  const before = state();
  change();
  const after = state();
  if (before === after) return;
  const Change = Blockly.Events.get(Blockly.Events.BLOCK_CHANGE);
  Blockly.Events.fire(new Change(block, 'mutation', null, before, after));
  if (block.rendered) (block as unknown as Blockly.BlockSvg).queueRender();
}

/** The + and − of a block with a list. */
function buttons(block: B, onChange: (d: number) => void): [Blockly.FieldImage, Blockly.FieldImage] {
  return [
    new Blockly.FieldImage(PLUS, 14, 14, 'add', () => mutate(block, () => onChange(1))),
    new Blockly.FieldImage(MINUS, 14, 14, 'remove', () => mutate(block, () => onChange(-1))),
  ];
}

const dropdown = (ops: string[], labels: Record<string, string> = {}) => new Blockly.FieldDropdown(ops.map((o) => [labels[o] ?? o, o]));

function statement(b: Blockly.Block, colour: string): void {
  b.setPreviousStatement(true);
  b.setNextStatement(true);
  b.setColour(colour);
}
function expression(b: Blockly.Block, colour: string): void {
  b.setOutput(true);
  b.setColour(colour);
}

/** A call: `name(args…)`, with + and − for the arguments. The `_s` twin is the same call made as a statement. */
function callBlock(kind: 'name' | 'expr' | 'method', stmt: boolean) {
  return {
    ...listMixin('A', 0, ',', 'END'),
    init(this: B) {
      if (kind === 'expr') this.appendValueInput('FN').appendField('call');
      if (kind === 'method') this.appendValueInput('OBJ');
      const head = this.appendDummyInput('HEAD');
      if (kind === 'name') head.appendField(new Blockly.FieldTextInput('f'), 'NAME');
      if (kind === 'method') head.appendField(':').appendField(new Blockly.FieldTextInput('m'), 'NAME');
      head.appendField('(');
      const [plus, minus] = buttons(this, (d) => (this.setCount as (n: number) => void)((this.nCount as number) + d));
      this.appendDummyInput('END').appendField(')').appendField(plus).appendField(minus);
      this.setInputsInline(true);
      if (stmt) statement(this, COLOURS.func);
      else expression(this, COLOURS.func);
      this.setTooltip(kind === 'method' ? 'A method call: obj:name(…)' : 'A function call. + and − add and remove arguments.');
    },
  };
}

export function defineBlocks(): void {
  if (Blockly.Blocks.lua_local) return;
  const defs: Record<string, object> = {
    lua_local: {
      ...listMixin('V', 0, ',', ''),
      init(this: B) {
        const [plus, minus] = buttons(this, (d) => (this.setLocalCount as (n: number) => void)((this.nCount as number) + d));
        this.appendDummyInput('HEAD').appendField('local').appendField(new Blockly.FieldTextInput('x'), 'NAMES').appendField(plus).appendField(minus);
        this.appendDummyInput('EQ').appendField('=');
        this.setInputsInline(true);
        statement(this, COLOURS.vars);
        this.setTooltip('A local variable (or several, comma-separated), with optional values.');
      },
      setLocalCount(this: B, n: number) {
        (this.setCount as (n: number) => void)(n);
        this.getInput('EQ')!.setVisible((this.nCount as number) > 0);
        if (this.rendered) (this as unknown as Blockly.BlockSvg).render();
      },
      loadExtraState(this: B, s: Record<string, unknown>) {
        (this.setLocalCount as (n: number) => void)(Number(s.n ?? 0));
      },
    },
    lua_assign: {
      tCount: 0,
      nCount: 0,
      init(this: B) {
        const [plus, minus] = buttons(this, (d) => (this.setShape as (t: number, n: number) => void)((this.tCount as number) + d, (this.nCount as number) + d));
        this.appendDummyInput('HEAD').appendField('set').appendField(plus).appendField(minus);
        this.appendDummyInput('EQ').appendField('=');
        this.setInputsInline(true);
        statement(this, COLOURS.vars);
        this.setTooltip('Assignment: targets = values.');
      },
      setShape(this: B, t: number, n: number) {
        t = Math.max(1, t);
        n = Math.max(1, n);
        let ht = this.tCount as number;
        while (ht > t) this.removeInput(`T${--ht}`);
        while (ht < t) {
          const inp = this.appendValueInput(`T${ht}`);
          if (ht > 0) inp.appendField(',');
          this.moveInputBefore(`T${ht}`, 'EQ');
          ht++;
        }
        let hn = this.nCount as number;
        while (hn > n) this.removeInput(`V${--hn}`);
        while (hn < n) {
          const inp = this.appendValueInput(`V${hn}`);
          if (hn > 0) inp.appendField(',');
          hn++;
        }
        this.tCount = t;
        this.nCount = n;
      },
      saveExtraState(this: B) {
        return { t: this.tCount, n: this.nCount };
      },
      loadExtraState(this: B, s: Record<string, unknown>) {
        (this.setShape as (t: number, n: number) => void)(Number(s.t ?? 1), Number(s.n ?? 1));
      },
    },
    lua_call: callBlock('name', false),
    lua_call_s: callBlock('name', true),
    lua_callx: callBlock('expr', false),
    lua_callx_s: callBlock('expr', true),
    lua_method: callBlock('method', false),
    lua_method_s: callBlock('method', true),
    lua_if: {
      elseifs: 0,
      hasElse: false,
      init(this: B) {
        const [plus, minus] = buttons(this, (d) => (this.setShape as (k: number, e: boolean) => void)((this.elseifs as number) + d, this.hasElse as boolean));
        const els = new Blockly.FieldCheckbox(false, (v) => {
          const want = v === true || v === 'TRUE';
          if (want !== this.hasElse) (this.setShape as (k: number, e: boolean) => void)(this.elseifs as number, want);
          return v;
        });
        this.appendValueInput('IF0').appendField('if');
        this.appendDummyInput('TOOLS').appendField('then  elseif').appendField(plus).appendField(minus).appendField('else').appendField(els, 'HAS_ELSE');
        this.appendStatementInput('DO0');
        statement(this, COLOURS.control);
        this.setTooltip('if … then … elseif … else … end. + and − add and remove elseif; the box adds else.');
      },
      setShape(this: B, k: number, e: boolean) {
        k = Math.max(0, k);
        let have = this.elseifs as number;
        if (this.getInput('ELSE')) this.removeInput('ELSE');
        while (have > k) {
          this.removeInput(`DO${have}`);
          this.removeInput(`IF${have}`);
          have--;
        }
        while (have < k) {
          have++;
          this.appendValueInput(`IF${have}`).appendField('elseif');
          this.appendStatementInput(`DO${have}`).appendField('then');
        }
        if (e) this.appendStatementInput('ELSE').appendField('else');
        this.elseifs = k;
        this.hasElse = e;
        const f = this.getField('HAS_ELSE');
        if (f && (f.getValue() === 'TRUE') !== e) f.setValue(e ? 'TRUE' : 'FALSE');
      },
      saveExtraState(this: B) {
        return { elseifs: this.elseifs, else: this.hasElse };
      },
      loadExtraState(this: B, s: Record<string, unknown>) {
        (this.setShape as (k: number, e: boolean) => void)(Number(s.elseifs ?? 0), !!s.else);
      },
    },
    lua_while: {
      init(this: B) {
        this.appendValueInput('COND').appendField('while');
        this.appendStatementInput('DO').appendField('do');
        statement(this, COLOURS.control);
      },
    },
    lua_repeat: {
      init(this: B) {
        this.appendDummyInput().appendField('repeat');
        this.appendStatementInput('DO');
        this.appendValueInput('COND').appendField('until');
        statement(this, COLOURS.control);
      },
    },
    lua_fornum: {
      init(this: B) {
        this.appendDummyInput().appendField('for').appendField(new Blockly.FieldTextInput('i'), 'VAR').appendField('=');
        this.appendValueInput('FROM');
        this.appendValueInput('TO').appendField(',');
        this.appendValueInput('BY').appendField(', step');
        this.appendStatementInput('DO').appendField('do');
        this.setInputsInline(true);
        statement(this, COLOURS.control);
        this.setTooltip('A numeric for loop. Leave the step empty for 1.');
      },
    },
    lua_forin: {
      ...listMixin('E', 1, ',', 'TOOLS'),
      init(this: B) {
        const [plus, minus] = buttons(this, (d) => (this.setCount as (n: number) => void)((this.nCount as number) + d));
        this.appendDummyInput().appendField('for').appendField(new Blockly.FieldTextInput('_, v'), 'NAMES').appendField('in');
        this.appendDummyInput('TOOLS').appendField(plus).appendField(minus);
        this.appendStatementInput('DO').appendField('do');
        this.setInputsInline(true);
        statement(this, COLOURS.control);
        this.setTooltip('A generic for loop: for k, v in pairs(t) do … end');
      },
    },
    lua_function: {
      init(this: B) {
        this.appendDummyInput()
          .appendField('local')
          .appendField(new Blockly.FieldCheckbox(false), 'LOCAL')
          .appendField('function')
          .appendField(new Blockly.FieldTextInput('name'), 'NAME')
          .appendField('(')
          .appendField(new Blockly.FieldTextInput(''), 'PARAMS')
          .appendField(')');
        this.appendStatementInput('DO');
        statement(this, COLOURS.func);
        this.setTooltip('A named function. Parameters are comma-separated.');
      },
    },
    lua_return: {
      ...listMixin('V', 0, ',', 'TOOLS'),
      init(this: B) {
        const [plus, minus] = buttons(this, (d) => (this.setCount as (n: number) => void)((this.nCount as number) + d));
        this.appendDummyInput().appendField('return');
        this.appendDummyInput('TOOLS').appendField(plus).appendField(minus);
        this.setInputsInline(true);
        statement(this, COLOURS.control);
        this.setTooltip('Return values. A check returns its level (0, 1 or 2), then a title and a detail; a test returns likely(why), ruled_out(why) or nothing.');
      },
    },
    lua_break: {
      init(this: B) {
        this.appendDummyInput().appendField('break');
        statement(this, COLOURS.control);
      },
    },
    lua_goto: {
      init(this: B) {
        this.appendDummyInput().appendField('goto').appendField(new Blockly.FieldTextInput('label'), 'LABEL');
        statement(this, COLOURS.control);
      },
    },
    lua_label: {
      init(this: B) {
        this.appendDummyInput().appendField('::').appendField(new Blockly.FieldTextInput('label'), 'LABEL').appendField('::');
        statement(this, COLOURS.control);
      },
    },
    lua_do: {
      init(this: B) {
        this.appendDummyInput().appendField('do');
        this.appendStatementInput('DO');
        statement(this, COLOURS.control);
      },
    },
    lua_comment: {
      init(this: B) {
        this.appendDummyInput().appendField('--').appendField(new Blockly.FieldTextInput(' note'), 'TEXT');
        statement(this, COLOURS.comment);
        this.setTooltip('A comment: it changes nothing.');
      },
    },
    lua_raw: {
      init(this: B) {
        this.appendDummyInput().appendField('Lua').appendField(new Blockly.FieldTextInput('x = 1'), 'CODE');
        statement(this, COLOURS.raw);
        this.setTooltip('A statement written in Lua.');
      },
    },
    lua_rawexpr: {
      init(this: B) {
        this.appendDummyInput().appendField('Lua').appendField(new Blockly.FieldTextInput('x + 1'), 'CODE');
        expression(this, COLOURS.raw);
        this.setTooltip('An expression written in Lua.');
      },
    },
    lua_const: {
      init(this: B) {
        this.appendDummyInput().appendField(dropdown(['nil', 'true', 'false', '...']), 'V');
        expression(this, COLOURS.logic);
      },
    },
    lua_num: {
      init(this: B) {
        this.appendDummyInput().appendField(
          new Blockly.FieldTextInput('0', (v: string) => (/^\s*(0[xX][0-9a-fA-F.]+([pP][+-]?\d+)?|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)\s*$/.test(v) ? v.trim() : null)),
          'NUM',
        );
        expression(this, COLOURS.math);
      },
    },
    lua_str: {
      init(this: B) {
        this.appendDummyInput().appendField('“').appendField(new Blockly.FieldTextInput(''), 'TEXT').appendField('”');
        expression(this, COLOURS.text);
      },
    },
    lua_name: {
      init(this: B) {
        this.appendDummyInput().appendField(new Blockly.FieldTextInput('x'), 'NAME');
        expression(this, COLOURS.vars);
        this.setTooltip('A variable, or a field of one: x, p.channel, math.pi');
      },
    },
    lua_field: {
      init(this: B) {
        this.appendValueInput('OBJ');
        this.appendDummyInput().appendField('.').appendField(new Blockly.FieldTextInput('key'), 'NAME');
        this.setInputsInline(true);
        expression(this, COLOURS.table);
      },
    },
    lua_index: {
      init(this: B) {
        this.appendValueInput('OBJ');
        this.appendValueInput('KEY').appendField('[');
        this.appendDummyInput().appendField(']');
        this.setInputsInline(true);
        expression(this, COLOURS.table);
      },
    },
    lua_func: {
      init(this: B) {
        this.appendDummyInput().appendField('function(').appendField(new Blockly.FieldTextInput(''), 'PARAMS').appendField(')');
        this.appendStatementInput('DO');
        expression(this, COLOURS.func);
        this.setTooltip('A function value.');
      },
    },
    lua_table: {
      kinds: [] as string[],
      init(this: B) {
        const add = (kind: 'pos' | 'named') => mutate(this, () => (this.setItems as (k: string[]) => void)([...(this.readKeys as () => string[])(), kind === 'pos' ? '' : 'key']));
        this.appendDummyInput('HEAD')
          .appendField('{')
          .appendField(new Blockly.FieldImage(PLUS, 14, 14, 'add an item', () => add('pos')))
          .appendField(new Blockly.FieldImage(KEYED, 22, 14, 'add a named item', () => add('named')))
          .appendField(new Blockly.FieldImage(MINUS, 14, 14, 'remove the last item', () => mutate(this, () => (this.setItems as (k: string[]) => void)((this.readKeys as () => string[])().slice(0, -1)))));
        this.appendDummyInput('END').appendField('}');
        expression(this, COLOURS.table);
        this.setTooltip('A table: + adds the next list item, k= a named one (rename it on the block), − removes the last.');
      },
      /**
       * Each item: '' a list item, '[]' a computed key, else its name. A named item whose name was
       * cleared is saved as a list item, but kept named (' ') while the block is being changed.
       */
      readKeys(this: B, save = false): string[] {
        return (this.kinds as string[]).map((k, i) => (k === 'named' ? String(this.getFieldValue(`KN${i}`) ?? '').trim() || (save ? '' : ' ') : k === 'expr' ? '[]' : ''));
      },
      setItems(this: B, keys: string[]) {
        const kindOf = (k: string) => (k === '' ? 'pos' : k === '[]' ? 'expr' : 'named');
        const old = this.kinds as string[];
        const drop = (i: number) => {
          if (this.getInput(`K${i}`)) this.removeInput(`K${i}`);
          this.removeInput(`V${i}`);
        };
        for (let i = old.length - 1; i >= keys.length; i--) drop(i);
        for (let i = 0; i < keys.length; i++) {
          if (i < old.length && old[i] === kindOf(keys[i])) continue;
          if (i < old.length) drop(i);
          const kind = kindOf(keys[i]);
          if (kind === 'expr') {
            this.appendValueInput(`K${i}`).appendField('[');
            this.appendValueInput(`V${i}`).appendField('] =');
          } else if (kind === 'named') this.appendValueInput(`V${i}`).appendField(new Blockly.FieldTextInput(keys[i]), `KN${i}`).appendField('=');
          else this.appendValueInput(`V${i}`);
        }
        // keep the inputs in item order, before the closing brace
        for (let i = 0; i < keys.length; i++) {
          if (this.getInput(`K${i}`)) this.moveInputBefore(`K${i}`, 'END');
          this.moveInputBefore(`V${i}`, 'END');
        }
        this.kinds = keys.map(kindOf);
        // a short table reads on one line; a longer one as a list, one item per row
        this.setInputsInline(keys.length <= 3 && !keys.includes('[]'));
      },
      saveExtraState(this: B) {
        return { items: (this.readKeys as (save: boolean) => string[])(true) };
      },
      loadExtraState(this: B, s: Record<string, unknown>) {
        (this.setItems as (k: string[]) => void)((s.items as string[] | undefined) ?? []);
      },
    },
    lua_join: {
      ...listMixin('A', 1, '..', 'TOOLS'),
      init(this: B) {
        const [plus, minus] = buttons(this, (d) => (this.setCount as (n: number) => void)((this.nCount as number) + d));
        this.appendDummyInput('TOOLS').appendField(plus).appendField(minus);
        this.setInputsInline(true);
        expression(this, COLOURS.text);
        this.setTooltip('Join text: a .. b .. c');
      },
    },
    lua_arith: binop(ARITH_OPS, COLOURS.math),
    lua_compare: binop(COMPARE_OPS, COLOURS.logic, { '~=': '≠', '<=': '≤', '>=': '≥' }),
    lua_logic: binop(LOGIC_OPS, COLOURS.logic),
    lua_bitop: binop(BIT_OPS, COLOURS.math),
    lua_unop: {
      init(this: B) {
        this.appendValueInput('A').appendField(dropdown(UNARY_OPS, { '#': '# length of', '~': '~ bitwise not' }), 'OP');
        expression(this, COLOURS.logic);
      },
    },
    lua_paren: {
      init(this: B) {
        this.appendValueInput('E').appendField('first value of (');
        this.appendDummyInput().appendField(')');
        this.setInputsInline(true);
        expression(this, COLOURS.func);
        this.setTooltip('Parentheses around a call keep only its first value.');
      },
    },
    hf_stat: {
      init(this: B) {
        this.appendValueInput('CH')
          .appendField(dropdown([...STAT_FNS], { m: 'mean', sd: 'σ', lo: 'min', hi: 'max', count: 'samples', over: 'samples over redline' }), 'FN')
          .appendField('of');
        expression(this, COLOURS.hotfire);
        this.setTooltip("A channel's statistic over the newest 100 ms window, from the GPU: m(id), sd(id), lo(id), hi(id), count(id), over(id).");
      },
    },
    hf_verdict: {
      init(this: B) {
        this.appendValueInput('WHY').appendField(dropdown(['likely', 'ruled_out'], { ruled_out: 'ruled out' }), 'V').appendField('because');
        expression(this, COLOURS.hotfire);
        this.setTooltip("A test's verdict on its cause, with the reason the inspector shows. Return it.");
      },
    },
    hf_channel: {
      init(this: B) {
        const field = new Blockly.FieldDropdown(function (this: Blockly.FieldDropdown) {
          const v = this.getValue?.() ?? '';
          const ids = channelIds.length ? channelIds : ['PC'];
          return (v && !ids.includes(v) ? [v, ...ids] : ids).map((id) => [id, id]);
        });
        this.appendDummyInput().appendField('channel').appendField(field, 'CH');
        expression(this, COLOURS.hotfire);
        this.setTooltip("One of the spec's channels, by id.");
      },
    },
  };
  for (const [type, def] of Object.entries(defs)) Blockly.Blocks[type] = def;
}

function binop(ops: string[], colour: string, labels: Record<string, string> = {}) {
  return {
    init(this: B) {
      this.appendValueInput('A');
      this.appendValueInput('B').appendField(dropdown(ops, labels), 'OP');
      this.setInputsInline(true);
      expression(this, colour);
    },
  };
}
