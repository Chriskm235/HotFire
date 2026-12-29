/**
 * The block editor: one Lua script of the spec shown as Blockly blocks.
 *
 * The script's Lua is parsed into blocks (lua-parse.ts, to-blocks.ts). Each change to the blocks
 * writes the Lua they stand for (to-lua.ts) back through `onChange`, unless the Lua comes out the
 * same as when the script was loaded: moving blocks around, or opening a script and looking,
 * never rewrites the spec. This module loads Blockly, so the page imports it only when the block
 * view is first opened.
 */
import * as Blockly from 'blockly/core';
import * as En from 'blockly/msg/en';
import { COLOURS, defineBlocks, setChannels } from './block-defs';
import { LuaSyntaxError, parseLua } from './lua-parse';
import { BlockBuilder, type BlockJson, type WorkspaceJson } from './to-blocks';
import { workspaceToLua } from './to-lua';

/** Which Lua API the script calls: the failure detector's or the Game Master simulation's. */
export type ScriptKind = 'detector' | 'simulation';

let ready = false;
function setup(): void {
  if (ready) return;
  ready = true;
  Blockly.setLocale(En as unknown as Record<string, string>);
  defineBlocks();
}

const THEME = () =>
  Blockly.Theme.defineTheme('hotfire-dark', {
    name: 'hotfire-dark',
    base: Blockly.Themes.Classic,
    componentStyles: {
      workspaceBackgroundColour: '#161718',
      toolboxBackgroundColour: '#1b1c1e',
      toolboxForegroundColour: '#d6d6d6',
      flyoutBackgroundColour: '#232427',
      flyoutForegroundColour: '#d6d6d6',
      flyoutOpacity: 0.97,
      scrollbarColour: '#5a5c60',
      scrollbarOpacity: 0.5,
      insertionMarkerColour: '#ffffff',
      insertionMarkerOpacity: 0.3,
      cursorColour: '#d0d0d0',
    },
    fontStyle: { family: "ui-sans-serif, system-ui, 'Segoe UI', Roboto, sans-serif", size: 10 },
  });

// ── toolbox ─────────────────────────────────────────────────────────────────
type Item = { kind: 'block' } & BlockJson;
const blk = (b: BlockJson): Item => ({ kind: 'block', ...b });
const num = (raw: string): BlockJson => ({ type: 'lua_num', fields: { NUM: raw } });
const str = (v: string): BlockJson => ({ type: 'lua_str', fields: { TEXT: v } });
const name = (n: string): Item => blk({ type: 'lua_name', fields: { NAME: n } });
const inputs = (args: BlockJson[], prefix = 'A') => Object.fromEntries(args.map((a, i) => [`${prefix}${i}`, { block: a }]));
const call = (fn: string, args: BlockJson[] = [], stmt = false): Item =>
  blk({ type: stmt ? 'lua_call_s' : 'lua_call', fields: { NAME: fn }, extraState: { n: args.length }, inputs: inputs(args) });

