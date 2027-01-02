/**
 * Sample blocks as stored: channel-major (all of channel 0, then channel 1, …), in the stream's own dtype,
 * little-endian, so nothing is converted and every value reads back exactly as the source sent it.
 */
import { createHash } from 'node:crypto';
import { DTYPE_BYTES, type DType } from '../../../src/shared/ingest-protocol.ts';

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export function readValue(v: DataView, offset: number, dtype: DType): number {
  switch (dtype) {
    case 'float32':
      return v.getFloat32(offset, true);
    case 'float64':
      return v.getFloat64(offset, true);
    case 'int16':
      return v.getInt16(offset, true);
    case 'uint16':
      return v.getUint16(offset, true);
    case 'int32':
      return v.getInt32(offset, true);
    case 'uint32':
      return v.getUint32(offset, true);
  }
}

export function writeValue(v: DataView, offset: number, dtype: DType, x: number): void {
  switch (dtype) {
    case 'float32':
      return v.setFloat32(offset, x, true);
    case 'float64':
      return v.setFloat64(offset, x, true);
    case 'int16':
      return v.setInt16(offset, Number.isFinite(x) ? x : 0, true);
    case 'uint16':
      return v.setUint16(offset, Number.isFinite(x) ? x : 0, true);
    case 'int32':
      return v.setInt32(offset, Number.isFinite(x) ? x : 0, true);
    case 'uint32':
      return v.setUint32(offset, Number.isFinite(x) ? x : 0, true);
  }
}

/** One channel of a stored block, as numbers. */
export function channelOf(block: Uint8Array, count: number, ch: number, dtype: DType): Float64Array {
  const B = DTYPE_BYTES[dtype];
  const v = new DataView(block.buffer, block.byteOffset, block.byteLength);
  const out = new Float64Array(count);
  const base = ch * count * B;
  for (let i = 0; i < count; i++) out[i] = readValue(v, base + i * B, dtype);
  return out;
}

/** Samples a..b of a stored block (all channels), still channel-major: a smaller block of the same form. */
export function sliceBlock(block: Uint8Array, channels: number, count: number, a: number, b: number, dtype: DType): Uint8Array {
  const B = DTYPE_BYTES[dtype];
  const k = b - a;
  const out = new Uint8Array(channels * k * B);
  for (let c = 0; c < channels; c++) out.set(block.subarray((c * count + a) * B, (c * count + b) * B), c * k * B);
  return out;
}

/**
 * Reduce samples [from, to) of one channel to `buckets` min/max pairs. `parts` are the stored pieces that
 * overlap the range, each with its first sample; samples in no part (gaps) leave their buckets null.
 * A bucket covers the samples floor(i·n/buckets) … floor((i+1)·n/buckets) − 1 of the range, so every sample is in
 * exactly one bucket and a single spike always shows in the max of its own.
 */
export function minMax(
  parts: Array<{ first: number; values: Float64Array }>,
  from: number,
  to: number,
  buckets: number,
): { min: Array<number | null>; max: Array<number | null> } {
  const n = to - from;
  const min: Array<number | null> = new Array(buckets).fill(null);
  const max: Array<number | null> = new Array(buckets).fill(null);
  for (const p of parts) {
    const a = Math.max(from, p.first);
    const b = Math.min(to, p.first + p.values.length);
    for (let s = a; s < b; s++) {
      const x = p.values[s - p.first];
      const i = Math.floor(((s - from) * buckets) / n);
      if (min[i] === null || x < min[i]!) min[i] = x;
      if (max[i] === null || x > max[i]!) max[i] = x;
    }
  }
  return { min, max };
}
