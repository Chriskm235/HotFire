/**
 * Adapter: accepts data in whatever shape a third party finds natural and turns it
 * into protocol messages for the hub.
 *
 * One adapter per connection (a WebSocket, a file, a call to the JS API). It accepts:
 *
 *   - protocol messages (src/shared/ingest-protocol.ts), as objects or JSON text;
 *   - a JSON document: stream fields and samples in one object,
 *       { "sampleRate": 20000, "units": "eu", "columns": { "PC": [...], ... } };
 *   - JSON arrays of records [{ "PC": 125.1, ... }] or rows [[125.1, ...]];
 *   - NDJSON / JSON Lines: one record (or protocol message) per line;
 *   - CSV / TSV text, with a header row naming the channels;
 *   - binary frames (ArrayBuffer / typed arrays), described by the current stream.
 *
 * Loose data with no `stream` message gets one made from the connection's
 * defaults (e.g. ?rate=20000&units=counts in the viewer's URL), the file's own
 * metadata, or the sample rate implied by a time column.
 */
import { isProtocolMessage, type SourceMessage, type StreamMessage } from '../../shared/ingest-protocol';
import { DecodeError, DelimitedParser, recordsTable, rowsTable, type Table } from './decoders';
import { inferRate, type SourceHub } from './hub';

export type StreamDefaults = Partial<Omit<StreamMessage, 'hotfire' | 'type' | 'id'>>;

let nextId = 1;

export class Adapter {
  /** The stream this connection's loose data belongs to. */
  stream: string | null = null;
  private csv: DelimitedParser | null = null;

  constructor(
    private readonly hub: SourceHub,
    readonly transport: string,
    private readonly defaults: StreamDefaults = {},
    private readonly idPrefix = 'conn',
  ) {}

  /** Accept one message, frame or chunk. Problems are reported to the hub, never thrown. */
  receive(input: unknown): void {
    try {
      if (typeof input === 'string') this.text(input);
      else if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) this.binary(input);
      else this.json(input);
    } catch (e) {
      this.hub.error(e instanceof Error ? e.message : String(e), this.transport);
    }
  }

  /** The connection is finished (file read to the end, socket closed). */
  finish(reason = 'ended'): void {
    if (this.csv) {
      const rest = this.csv.push('', true);
      if (rest) this.table(rest);
    }
    // a stream that ended by its own `end` keeps that reason
    if (this.stream && this.hub.streams.get(this.stream)?.ended === null) this.send({ hotfire: 1, type: 'end', stream: this.stream, reason });
  }

  private send(m: SourceMessage) {
    this.hub.handle(m, this.transport);
  }

  private text(s: string) {
    const t = s.trimStart();
    if (this.csv === null && (t.startsWith('{') || t.startsWith('['))) {
      try {
        this.json(JSON.parse(t));
        return;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
      }
      // NDJSON: one value per line; consecutive records are sent as one block
      const records: Record<string, number>[] = [];
      const flush = () => {
        if (records.length) this.table(recordsTable(records.splice(0)));
      };
      for (const line of t.split(/\r?\n/)) {
        if (line.trim() === '') continue;
        let v: unknown;
        try {
          v = JSON.parse(line);
        } catch {
          throw new DecodeError(`not valid JSON or NDJSON: ${line.slice(0, 60)}`);
        }
        if (isPlainRecord(v)) records.push(v as Record<string, number>);
        else {
          flush();
          this.json(v);
        }
      }
      flush();
      return;
    }
    this.csv ??= new DelimitedParser();
    const table = this.csv.push(s);
    if (table) this.table(table);
  }

  private binary(data: ArrayBuffer | ArrayBufferView) {
    this.ensureStream(null);
    this.send({ hotfire: 1, type: 'samples', stream: this.stream!, data });
  }

  private json(v: unknown) {
    if (Array.isArray(v)) {
      if (v.length === 0) return;
      if (Array.isArray(v[0])) return this.table(rowsTable(v as number[][]));
      return this.table(recordsTable(v as Record<string, number>[]));
    }
    if (typeof v !== 'object' || v === null) throw new DecodeError('expected a JSON object or array');
    if (isProtocolMessage(v)) {
      if (v.type === 'viewer') return;
      if (v.type === 'stream') this.stream = v.id;
      else if (!v.stream && this.stream) (v as { stream: string }).stream = this.stream;
      return this.send(v);
    }
    const doc = v as Record<string, unknown>;
    if ('columns' in doc || 'records' in doc || 'rows' in doc || 'data' in doc) {
      // a document: stream fields and samples together
      const { columns, records, rows, data, ...fields } = doc;
      this.ensureStream(null, fields as StreamDefaults);
      const payload = columns !== undefined ? { columns } : records !== undefined ? { records } : rows !== undefined ? { rows } : { data };
      this.send({ hotfire: 1, type: 'samples', stream: this.stream!, ...payload } as SourceMessage);
      return;
    }
    if (isPlainRecord(doc)) return this.table(recordsTable([doc as Record<string, number>]));
    throw new DecodeError('unrecognised JSON: expected a protocol message, a document with columns/records/rows, or a record of numbers');
  }

  /** Send a decoded table, opening a stream for it first if needed. */
  private table(t: Table) {
    this.ensureStream(t);
    this.hub.pushTable(this.stream!, t, this.transport);
  }

  private ensureStream(t: Table | null, extra: StreamDefaults = {}) {
    if (this.stream && this.hub.streams.get(this.stream)?.ended === null) return;
    const meta = this.csv?.meta;
    const fields: StreamDefaults = { ...this.defaults, ...extra };
    const sampleRate = Number(extra.sampleRate ?? meta?.sampleRate ?? this.defaults.sampleRate ?? (t ? inferRate(t, this.hub.set) : null) ?? NaN);
    if (!Number.isFinite(sampleRate)) {
      throw new DecodeError(
        'sample rate unknown: send a "stream" message, add a "# sample_rate = …" line or a time column (t, in seconds), or open the viewer with ?rate=…',
      );
    }
    const units = (extra.units ?? meta?.units ?? this.defaults.units) as StreamMessage['units'];
    const id = `${this.idPrefix}-${nextId++}`;
    this.stream = id;
    this.send({
      hotfire: 1,
      type: 'stream',
      ...fields,
      id,
      source: String(extra.source ?? meta?.source ?? this.defaults.source ?? this.transport),
      sampleRate,
      units,
      channels: fields.channels ?? t?.names ?? undefined,
    });
  }
}

const isPlainRecord = (v: unknown): boolean =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !('hotfire' in v) && Object.values(v).every((x) => typeof x === 'number' || x === null);
