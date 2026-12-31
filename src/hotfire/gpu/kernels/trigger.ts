import { ceilDiv, type GpuContext, type RingBuffer } from '../context';
import type { ChannelSet } from '../../../shared/spec/channel-set';
import { TRIGGER_BYTES, triggersOf, triggerWgsl, type RuleTrigger } from '../../../shared/spec/triggers';

/**
 * The failure library's per-sample triggers (shared/spec/triggers.ts), run on each new chunk after
 * the derived channels. Their tally builds up until the engine reads it back and clears it; a spec
 * with no triggers dispatches nothing.
 */
export class TriggerKernel {
  readonly triggers: RuleTrigger[];
  /** Per trigger: first, last, count (see triggerWgsl) */
  readonly tally: GPUBuffer;
  private readonly pipeline: GPUComputePipeline | null;
  /** The tally must be emptied before the next chunk (a reset since) */
  private stale = true;

  constructor(private readonly ctx: GpuContext, readonly set: ChannelSet) {
    this.triggers = triggersOf(set);
    this.tally = ctx.storage('trigger-tally', Math.max(1, this.triggers.length) * TRIGGER_BYTES);
    this.pipeline = this.triggers.length ? ctx.computePipeline(`triggers:${set.spec.id}`, triggerWgsl(set, this.triggers), 'main') : null;
  }

  get bytes(): number {
    return this.triggers.length * TRIGGER_BYTES;
  }

  /** Tally the `count` samples from ring slot `head`, the first being stream sample `base`. */
  encode(enc: GPUCommandEncoder, a: { ring: RingBuffer; head: number; count: number; base: number }): void {
    if (a.count === 0 || !this.pipeline) return;
    if (this.stale) this.clear(enc);
    const bind = this.ctx.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.ctx.uniform([['u32', a.head], ['u32', a.count], ['u32', a.ring.capacity - 1], ['u32', a.base >>> 0]]) },
        { binding: 1, resource: { buffer: a.ring.buffer } },
        { binding: 2, resource: { buffer: this.tally } },
      ],
    });
    const pass = enc.beginComputePass({ label: 'triggers' });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(ceilDiv(a.count, 256));
    pass.end();
  }

  /** Empty the tally: after it is copied out, and when the stream starts again. */
  clear(enc: GPUCommandEncoder): void {
    this.stale = false;
    if (this.triggers.length) enc.clearBuffer(this.tally);
  }

  /** Forget the tally at the next chunk (a new source). */
  reset(): void {
    this.stale = true;
  }
}
