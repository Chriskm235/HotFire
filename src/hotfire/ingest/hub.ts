/**
 * SourceHub: the one place data enters HotFire.
 *
 * Every transport (BroadcastChannel, postMessage, WebSocket, file, the in-page API)
 * turns what it receives into protocol messages (src/shared/ingest-protocol.ts)
 * and hands them to `handle()`. The hub keeps one state per stream, shows one
 * stream at a time (the one announced most recently), maps each stream's columns
 * onto the stand's channels, and queues the samples for the GPU.
 *
 * HotFire knows nothing about where data comes from beyond this interface, so a
 * simulator, a DAQ gateway and a recorded file all look the same to the viewer.
 */
import { BIPROP } from '../../shared/channels';
import type { ChannelSet } from '../../shared/spec/channel-set';
import {
  DTYPES,
  SOURCE_TIMEOUT_MS,
  type DType,
  type Layout,
  type Pacing,
  type SourceMessage,
  type StateMessage,
  type StreamMessage,
  type Units,
} from '../../shared/ingest-protocol';
import { STAND_STATE_NAMES, sameSnapshot, standValves, type StandSnapshot } from '../../shared/stand';
import { defaultColumns, planColumns, type ColumnPlan } from './channel-map';
import { binaryTable, columnsTable, DecodeError, rateFromTime, recordsTable, rowsTable, type Table } from './decoders';
import { SampleQueue } from './sample-queue';

/** Most samples per channel a live stream may have waiting: about 26 s at 20 kHz. Older ones are dropped. */
export const LIVE_QUEUE_LIMIT = 1 << 19;
export const MIN_RATE = 1;
export const MAX_RATE = 1_000_000;

export interface ResolvedStream {
  id: string;
  source: string;
  sampleRate: number;
  units: Units;
  channels: string[];
  dtype: DType;
  layout: Layout;
  pacing: Pacing;
}

export interface StreamState {
  meta: ResolvedStream;
  /**
   * How it reached us, e.g. "BroadcastChannel", "WebSocket ws://…", "file run.csv". The stream belongs to this
   * transport: the same stream arriving by another route too (the Game Master on its BroadcastChannel and
   * through a relay server) is ignored, unless this one has gone quiet, when the other takes over.
   */
  transport: string;
  /** Messages for this stream that arrived by another transport as well, and were ignored. */
  duplicates: number;
  plan: ColumnPlan;
  received: number;
  /** Non-numeric values replaced by the channel's previous value. */
  replaced: number;
  startedAt: number;
  lastDataAt: number;
  status: { text: string; detail: string } | null;
  /** The stand's discretes as last reported, or null if the source never sent a `state` message. */
  stand: StandSnapshot | null;
  ended: string | null;
  /** Per channel, last value received (held while a channel is absent or a value is not a number). */
  last: Float64Array;
}

export type HubEvent =
  | { type: 'active'; stream: StreamState | null }
  | { type: 'error'; message: string; transport: string };

export class SourceHub {
  readonly streams = new Map<string, StreamState>();
  /** The spec's stand valves: a state message's other tags are ignored. */
  private readonly valves: Record<string, unknown>;
  active: StreamState | null = null;
  queue: SampleQueue;
  /** Samples received for streams that are not being shown. */
  ignored = 0;
  lastError: { message: string; transport: string; at: number } | null = null;
  private carry = 0;
  private listeners: Array<(e: HubEvent) => void> = [];
  private plans = new Map<string, ColumnPlan>();

  /** `set`: the engine spec's channels, which incoming columns are matched to (default: the example biprop). */
  constructor(
    private readonly now: () => number = () => performance.now(),
    readonly set: ChannelSet = BIPROP,
  ) {
    this.queue = new SampleQueue(LIVE_QUEUE_LIMIT, set.numRaw);
    this.valves = standValves(set.spec);
  }

  on(fn: (e: HubEvent) => void): () => void {
    this.listeners.push(fn);
    return () => (this.listeners = this.listeners.filter((f) => f !== fn));
  }

  private emit(e: HubEvent) {
    for (const f of this.listeners) f(e);
  }

  /** Report a problem from a transport without stopping anything. */
  error(message: string, transport: string): void {
    this.lastError = { message, transport, at: this.now() };
    this.emit({ type: 'error', message, transport });
  }

