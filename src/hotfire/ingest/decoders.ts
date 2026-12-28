/**
 * Format decoders: turn bytes and text in common formats into a table of numbers.
 *
 * Every decoder produces the same thing, a `Table`: column names (or null when the
 * format carries none) and a function that reads value (column, row). The ingest
 * hub then maps columns onto stand channels (channel-map.ts). Decoders only parse;
 * they do no arithmetic on the values, apart from reading the number types a
 * format stores (e.g. little-endian int16 → number).
 *
 * Formats: CSV and TSV (any delimiter), JSON, NDJSON / JSON Lines, little-endian
 * binary arrays (float32, float64, int16, uint16, int32, uint32; interleaved or
 * planar), and WAV (PCM 16/24/32-bit, IEEE float 32/64).
 */
import type { DType, Layout } from '../../shared/ingest-protocol';

export interface Table {
  /** Column names, or null if the format has none (the stream's channel list applies). */
  names: string[] | null;
  /** Number of columns. */
  width: number;
  /** Number of rows (samples). */
  count: number;
  /** Value of column `col` in row `row`; NaN if absent or not a number. */
  get(col: number, row: number): number;
}

export class DecodeError extends Error {}

// ── binary arrays ───────────────────────────────────────────────────────────

const BYTES: Record<DType, number> = { float32: 4, float64: 8, int16: 2, uint16: 2, int32: 4, uint32: 4 };

/** View `bytes` as little-endian numbers of type `dtype`, copying only if the alignment or host byte order demands it. */
export function typedView(bytes: ArrayBuffer | ArrayBufferView, dtype: DType): ArrayLike<number> {
  const buf = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = BYTES[dtype];
  if (buf.byteLength % size !== 0) throw new DecodeError(`${buf.byteLength} bytes is not a whole number of ${dtype} values`);
  const n = buf.byteLength / size;
  const Ctor = { float32: Float32Array, float64: Float64Array, int16: Int16Array, uint16: Uint16Array, int32: Int32Array, uint32: Uint32Array }[dtype];
  if (LITTLE_ENDIAN_HOST && buf.byteOffset % size === 0) return new Ctor(buf.buffer as ArrayBuffer, buf.byteOffset, n);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Ctor(n);
  const read = {
    float32: (i: number) => dv.getFloat32(i * 4, true),
    float64: (i: number) => dv.getFloat64(i * 8, true),
    int16: (i: number) => dv.getInt16(i * 2, true),
    uint16: (i: number) => dv.getUint16(i * 2, true),
    int32: (i: number) => dv.getInt32(i * 4, true),
    uint32: (i: number) => dv.getUint32(i * 4, true),
  }[dtype];
  for (let i = 0; i < n; i++) out[i] = read(i);
  return out;
}
const LITTLE_ENDIAN_HOST = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** A binary payload of `width` channels. */
export function binaryTable(bytes: ArrayBuffer | ArrayBufferView, dtype: DType, layout: Layout, width: number): Table {
  if (!(width >= 1)) throw new DecodeError('a binary payload needs at least one channel');
  const v = typedView(bytes, dtype);
  if (v.length % width !== 0) throw new DecodeError(`${v.length} values do not divide into ${width} channels`);
  const count = v.length / width;
  const get = layout === 'planar' ? (c: number, i: number) => v[c * count + i] : (c: number, i: number) => v[i * width + c];
  return { names: null, width, count, get };
}

// ── JSON shapes ─────────────────────────────────────────────────────────────

/** { PC: [..], "PINJ-OX": [..] }: one array per channel. Rows = the longest array; short arrays read NaN at the end. */
export function columnsTable(columns: Record<string, ArrayLike<number>>): Table {
  const names = Object.keys(columns);
  const arrays = names.map((n) => columns[n]);
  for (const [i, a] of arrays.entries()) {
    if (!a || typeof a.length !== 'number') throw new DecodeError(`column "${names[i]}" is not an array`);
  }
  const count = arrays.reduce((m, a) => Math.max(m, a.length), 0);
  return { names, width: names.length, count, get: (c, i) => num(arrays[c][i]) };
}

/** [[v0, v1, …], …]: one array per sample, in the stream's channel order. */
export function rowsTable(rows: ArrayLike<number>[], width?: number): Table {
  if (!Array.isArray(rows)) throw new DecodeError('rows must be an array');
  const w = width ?? rows.reduce((m, r) => Math.max(m, r?.length ?? 0), 0);
  return { names: null, width: w, count: rows.length, get: (c, i) => num(rows[i]?.[c]) };
}

/** [{ PC: 125.1, "PINJ-OX": 163 }, …]: one object per sample. Columns = every key that appears. */
export function recordsTable(records: Record<string, unknown>[]): Table {
  if (!Array.isArray(records)) throw new DecodeError('records must be an array');
  const seen = new Map<string, number>();
  for (const r of records) for (const k of Object.keys(r ?? {})) if (!seen.has(k)) seen.set(k, seen.size);
  const names = [...seen.keys()];
  return { names, width: names.length, count: records.length, get: (c, i) => num(records[i]?.[names[c]]) };
}

const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN);

// ── CSV / TSV ───────────────────────────────────────────────────────────────

/** Settings a delimited file can carry in comment lines: `# sample_rate = 20000`, `# units: counts`, `# source = Stand 3`. */
export interface TextMeta {
  sampleRate?: number;
  units?: string;
  source?: string;
}

/**
 * Streaming parser for delimited text. Push text in any pieces (a file at once, or
 * WebSocket frames); each push returns the complete rows it finished.
 *
 *  - Lines starting with '#' are comments; `# key = value` / `# key: value` set metadata.
 *  - The delimiter is found on the first non-comment line: tab, then ';', then ','.
 *  - That line is a header if any field in it is not a number. Without a header,
 *    columns follow the stream's channel list.
 *  - Fields may be double-quoted; "" inside quotes is a literal quote.
 *  - An empty or non-numeric field reads as NaN (the hub then holds that channel's last value).
 */
