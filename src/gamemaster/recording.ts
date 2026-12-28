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

const TAGS = CHANNELS.slice(0, NUM_RAW).map((c) => c.tag);

/** Value of channel `ch`, sample `i`, from channel-major counts, in the chosen units. */
function valueAt(counts: ArrayLike<number>, n: number, ch: number, i: number, units: RecordingUnits): number {
  const x = counts[ch * n + i];
  return units === 'counts' ? x : evalCal(CHANNELS[ch].cal, x);
}

/** Digits to write per channel: enough to keep the ADC's resolution. */
const DIGITS = CHANNELS.slice(0, NUM_RAW).map((c) => Math.max(3, c.decimals + 3));
const fmt = (v: number, ch: number, units: RecordingUnits) => (units === 'counts' ? String(v) : String(+v.toFixed(DIGITS[ch])));

export function writeRecording(
  counts: ArrayLike<number>,
  n: number,
  sampleRate: number,
  format: RecordingFormat,
  units: RecordingUnits,
): ArrayBuffer {
  if (format === 'wav') {
    if (units !== 'eu') throw new Error('WAV has no place to say the values are ADC counts; write WAV in engineering units');
    return wavFloat32(counts, n, sampleRate);
  }
  const enc = new TextEncoder();
  if (format === 'csv' || format === 'tsv') {
    const d = format === 'csv' ? ',' : '\t';
    const out: string[] = [
      `# source = Game Master simulation`,
      `# sample_rate = ${sampleRate}`,
      `# units = ${units}`,
      ['t', ...TAGS].join(d),
    ];
    for (let i = 0; i < n; i++) {
      const row = [(i / sampleRate).toFixed(6)];
      for (let ch = 0; ch < NUM_RAW; ch++) row.push(fmt(valueAt(counts, n, ch, i, units), ch, units));
      out.push(row.join(d));
    }
    return enc.encode(out.join('\n') + '\n').buffer as ArrayBuffer;
  }
  if (format === 'ndjson') {
    const out: string[] = [
      JSON.stringify({ hotfire: 1, type: 'stream', id: 'recording', source: 'Game Master simulation', sampleRate, units }),
    ];
    for (let i = 0; i < n; i++) {
      const rec: Record<string, number> = { t: +(i / sampleRate).toFixed(6) };
      for (let ch = 0; ch < NUM_RAW; ch++) rec[TAGS[ch]] = +fmt(valueAt(counts, n, ch, i, units), ch, units);
      out.push(JSON.stringify(rec));
    }
    return enc.encode(out.join('\n') + '\n').buffer as ArrayBuffer;
  }
  // json: one document, stream fields plus one array per channel
  const columns: Record<string, number[]> = {};
  for (let ch = 0; ch < NUM_RAW; ch++) {
    const col = new Array<number>(n);
    for (let i = 0; i < n; i++) col[i] = +fmt(valueAt(counts, n, ch, i, units), ch, units);
    columns[TAGS[ch]] = col;
  }
  return enc.encode(JSON.stringify({ source: 'Game Master simulation', sampleRate, units, columns })).buffer as ArrayBuffer;
}

/** RIFF/WAVE, IEEE float 32-bit, 16 interleaved channels in the stand's standard order. */
function wavFloat32(counts: ArrayLike<number>, n: number, sampleRate: number): ArrayBuffer {
  const C = NUM_RAW;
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
    for (let ch = 0; ch < C; ch++, o += 4) dv.setFloat32(o, valueAt(counts, n, ch, i, 'eu'), true);
  }
  return buf;
}
