// ─────────────────────────────────────────────────────────────────────────────
// finalize.wgsl — turns the raw reduction state from stats.wgsl into the values
//                 the dashboard displays, so the CPU does no arithmetic on them.
//
// One thread per channel (entry point `channels`):
//
//   mean       = K + mean(x − K)              K = window's first sample ("shifted data")
//   variance   = M2 / n                       population variance; 0 if n = 0
//   stdDev     = √variance
//
//   Chart autoscale (render.wgsl draws with these same numbers):
//     c = (min + max) / 2,   h = 1.1 · max((max − min) / 2, minHalfSpan)
//     axisLo = c − h,        axisHi = c + h          ([−1, 1] if n = 0)
//
//   Redline position on the chart, 0 = bottom edge, 1 = top edge:
//     frac = (limit − axisLo) / (axisHi − axisLo),   −1 if the limit is off-scale or unset
//
//   windowSeconds        = n / sampleRate
//   firstExceedanceAgo_s = (n − firstExceed) / sampleRate,   −1 if no exceedance
//
// One thread total (entry point `probe`): the hover tooltip. Mouse position u in [0, 1):
//   bucket     = min(floor(u · buckets), buckets − 1)
//   min, max   = that envelope column (from decimate.wgsl)
//   secondsAgo = (1 − (bucket + ½) / buckets) · n / sampleRate     (centre of the column)
//
// Precision note: the mean leaves the GPU as float32, so it carries one final
// rounding (relative error ≤ 2⁻²⁴ ≈ 6·10⁻⁸; 0.03 at a value of 10⁶). That is far below
// any sensor's resolution. The accumulation itself stays exact to that level because
// stats.wgsl works on x − K.
// ─────────────────────────────────────────────────────────────────────────────

const NONE    : u32 = 0xffffffffu;
const NO_LIMIT: f32 = 1.0e37;          // |limit| above this means "no redline"

struct Stats {
  n : u32, exceed : u32, firstExceed : u32, shift : f32,
  mean : f32, m2 : f32, mn : f32, mx : f32,
};

// 64 bytes. Field order is mirrored by decodeFinal() in kernels/finalize.ts.
struct Final {
  n                    : u32,
  exceedances          : u32,
  firstExceedance      : u32,   // window index, NONE if none
  _pad0                : u32,
  mean                 : f32,
  variance             : f32,
  stdDev               : f32,
  min                  : f32,
  max                  : f32,
  axisLo               : f32,
  axisHi               : f32,
  limitLoFrac          : f32,
  limitHiFrac          : f32,
  windowSeconds        : f32,
  firstExceedanceAgo_s : f32,
  _pad1                : f32,
};

struct Probe {
  min        : f32,
  max        : f32,
  secondsAgo : f32,
  valid      : u32,
};

struct Params {
  channels     : u32,
  sampleRate   : f32,
  probeChannel : u32,   // (probe)
  probePos     : f32,   // (probe) mouse x across the chart, 0 = left, 1 = right
  buckets      : u32,   // (probe)
  _p0 : u32, _p1 : u32, _p2 : u32,
};

@group(0) @binding(0) var<uniform>             p           : Params;
@group(0) @binding(1) var<storage, read>       stats       : array<Stats>;
@group(0) @binding(2) var<storage, read>       limits      : array<vec2f>;   // (lo, hi) per channel
@group(0) @binding(3) var<storage, read>       minHalfSpan : array<f32>;
@group(0) @binding(4) var<storage, read_write> out         : array<Final>;
@group(0) @binding(5) var<storage, read>       envelope    : array<vec2f>;
@group(0) @binding(6) var<storage, read_write> probeOut    : Probe;

fn limitFrac(limit : f32, lo : f32, hi : f32) -> f32 {
  if (abs(limit) > NO_LIMIT || limit < lo || limit > hi) { return -1.0; }
  return (limit - lo) / (hi - lo);
}

@compute @workgroup_size(64)
fn channels(@builtin(global_invocation_id) gid : vec3u) {
  let ch = gid.x;
  if (ch >= p.channels) { return; }
  let s = stats[ch];

  var f : Final;
  f.n               = s.n;
  f.exceedances     = s.exceed;
  f.firstExceedance = s.firstExceed;
  f._pad0           = 0u;
  f._pad1           = 0.0;

  if (s.n == 0u) {
    f.mean = 0.0; f.variance = 0.0; f.stdDev = 0.0; f.min = 0.0; f.max = 0.0;
    f.axisLo = -1.0; f.axisHi = 1.0;
  } else {
    f.mean     = s.shift + s.mean;
    f.variance = max(s.m2 / f32(s.n), 0.0);
    f.stdDev   = sqrt(f.variance);
    f.min      = s.mn;
    f.max      = s.mx;
    let c = 0.5 * (s.mn + s.mx);
    let h = 1.1 * max(0.5 * (s.mx - s.mn), minHalfSpan[ch]);
    f.axisLo = c - h;
    f.axisHi = c + h;
  }

  let lim = limits[ch];
  f.limitLoFrac = limitFrac(lim.x, f.axisLo, f.axisHi);
  f.limitHiFrac = limitFrac(lim.y, f.axisLo, f.axisHi);

  f.windowSeconds = f32(s.n) / p.sampleRate;
  if (s.firstExceed == NONE) {
    f.firstExceedanceAgo_s = -1.0;
  } else {
    f.firstExceedanceAgo_s = f32(s.n - s.firstExceed) / p.sampleRate;
  }
  out[ch] = f;
}

@compute @workgroup_size(1)
fn probe() {
  let bucket = min(u32(max(p.probePos, 0.0) * f32(p.buckets)), p.buckets - 1u);
  let e = envelope[p.probeChannel * p.buckets + bucket];
  let n = stats[p.probeChannel].n;
  var r : Probe;
  r.min        = e.x;
  r.max        = e.y;
  r.secondsAgo = (1.0 - (f32(bucket) + 0.5) / f32(p.buckets)) * f32(n) / p.sampleRate;
  r.valid      = select(0u, 1u, e.x <= e.y);
  probeOut = r;
}
