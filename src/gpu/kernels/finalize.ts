import code from '../shaders/finalize.wgsl?raw';
import { ceilDiv, type GpuContext } from '../context';

/** Bytes per `Final` struct in finalize.wgsl. */
export const FINAL_BYTES = 64;
/** Bytes per `Probe` struct in finalize.wgsl. */
export const PROBE_BYTES = 16;
const NONE = 0xffffffff;

/** Everything the dashboard shows for one channel. Every number is computed on the GPU. */
export interface WindowStats {
  n: number;
  mean: number;
  /** Population variance, M2 / n. */
  variance: number;
  std: number;
  min: number;
  max: number;
  /** Samples outside the channel's redlines. */
  exceedances: number;
  /** Window index of the first exceedance, or null. */
  firstExceedance: number | null;
  /** Seconds between the first exceedance and the newest sample, or null. */
  firstExceedanceAgo: number | null;
  /** Chart y-axis range (the strip chart draws with exactly these values). */
  axisLo: number;
  axisHi: number;
  /** Redline height on the chart, 0 = bottom, 1 = top; null if off-scale or unset. */
  limitLoFrac: number | null;
  limitHiFrac: number | null;
  /** Window length in seconds. */
  windowSeconds: number;
}

export interface ProbeResult {
  min: number;
  max: number;
  secondsAgo: number;
  valid: boolean;
}

/**
 * Read `channels` Final structs out of a readback. This only reinterprets bytes:
 * sentinel values (0xFFFFFFFF, −1) become null, and no arithmetic is done.
 */
export function decodeFinal(data: ArrayBuffer, channels: number, byteOffset = 0): WindowStats[] {
  const u = new Uint32Array(data, byteOffset, channels * 16);
  const f = new Float32Array(data, byteOffset, channels * 16);
  const orNull = (x: number) => (x < 0 ? null : x);
  return Array.from({ length: channels }, (_, ch) => {
    const o = ch * 16;
    return {
      n: u[o],
      exceedances: u[o + 1],
      firstExceedance: u[o + 2] === NONE ? null : u[o + 2],
      mean: f[o + 4],
      variance: f[o + 5],
      std: f[o + 6],
      min: f[o + 7],
      max: f[o + 8],
      axisLo: f[o + 9],
      axisHi: f[o + 10],
      limitLoFrac: orNull(f[o + 11]),
      limitHiFrac: orNull(f[o + 12]),
      windowSeconds: f[o + 13],
      firstExceedanceAgo: orNull(f[o + 14]),
    };
  });
}

export function decodeProbe(data: ArrayBuffer, byteOffset = 0): ProbeResult {
  const f = new Float32Array(data, byteOffset, 4);
  return { min: f[0], max: f[1], secondsAgo: f[2], valid: new Uint32Array(data, byteOffset, 4)[3] === 1 };
}

/** stats.wgsl reduction state → display-ready values. See finalize.wgsl. */
export class FinalizeKernel {
  private readonly channelsPipeline: GPUComputePipeline;
  private readonly probePipeline: GPUComputePipeline;

  constructor(private readonly ctx: GpuContext) {
    this.channelsPipeline = ctx.computePipeline('finalize', code, 'channels');
    this.probePipeline = ctx.computePipeline('finalize', code, 'probe');
  }

  private params(channels: number, sampleRate: number, probeChannel = 0, probePos = 0, buckets = 1) {
    return this.ctx.uniform([
      ['u32', channels], ['f32', sampleRate], ['u32', probeChannel], ['f32', probePos],
      ['u32', buckets], ['u32', 0], ['u32', 0], ['u32', 0],
    ]);
  }

  /**
   * @param stats        `channels` Stats structs from StatsKernel
   * @param limits       vec2f (lo, hi) per channel
   * @param minHalfSpan  f32 per channel (chart autoscale floor)
   * @param out          receives `channels` Final structs (channels × 64 bytes)
   */
  encode(
    enc: GPUCommandEncoder,
    a: { stats: GPUBuffer; limits: GPUBuffer; minHalfSpan: GPUBuffer; channels: number; sampleRate: number; out: GPUBuffer },
  ): void {
    const pass = enc.beginComputePass({ label: 'finalize:channels' });
    pass.setPipeline(this.channelsPipeline);
    pass.setBindGroup(0, this.ctx.device.createBindGroup({
      layout: this.channelsPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.params(a.channels, a.sampleRate) },
        { binding: 1, resource: { buffer: a.stats } },
        { binding: 2, resource: { buffer: a.limits } },
        { binding: 3, resource: { buffer: a.minHalfSpan } },
        { binding: 4, resource: { buffer: a.out } },
      ],
    }));
    pass.dispatchWorkgroups(ceilDiv(a.channels, 64));
    pass.end();
  }

  /** Hover tooltip: value range and time of the envelope column at `position` (0 = left edge, 1 = right edge). */
  encodeProbe(
    enc: GPUCommandEncoder,
    a: { stats: GPUBuffer; envelope: GPUBuffer; channel: number; position: number; buckets: number; sampleRate: number; out: GPUBuffer },
  ): void {
    const pass = enc.beginComputePass({ label: 'finalize:probe' });
    pass.setPipeline(this.probePipeline);
    pass.setBindGroup(0, this.ctx.device.createBindGroup({
      layout: this.probePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.params(0, a.sampleRate, a.channel, a.position, a.buckets) },
        { binding: 1, resource: { buffer: a.stats } },
        { binding: 5, resource: { buffer: a.envelope } },
        { binding: 6, resource: { buffer: a.out } },
      ],
    }));
    pass.dispatchWorkgroups(1);
    pass.end();
  }
}