  /** Handle one protocol message. Errors are reported (see `error`) rather than thrown. */
  handle(msg: SourceMessage, transport: string): void {
    try {
      switch (msg.type) {
        case 'stream':
          return this.open(msg, transport);
        case 'samples': {
          const s = this.streams.get(msg.stream);
          if (!s) throw new DecodeError(`samples for unknown stream "${msg.stream}"; send a "stream" message first`);
          if (!this.owns(s, transport)) return;
          return this.push(s, this.tableOf(msg, s.meta));
        }
        case 'status': {
          const s = this.streams.get(msg.stream);
          if (s && this.owns(s, transport)) s.status = { text: String(msg.text ?? ''), detail: String(msg.detail ?? '') };
          return;
        }
        case 'state': {
          const s = this.streams.get(msg.stream);
          if (!s) throw new DecodeError(`state for unknown stream "${msg.stream}"; send a "stream" message first`);
          if (!this.owns(s, transport)) return;
          return this.state(s, msg);
        }
        case 'end': {
          const s = this.streams.get(msg.stream);
          if (s && this.owns(s, transport)) s.ended = msg.reason ?? 'ended';
          return;
        }
        default:
          throw new DecodeError(`unknown message type "${(msg as { type: string }).type}"`);
      }
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), transport);
    }
  }

  private open(msg: StreamMessage, transport: string): void {
    const known = this.streams.get(msg.id);
    if (known && !known.ended) {
      this.owns(known, transport);
      return; // re-announcement
    }
    const meta = resolveStream(msg, this.set);
    const state: StreamState = {
      meta,
      transport,
      duplicates: 0,
      plan: this.planFor(meta.channels),
      received: 0,
      replaced: 0,
      startedAt: this.now(),
      lastDataAt: -Infinity,
      status: null,
      stand: null,
      ended: null,
      last: new Float64Array(this.set.numRaw),
    };
    this.streams.set(meta.id, state);
    // forget streams that ended long ago, so a long session does not grow without bound
    if (this.streams.size > 32) for (const [id, s] of this.streams) if (s !== state && s !== this.active && s.ended) this.streams.delete(id);
    this.activate(state);
  }

  /**
   * Whether a message for `s` that came by `transport` counts. A stream belongs to the transport it was
   * announced on; a copy by another route is counted and ignored, so no sample is taken twice. If the owner has
   * been quiet for SOURCE_TIMEOUT_MS (a relay went down), the other route takes the stream over and it goes on.
   */
  private owns(s: StreamState, transport: string): boolean {
    if (s.transport === transport) return true;
    if (this.now() - Math.max(s.startedAt, s.lastDataAt) > SOURCE_TIMEOUT_MS) {
      s.transport = transport;
      s.ended = null;
      return true;
    }
    s.duplicates++;
    return false;
  }

  /** Show `state` (or nothing). Clears the queue; the viewer resets its GPU ring when it sees the event. */
  activate(state: StreamState | null): void {
    this.active = state;
    this.queue = new SampleQueue(state?.meta.pacing === 'replay' ? Infinity : LIVE_QUEUE_LIMIT, this.set.numRaw);
    this.carry = 0;
    // the stream's discretes as they are now hold from its first sample shown
    if (state?.stand) this.queue.mark(state.stand);
    this.emit({ type: 'active', stream: state });
  }

  /** A `state` message: check it, merge it into what the stream reported before, and queue the change. */
  private state(s: StreamState, msg: StateMessage): void {
    const next: StandSnapshot = { stand: s.stand?.stand ?? null, valves: { ...s.stand?.valves } };
    if (msg.stand !== undefined) {
      if (msg.stand !== null && !STAND_STATE_NAMES.includes(msg.stand)) {
        throw new DecodeError(`state.stand must be one of ${STAND_STATE_NAMES.join(', ')} or null, got "${msg.stand}"`);
      }
      next.stand = msg.stand;
    }
    if (msg.valves !== undefined) {
      if (typeof msg.valves !== 'object' || msg.valves === null || Array.isArray(msg.valves)) throw new DecodeError('state.valves must be an object of tag → true/false');
      for (const [tag, open] of Object.entries(msg.valves)) {
        if (typeof open !== 'boolean') throw new DecodeError(`state.valves["${tag}"] must be true or false, got ${JSON.stringify(open)}`);
        if (tag in this.valves) next.valves[tag] = open; // valves the spec's stand does not have are ignored
      }
    }
    if (s.stand && sameSnapshot(s.stand, next)) return;
    s.stand = next;
    if (s === this.active) this.queue.mark(next);
  }

  private planFor(names: string[]): ColumnPlan {
    const key = names.join('\u0000');
    let p = this.plans.get(key);
    if (!p) {
      p = planColumns(names, this.set);
      if (this.plans.size > 64) this.plans.clear();
      this.plans.set(key, p);
    }
    return p;
  }

  private tableOf(msg: Extract<SourceMessage, { type: 'samples' }>, meta: ResolvedStream): Table {
    if ('data' in msg && msg.data !== undefined) return binaryTable(msg.data, meta.dtype, meta.layout, meta.channels.length);
    if ('columns' in msg && msg.columns !== undefined) return columnsTable(msg.columns);
    if ('rows' in msg && msg.rows !== undefined) return rowsTable(msg.rows, meta.channels.length);
    if ('records' in msg && msg.records !== undefined) return recordsTable(msg.records);
    throw new DecodeError('a samples message needs one of: data, columns, rows, records');
  }

  /** Queue an already-decoded table for a stream (used by adapters, which parse CSV and NDJSON themselves). */
  pushTable(id: string, table: Table, transport: string): void {
    const s = this.streams.get(id);
    if (!s) return this.error(`samples for unknown stream "${id}"`, transport);
    if (this.owns(s, transport)) this.push(s, table);
  }

  /** Map a table onto the stand's channels and queue it. Columns the stream does not send hold their last value. */
  push(s: StreamState, table: Table): void {
    if (table.count === 0) return;
    const plan = table.names ? this.planFor(table.names) : s.plan;
    if (table.names) s.plan = plan;
    s.received += table.count;
    s.lastDataAt = this.now();
    if (s !== this.active) {
      this.ignored += table.count;
      return;
    }
    const n = table.count;
    const NUM_RAW = this.set.numRaw;
    const data = new Float32Array(NUM_RAW * n);
    for (let ch = 0; ch < NUM_RAW; ch++) {
      const col = plan.columnOf[ch];
      let last = s.last[ch];
      const base = ch * n;
      if (col < 0 || col >= table.width) {
        data.fill(last, base, base + n);
        continue;
      }
      for (let i = 0; i < n; i++) {
        const v = table.get(col, i);
        if (Number.isFinite(v)) last = v;
        else s.replaced++;
        data[base + i] = last;
      }
      s.last[ch] = last;
    }
    this.queue.push({ data, count: n, units: s.meta.units });
  }

  /**
   * How many samples the frame loop should take this frame, `dt` seconds after the last one.
   * Live streams: everything waiting (up to `max`). Replays: dt × sample rate, so a file plays in real time.
   */
  budget(dt: number, max: number): number {
    const s = this.active;
    if (!s || this.queue.queued === 0) {
      this.carry = 0;
      return 0;
    }
    if (s.meta.pacing === 'live') return Math.min(max, this.queue.queued);
    this.carry = Math.min(this.carry + dt * s.meta.sampleRate, max);
    const n = Math.min(Math.floor(this.carry), this.queue.queued);
    this.carry -= n;
    return n;
  }

  /** 'none' | 'live' (data arriving) | 'stalled' (live stream gone quiet) | 'ended' */
  health(): 'none' | 'live' | 'stalled' | 'ended' {
    const s = this.active;
    if (!s) return 'none';
    if (s.ended && this.queue.queued === 0) return 'ended';
    if (this.queue.queued > 0) return 'live';
    return this.now() - s.lastDataAt < SOURCE_TIMEOUT_MS ? 'live' : 'stalled';
  }
}

