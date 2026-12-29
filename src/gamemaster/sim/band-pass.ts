/**
 * Second-order resonator (RBJ band-pass biquad), used to colour noise: the stand's structural
 * modes, cavitation crackle, an engine spec's resonances.
 */
export class BandPass {
  private b0 = 0; private b2 = 0; private a1 = 0; private a2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  /** Multiply the output by this to get unit standard deviation from unit white noise. */
  norm = 1;
  f0 = 0;
  q = 0;
  constructor(f0: number, q: number, readonly fs: number) {
    this.tune(f0, q);
  }
  /** New centre frequency and quality, keeping the filter's state (no click). */
  tune(f0: number, q: number): void {
    this.f0 = f0;
    this.q = q;
    const w = (2 * Math.PI * f0) / this.fs;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w)) / a0;
    this.a2 = (1 - alpha) / a0;
    this.norm = 1 / Math.sqrt((Math.PI * f0) / (q * this.fs));
  }
  step(x: number): number {
    const y = this.b0 * x + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}