function toolbox(kind: ScriptKind, channels: string[], constants: string[]) {
  const ch = (): BlockJson => ({ type: 'hf_channel', fields: { CH: channels[0] ?? 'PC' } });
  const cat = (n: string, colour: string, contents: Item[]) => ({ kind: 'category', name: n, colour, contents });
  const detector = [
    cat('Window', COLOURS.hotfire, [
      blk({ type: 'hf_stat', fields: { FN: 'm' }, inputs: { CH: { block: ch() } } }),
      blk(ch()),
      call('slope', [ch(), num('0.5')]),
      call('past', [ch(), num('1')]),
      call('recentMax', [ch(), num('0.5')]),
      call('rampSigma', [ch()]),
      call('noisy', [ch(), num('4')]),
      call('isOpen', [str('rule-id')]),
      name('ch'),
      name('now'),
    ]),
    cat('Stand', COLOURS.hotfire, [
      name('firing'),
      name('off'),
      name('command'),
      name('onFor'),
      name('offFor'),
      name('sinceOn'),
      name('t'),
      name('cutoff.ago'),
      call('cutoff.before', [ch()]),
      name('pulsing.seconds'),
      call('pulsing.perDuty', [ch()]),
      name('peak.hz'),
      name('peak.amplitude'),
    ]),
    cat('Spec', COLOURS.hotfire, [
      call('tag', [ch()]),
      call('unit', [ch()]),
      call('range', [ch()]),
      call('span', [ch()]),
      call('redline', [ch()]),
      call('expected', [ch()]),
      ...constants.map((c) => name(c)),
    ]),
    cat('Verdicts', COLOURS.hotfire, [
      blk({ type: 'lua_return', extraState: { n: 3 }, inputs: inputs([num('2'), str('title'), str('detail')], 'V') }),
      blk({ type: 'lua_return', extraState: { n: 1 }, inputs: { V0: { block: { type: 'hf_verdict', fields: { V: 'likely' }, inputs: { WHY: { block: str('why') } } } } } }),
      blk({ type: 'hf_verdict', fields: { V: 'ruled_out' }, inputs: { WHY: { block: str('why') } } }),
      call('f1', [name('x')]),
      call('fmt', [name('x'), num('2')]),
      call('pct', [name('r')]),
    ]),
  ];
  const simulation = [
    cat('Sensors', COLOURS.sim, [
      call('out', [ch(), num('0'), num('0')], true),
      call('noise', [ch(), num('1')], true),
      call('tone', [ch(), num('100'), num('1')], true),
      call('band', [ch(), num('1000'), num('10'), num('1')], true),
      call('get', [ch()]),
      call('quiet', [ch()], true),
      call('pin', [ch(), str('high')], true),
      call('scale', [ch(), num('1.1')], true),
      call('range', [ch()]),
      blk(ch()),
    ]),
    cat('Model', COLOURS.sim, [
      name('t'),
      name('dt'),
      name('command'),
      name('phase'),
      name('tPhase'),
      name('onFor'),
      name('offFor'),
      name('fx'),
      name('level'),
      name('age'),
      name('p'),
      name('mem'),
      name('stand'),
      name('sampleRate'),
      call('lag', [name('x'), name('target'), num('0.1')]),
      call('clamp', [name('x'), num('0'), num('1')]),
      call('rand'),
      call('uniform', [num('0'), num('1')]),
      call('gauss'),
      call('bandnoise', [num('25'), num('0.7')]),
      ...constants.map((c) => name(c)),
    ]),
  ];
  const common = [
    cat('Logic', COLOURS.logic, [
      blk({ type: 'lua_if' }),
      blk({ type: 'lua_if', extraState: { elseifs: 0, else: true } }),
      blk({ type: 'lua_compare', fields: { OP: '>' } }),
      blk({ type: 'lua_logic', fields: { OP: 'and' } }),
      blk({ type: 'lua_unop', fields: { OP: 'not' } }),
      blk({ type: 'lua_const', fields: { V: 'true' } }),
      blk({ type: 'lua_const', fields: { V: 'nil' } }),
    ]),
    cat('Math', COLOURS.math, [
      blk(num('0')),
      blk({ type: 'lua_arith', fields: { OP: '+' } }),
      blk({ type: 'lua_unop', fields: { OP: '-' } }),
      call('math.abs', [name('x')]),
      call('math.min', [name('a'), name('b')]),
      call('math.max', [name('a'), name('b')]),
      call('math.sqrt', [name('x')]),
      call('math.floor', [name('x')]),
      name('math.huge'),
      name('math.pi'),
    ]),
    cat('Text', COLOURS.text, [blk(str('')), blk({ type: 'lua_join', extraState: { n: 2 } }), call('string.format', [str('%.1f'), name('x')]), call('tostring', [name('x')])]),
    cat('Variables', COLOURS.vars, [blk({ type: 'lua_local', fields: { NAMES: 'x' }, extraState: { n: 1 } }), blk({ type: 'lua_assign', extraState: { t: 1, n: 1 } }), name('x')]),
    cat('Loops', COLOURS.control, [
      blk({ type: 'lua_fornum', fields: { VAR: 'i' }, inputs: { FROM: { block: num('1') }, TO: { block: num('10') } } }),
      blk({ type: 'lua_forin', fields: { NAMES: '_, v' }, extraState: { n: 1 }, inputs: { E0: { block: call('ipairs', [name('list')]) } } }),
      blk({ type: 'lua_while' }),
      blk({ type: 'lua_repeat' }),
      blk({ type: 'lua_break' }),
    ]),
    cat('Functions', COLOURS.func, [
      blk({ type: 'lua_function', fields: { NAME: 'helper', PARAMS: 'x' } }),
      blk({ type: 'lua_return', extraState: { n: 1 } }),
      blk({ type: 'lua_func', fields: { PARAMS: '' } }),
      call('f', [], false),
      call('f', [], true),
      blk({ type: 'lua_method', fields: { NAME: 'm' }, extraState: { n: 0 } }),
      blk({ type: 'lua_paren' }),
    ]),
    cat('Tables', COLOURS.table, [blk({ type: 'lua_table', extraState: { items: ['', ''] } }), blk({ type: 'lua_field', fields: { NAME: 'key' } }), blk({ type: 'lua_index' })]),
    cat('Lua', COLOURS.raw, [blk({ type: 'lua_comment', fields: { TEXT: ' note' } }), blk({ type: 'lua_raw', fields: { CODE: 'x = 1' } }), blk({ type: 'lua_rawexpr', fields: { CODE: 'x + 1' } }), blk({ type: 'lua_do' })]),
  ];
  return { kind: 'categoryToolbox', contents: [...(kind === 'detector' ? detector : simulation), { kind: 'sep' }, ...common] };
}