/** Fill in a stream message's defaults and check every field. */
export function resolveStream(m: StreamMessage, set: ChannelSet = BIPROP): ResolvedStream {
  const rate = Number(m.sampleRate);
  if (!Number.isFinite(rate) || rate < MIN_RATE || rate > MAX_RATE) {
    throw new DecodeError(`sampleRate must be between ${MIN_RATE} and ${MAX_RATE.toLocaleString('en-US')} Hz, got ${m.sampleRate}`);
  }
  const units = m.units ?? 'eu';
  if (units !== 'eu' && units !== 'counts') throw new DecodeError(`units must be "eu" or "counts", got "${units}"`);
  const dtype = m.dtype ?? 'float32';
  if (!DTYPES.includes(dtype)) throw new DecodeError(`dtype must be one of ${DTYPES.join(', ')}, got "${dtype}"`);
  const layout = m.layout ?? 'interleaved';
  if (layout !== 'interleaved' && layout !== 'planar') throw new DecodeError(`layout must be "interleaved" or "planar", got "${layout}"`);
  const pacing = m.pacing ?? 'live';
  if (pacing !== 'live' && pacing !== 'replay') throw new DecodeError(`pacing must be "live" or "replay", got "${pacing}"`);
  const channels = m.channels?.length ? m.channels.map(String) : defaultColumns(set);
  if (typeof m.id !== 'string' || m.id === '') throw new DecodeError('a stream needs a non-empty string id');
  return { id: m.id, source: String(m.source || 'Unnamed source'), sampleRate: rate, units, channels, dtype, layout, pacing };
}

/** Sample rate for loose data (CSV, records) that did not declare one: from a time column, if there is one. */
export function inferRate(table: Table, set: ChannelSet = BIPROP): number | null {
  if (!table.names) return null;
  return rateFromTime(table, planColumns(table.names, set).timeColumn);
}