export class DelimitedParser {
  names: string[] | null = null;
  readonly meta: TextMeta = {};
  private delimiter: string | null = null;
  private partial = '';
  private width = 0;

  push(text: string, final = false): Table | null {
    const data = this.partial + text;
    const lines = data.split(/\r?\n/);
    this.partial = final ? '' : lines.pop()!;
    const rows: number[][] = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (line === '') continue;
      if (line.startsWith('#')) {
        this.comment(line.slice(1));
        continue;
      }
      if (this.delimiter === null) {
        this.delimiter = line.includes('\t') ? '\t' : line.includes(';') ? ';' : ',';
        const fields = splitFields(line, this.delimiter);
        this.width = fields.length;
        if (fields.some((f) => f.trim() === '' || !Number.isFinite(Number(f)))) {
          this.names = fields.map((f) => f.trim());
          continue;
        }
      }
      const fields = splitFields(line, this.delimiter);
      this.width = Math.max(this.width, fields.length);
      rows.push(fields.map((f) => (f.trim() === '' ? Number.NaN : Number(f))));
    }
    if (rows.length === 0) return null;
    return { names: this.names, width: this.width, count: rows.length, get: (c, i) => rows[i][c] ?? Number.NaN };
  }

  private comment(body: string) {
    const m = /^\s*([A-Za-z_ ]+?)\s*[:=]\s*(.+?)\s*$/.exec(body);
    if (!m) return;
    const key = m[1].toLowerCase().replace(/[\s_]+/g, '');
    const value = m[2];
    if (key === 'samplerate' || key === 'rate' || key === 'fs' || key === 'samplerateHz'.toLowerCase()) {
      const r = Number(value.replace(/\s*hz$/i, ''));
      if (Number.isFinite(r) && r > 0) this.meta.sampleRate = r;
    } else if (key === 'units' || key === 'unit') this.meta.units = value.toLowerCase();
    else if (key === 'source') this.meta.source = value;
  }
}

function splitFields(line: string, delimiter: string): string[] {
  if (!line.includes('"')) return line.split(delimiter);
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      out.push(field);
      field = '';
    } else field += ch;
  }
  out.push(field);
  return out;
}

// ── WAV ─────────────────────────────────────────────────────────────────────

export interface WavInfo {
  sampleRate: number;
  channels: number;
  /** 'pcm16' | 'pcm24' | 'pcm32' | 'float32' | 'float64' */
  encoding: string;
  table: Table;
}

/**
 * RIFF/WAVE with PCM or IEEE-float samples (format tags 1 and 3, or the same inside
 * WAVE_FORMAT_EXTENSIBLE). Samples are interleaved; integer PCM is read as the
 * signed integers stored in the file, floats as stored.
 */
export function parseWav(bytes: ArrayBuffer | ArrayBufferView): WavInfo {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = (o: number) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (u8.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new DecodeError('not a RIFF/WAVE file');
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  let data: Uint8Array | null = null;
  for (let o = 12; o + 8 <= u8.byteLength; ) {
    const id = tag(o);
    const size = dv.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      let format = dv.getUint16(body, true);
      if (format === 0xfffe && size >= 40) format = dv.getUint16(body + 24, true); // extensible: sub-format GUID starts with the tag
      fmt = { format, channels: dv.getUint16(body + 2, true), rate: dv.getUint32(body + 4, true), bits: dv.getUint16(body + 14, true) };
    } else if (id === 'data') {
      data = u8.subarray(body, Math.min(u8.byteLength, body + size));
    }
    o = body + size + (size & 1); // chunks are word-aligned
  }
  if (!fmt) throw new DecodeError('WAV file has no fmt chunk');
  if (!data) throw new DecodeError('WAV file has no data chunk');
  const { format, channels, rate, bits } = fmt;
  if (channels < 1) throw new DecodeError('WAV file has no channels');
  let encoding: string;
  let values: ArrayLike<number>;
  if (format === 3 && bits === 32) [encoding, values] = ['float32', typedView(data, 'float32')];
  else if (format === 3 && bits === 64) [encoding, values] = ['float64', typedView(data, 'float64')];
  else if (format === 1 && bits === 16) [encoding, values] = ['pcm16', typedView(data, 'int16')];
  else if (format === 1 && bits === 32) [encoding, values] = ['pcm32', typedView(data, 'int32')];
  else if (format === 1 && bits === 24) {
    encoding = 'pcm24';
    const n = Math.floor(data.byteLength / 3);
    const out = new Int32Array(n);
    for (let i = 0; i < n; i++) out[i] = ((data[i * 3] | (data[i * 3 + 1] << 8) | (data[i * 3 + 2] << 16)) << 8) >> 8;
    values = out;
  } else throw new DecodeError(`unsupported WAV encoding: format ${format}, ${bits}-bit (use PCM 16/24/32 or float 32/64)`);
  const count = Math.floor(values.length / channels);
  return { sampleRate: rate, channels, encoding, table: { names: null, width: channels, count, get: (c, i) => values[i * channels + c] } };
}

/** Sample rate implied by a time column: (rows − 1) / (t_last − t_first), rounded to a whole number of hertz. */
export function rateFromTime(table: Table, timeColumn: number): number | null {
  if (timeColumn < 0 || table.count < 2) return null;
  const t0 = table.get(timeColumn, 0);
  const t1 = table.get(timeColumn, table.count - 1);
  const span = t1 - t0;
  if (!Number.isFinite(span) || span <= 0) return null;
  return Math.round((table.count - 1) / span);
}