// ── the editor ──────────────────────────────────────────────────────────────
export class BlockEditor {
  private ws: Blockly.WorkspaceSvg | null = null;
  private baseline = '';
  private timer = 0;
  private kind: ScriptKind | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly onChange: (lua: string) => void,
  ) {
    setup();
  }

  /** Show a script as blocks. Returns null, or why it cannot be shown (a syntax error). */
  load(lua: string, kind: ScriptKind, channels: string[], constants: string[]): string | null {
    let stats;
    try {
      stats = parseLua(lua);
    } catch (e) {
      return e instanceof LuaSyntaxError ? `line ${e.message}` : String(e);
    }
    setChannels(channels);
    const tb = toolbox(kind, channels, constants);
    if (!this.ws) {
      this.ws = Blockly.inject(this.host, {
        toolbox: tb,
        theme: THEME(),
        renderer: 'thrasos',
        media: `${import.meta.env.BASE_URL}blockly/`,
        sounds: false,
        trashcan: true,
        zoom: { controls: true, wheel: false, startScale: 0.85, maxScale: 2, minScale: 0.3, scaleSpeed: 1.15, pinch: true },
        move: { scrollbars: true, drag: true, wheel: true },
      });
      if (import.meta.env.DEV) (window as unknown as { hfBlocks: unknown }).hfBlocks = { ws: this.ws, Blockly };
      this.ws.addChangeListener((e) => {
        if (e.isUiEvent) return;
        clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.emit(), 200);
      });
    } else if (kind !== this.kind) this.ws.updateToolbox(tb);
    this.kind = kind;
    const json: WorkspaceJson = new BlockBuilder(new Set(channels)).workspace(stats);
    this.ws.clear();
    Blockly.Events.disable();
    try {
      Blockly.serialization.workspaces.load(json as unknown as Blockly.serialization.blocks.State, this.ws, { recordUndo: false });
    } finally {
      Blockly.Events.enable();
    }
    this.ws.clearUndo();
    // blocks loaded with events off are queued to render but nested ones were never drawn: draw all now
    this.ws.render();
    this.ws.scrollCenter();
    const top = this.ws.getTopBlocks(true)[0];
    if (top) this.ws.scroll(24 - top.getRelativeToSurfaceXY().x * this.ws.scale, 24 - top.getRelativeToSurfaceXY().y * this.ws.scale);
    this.baseline = this.lua();
    return null;
  }

  /** The Lua the blocks stand for now: stacks in order from the top of the workspace. */
  lua(): string {
    if (!this.ws) return '';
    const saved = Blockly.serialization.workspaces.save(this.ws) as unknown as WorkspaceJson;
    const blocks = [...(saved.blocks?.blocks ?? [])].sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0));
    return workspaceToLua({ blocks: { languageVersion: 0, blocks } });
  }

  private emit(): void {
    const lua = this.lua();
    if (lua === this.baseline) return;
    this.baseline = lua;
    this.onChange(lua);
  }

  resize(): void {
    if (this.ws) Blockly.svgResize(this.ws);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.ws?.dispose();
    this.ws = null;
  }
}
