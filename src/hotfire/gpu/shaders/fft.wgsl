// ─────────────────────────────────────────────────────────────────────────────
// fft.wgsl — amplitude spectrum of one ring-buffer channel (e.g. vibration)
//
// Steps (each is its own dispatch):
//   load       x[i] = ring[start + i] · window[i]                    (complex, imag = 0)
//   stage      one radix-2 Stockham butterfly stage; run log2(N) times, ping-ponging
//   magnitude  A[k] = |X[k]| / Σw            for k = 0 and k = N/2
//              A[k] = 2 · |X[k]| / Σw        for 0 < k < N/2
//              → a sine of amplitude a on an exact bin reads as a, for any window
//   peak       index and value of the largest A[k] for k ≥ 1 (DC is skipped),
//              and its frequency  f = k · sampleRate / N  in Hz
//
// Twiddle factors exp(−2πi·k/N) and the window are computed on the CPU in float64
// and uploaded as tables. WGSL sin/cos only guarantee ~2^-11 absolute accuracy,
// so the tables make the result independent of the GPU vendor's trig accuracy.
//
// Stockham stage with sub-transform length n and stride s (n·s = N on the first
// stage, then n halves and s doubles). For thread t < N/2:  p = t / s,  q = t % s,
//      a = src[q + s·p]          b = src[q + s·(p + n/2)]
//      dst[q + s·2p]     = a + b
//      dst[q + s·(2p+1)] = (a − b) · W_n^p ,   W_n^p = twiddle[p · N/n]
// The output comes out in natural order (no bit-reversal pass needed).
// ─────────────────────────────────────────────────────────────────────────────

const WG : u32 = 256u;

struct Params {
  start     : u32,   // ring slot of the first sample        (load)
  capMask   : u32,   //                                       (load)
  channel   : u32,   // which channel to transform            (load)
  N         : u32,   // transform size (power of two)
  n         : u32,   // current sub-transform length          (stage)
  s         : u32,   // current stride                        (stage)
  sampleRate : f32,  // samples per second                      (peak)
  windowSum : f32,   // Σ window[i]                            (magnitude)
};

struct Peak {
  bin       : u32,
  amplitude : f32,
  hz        : f32,
  _pad      : f32,
};

@group(0) @binding(0) var<uniform>             p       : Params;
@group(0) @binding(1) var<storage, read>       ring    : array<f32>;
@group(0) @binding(2) var<storage, read>       window_ : array<f32>;
@group(0) @binding(3) var<storage, read>       twiddle : array<vec2f>;
@group(0) @binding(4) var<storage, read>       src     : array<vec2f>;
@group(0) @binding(5) var<storage, read_write> dst     : array<vec2f>;
@group(0) @binding(6) var<storage, read_write> amp     : array<f32>;
@group(0) @binding(7) var<storage, read_write> peakOut : Peak;

fn cmul(a : vec2f, b : vec2f) -> vec2f {
  return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

@compute @workgroup_size(WG)
fn load(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= p.N) { return; }
  let capacity = p.capMask + 1u;
  let x = ring[p.channel * capacity + ((p.start + i) & p.capMask)];
  dst[i] = vec2f(x * window_[i], 0.0);
}

@compute @workgroup_size(WG)
fn stage(@builtin(global_invocation_id) gid : vec3u) {
  let t = gid.x;
  if (t >= p.N / 2u) { return; }
  let m  = p.n / 2u;
  let pp = t / p.s;
  let q  = t % p.s;
  let a  = src[q + p.s * pp];
  let b  = src[q + p.s * (pp + m)];
  let w  = twiddle[pp * (p.N / p.n)];
  dst[q + p.s * (2u * pp)]      = a + b;
  dst[q + p.s * (2u * pp + 1u)] = cmul(a - b, w);
}

@compute @workgroup_size(WG)
fn magnitude(@builtin(global_invocation_id) gid : vec3u) {
  let k = gid.x;
  let half = p.N / 2u;
  if (k > half) { return; }
  var a = length(src[k]) / p.windowSum;
  if (k > 0u && k < half) { a = 2.0 * a; }
  amp[k] = a;
}

var<workgroup> bestAmp : array<f32, WG>;
var<workgroup> bestBin : array<u32, WG>;

// Single workgroup. Ties go to the lower bin.
@compute @workgroup_size(WG)
fn peak(@builtin(local_invocation_id) lid3 : vec3u) {
  let lid  = lid3.x;
  let half = p.N / 2u;
  var ba = -1.0;
  var bb = 0u;
  for (var k = 1u + lid; k <= half; k = k + WG) {
    let a = amp[k];
    if (a > ba) { ba = a; bb = k; }
  }
  bestAmp[lid] = ba;
  bestBin[lid] = bb;
  workgroupBarrier();
  for (var stride = WG / 2u; stride > 0u; stride = stride / 2u) {
    if (lid < stride) {
      let oa = bestAmp[lid + stride];
      let ob = bestBin[lid + stride];
      if (oa > bestAmp[lid] || (oa == bestAmp[lid] && ob < bestBin[lid])) {
        bestAmp[lid] = oa;
        bestBin[lid] = ob;
      }
    }
    workgroupBarrier();
  }
  if (lid == 0u) {
    peakOut.bin       = bestBin[0];
    peakOut.amplitude = bestAmp[0];
    peakOut.hz        = f32(bestBin[0]) * p.sampleRate / f32(p.N);
    peakOut._pad      = 0.0;
  }
}
