/**
 * Small helpers around a GPUDevice. The same code runs in the browser
 * (navigator.gpu) and in Node for the unit tests (Dawn via the `webgpu` package).
 */

export type UniformField = readonly ['u32' | 'f32', number];

/** Every uniform block gets a 256-byte slot (the WebGPU minimum offset alignment). */
const SLOT_BYTES = 256;
const SLOTS = 512;

export class GpuContext {
  /**
   * One uniform buffer shared by every dispatch in a submit. Each dispatch gets
   * its own 256-byte slot, so two dispatches never see each other's parameters.
   */
  private readonly arena: GPUBuffer;
  private readonly staging = new ArrayBuffer(SLOT_BYTES * SLOTS);
  private used = 0;
  /** Number of submits so far. Lets callers know when buffers written this frame are free again. */
  submits = 0;

  constructor(readonly device: GPUDevice) {
    this.arena = device.createBuffer({
      label: 'uniform-arena',
      size: SLOT_BYTES * SLOTS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  /** Pack fields (in order, 4 bytes each) into a fresh uniform slot. */
  uniform(fields: readonly UniformField[]): GPUBufferBinding {
    if (this.used >= SLOTS) throw new Error('Uniform arena full: submit() more often.');
    const offset = this.used * SLOT_BYTES;
    const view = new DataView(this.staging, offset, SLOT_BYTES);
    fields.forEach(([type, value], i) => {
      if (type === 'u32') view.setUint32(i * 4, value >>> 0, true);
      else view.setFloat32(i * 4, value, true);
    });
    this.used++;
    return { buffer: this.arena, offset, size: Math.max(16, Math.ceil((fields.length * 4) / 16) * 16) };
  }

  /** Upload this submit's uniforms, then submit the encoder. */
  submit(encoder: GPUCommandEncoder): void {
    if (this.used > 0) {
      this.device.queue.writeBuffer(this.arena, 0, this.staging, 0, this.used * SLOT_BYTES);
    }
    this.device.queue.submit([encoder.finish()]);
    this.used = 0;
    this.submits++;
  }

  storage(label: string, bytes: number, extraUsage = 0): GPUBuffer {
    return this.device.createBuffer({
      label,
      size: Math.max(16, Math.ceil(bytes / 4) * 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | extraUsage,
    });
  }

  upload(label: string, data: Float32Array | Uint32Array): GPUBuffer {
    const buffer = this.storage(label, data.byteLength);
    this.device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength);
    return buffer;
  }

  /** Copy `bytes` from a GPU buffer back to the CPU. Used by tests and readbacks. */
  async read(buffer: GPUBuffer, bytes: number, offset = 0): Promise<ArrayBuffer> {
    const size = Math.ceil(bytes / 4) * 4;
    const staging = this.device.createBuffer({
      size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(buffer, offset, staging, 0, size);
    this.submit(enc);
    await staging.mapAsync(GPUMapMode.READ);
    const copy = staging.getMappedRange().slice(0);
    staging.unmap();
    staging.destroy();
    return copy;
  }

  computePipeline(label: string, code: string, entryPoint: string, constants?: Record<string, number>): GPUComputePipeline {
    const module = this.device.createShaderModule({ label, code });
    return this.device.createComputePipeline({
      label: `${label}:${entryPoint}`,
      layout: 'auto',
      compute: { module, entryPoint, constants },
    });
  }
}

/**
 * Ring buffer of calibrated samples on the GPU, channel-major:
 *   value(channel, slot) = buffer[channel * capacity + slot]
 * capacity is a power of two so wrap-around is a bit-mask: slot = index & (capacity − 1).
 */
export interface RingBuffer {
  buffer: GPUBuffer;
  capacity: number;
  channels: number;
}

export function createRing(ctx: GpuContext, channels: number, capacity: number): RingBuffer {
  if (!Number.isInteger(Math.log2(capacity))) throw new Error(`Ring capacity must be a power of two, got ${capacity}`);
  return { buffer: ctx.storage('ring', channels * capacity * 4), capacity, channels };
}

export const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b);
