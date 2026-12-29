/**
 * Write a simulated run to a file in one of the formats HotFire reads
 * (docs/API.md). Useful as test data for HotFire, and as worked examples of
 * each format for anyone writing their own data source.
 *
 * The simulator produces 16-bit ADC counts. With units 'eu' the counts are
 * converted with the stand's calibrations, as a DAQ that reports engineering
 * units would; with 'counts' they are written as they are.
 */
import { CHANNELS, NUM_RAW, evalCal } from '../shared/channels';

export type RecordingFormat = 'csv' | 'tsv' | 'ndjson' | 'json' | 'wav';
export type RecordingUnits = 'eu' | 'counts';

export const RECORDING_FORMATS: Array<{ id: RecordingFormat; label: string; ext: string; mime: string }> = [
  { id: 'csv', label: 'CSV', ext: 'csv', mime: 'text/csv' },
  { id: 'tsv', label: 'TSV', ext: 'tsv', mime: 'text/tab-separated-values' },
  { id: 'ndjson', label: 'NDJSON (JSON Lines)', ext: 'ndjson', mime: 'application/x-ndjson' },
  { id: 'json', label: 'JSON (columns)', ext: 'json', mime: 'application/json' },
  { id: 'wav', label: 'WAV (float32)', ext: 'wav', mime: 'audio/wav' },
];

/** One column of a recording: its name, and its value at sample i as text-ready number. */
interface Column {
  name: string;
  value: (i: number) => number;
  /** Digits after the point (null: write the number as it is). */
  digits: number | null;
}

/** The biprop simulator's channel-major counts, as columns in the chosen units. */
function bipropColumns(counts: ArrayLike<number>, n: number, units: RecordingUnits): Column[] {
  return CHANNELS.slice(0, NUM_RAW).map((c, ch) => ({
    name: c.tag,
    value: (i: number) => (units === 'counts' ? counts[ch * n + i] : evalCal(c.cal, counts[ch * n + i])),
    // enough digits to keep the ADC's resolution
    digits: units === 'counts' ? null : Math.max(3, c.decimals + 3),
  }));
}

export function writeRecording(
  counts: ArrayLike<number>,
  n: number,
  sampleRate: number,
  format: RecordingFormat,
  units: RecordingUnits,
): ArrayBuffer {
  if (format === 'wav' && units !== 'eu') throw new Error('WAV has no place to say the values are ADC counts; write WAV in engineering units');
  return write(bipropColumns(counts, n, units), n, sampleRate, format, units);
}

/** A spec simulation's engineering units (channel-major float32), one column per sensor id. */
export function writeSpecRecording(values: Float32Array, n: number, sampleRate: number, format: RecordingFormat, ids: string[]): ArrayBuffer {
  const cols = ids.map((name, ch) => ({ name, value: (i: number) => values[ch * n + i], digits: 4 }));
  return write(cols, n, sampleRate, format, 'eu');
}

function write(cols: Column[], n: number, sampleRate: number, format: RecordingFormat, units: RecordingUnits): ArrayBuffer {
  const fmt = (c: Column, i: number) => {
    const v = c.value(i);
    return c.digits === null ? v : +v.toFixed(c.digits);
  };
  if (format === 'wav') return wavFloat32(cols, n, sampleRate);
  const enc = new TextEncoder();
  if (format === 'csv' || format === 'tsv') {
    const d = format === 'csv' ? ',' : '\t';
    const out: string[] = [
      `# source = Game Master simulation`,
      `# sample_rate = ${sampleRate}`,
      `# units = ${units}`,
      ['t', ...cols.map((c) => c.name)].join(d),
    ];
    for (let i = 0; i < n; i++) {
      const row = [(i / sampleRate).toFixed(6)];
      for (const c of cols) row.push(String(fmt(c, i)));
      out.push(row.join(d));
    }
    return enc.encode(out.join('\n') + '\n').buffer as ArrayBuffer;
  }
  if (format === 'ndjson') {
    const out: string[] = [JSON.stringify({ hotfire: 1, type: 'stream', id: 'recording', source: 'Game Master simulation', sampleRate, units })];
    for (let i = 0; i < n; i++) {
      const rec: Record<string, number> = { t: +(i / sampleRate).toFixed(6) };
      for (const c of cols) rec[c.name] = fmt(c, i);
      out.push(JSON.stringify(rec));
    }
    return enc.encode(out.join('\n') + '\n').buffer as ArrayBuffer;
  }
  // json: one document, stream fields plus one array per channel
  const columns: Record<string, number[]> = {};
  for (const c of cols) {
    const col = new Array<number>(n);
    for (let i = 0; i < n; i++) col[i] = fmt(c, i);
    columns[c.name] = col;
  }
  return enc.encode(JSON.stringify({ source: 'Game Master simulation', sampleRate, units, columns })).buffer as ArrayBuffer;
}

/** RIFF/WAVE, IEEE float 32-bit, the columns interleaved in order. */
function wavFloat32(cols: Column[], n: number, sampleRate: number): ArrayBuffer {
  const C = cols.length;
  const dataBytes = n * C * 4;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 3, true); // IEEE float
  dv.setUint16(22, C, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * C * 4, true);
  dv.setUint16(32, C * 4, true);
  dv.setUint16(34, 32, true);
  str(36, 'data');
  dv.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < C; ch++, o += 4) dv.setFloat32(o, cols[ch].value(i), true);
  }
  return buf;
}
