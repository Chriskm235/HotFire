// ─────────────────────────────────────────────────────────────────────────────
// stats.wgsl — count, mean, variance, min, max and redline exceedances over a
//              window of the ring buffer, for every channel at once.
//
// Numerically stable one-pass algorithm:
//   • each thread folds its samples in with Welford's update
//         n += 1;  d = x − mean;  mean += d / n;  M2 += d · (x − mean)
//   • partial results are combined pairwise with Chan et al.'s merge
//         n = nA + nB;  δ = meanB − meanA
//         mean = meanA + δ · nB / n
//         M2   = M2A + M2B + δ² · nA · nB / n
//   variance = M2 / n  (population).  This avoids the catastrophic cancellation
//   of  E[x²] − E[x]²  in float32 (see the "numerical stability" unit test).
//
// Shifted data: every sample is accumulated as (x − K), where K is the first
// sample of the window, so the float32 accumulators hold small numbers even when
// the signal sits on a large offset. `mean` is therefore stored relative to K
// (field `shift`); the true mean is shift + mean, added on the CPU in float64.
// min, max and the redline checks use the unshifted value x.
//
// Two entry points:
//   fromSamples    — window of raw samples  → one partial per 4096 samples
//   mergePartials  — partials               → one partial per 4096 partials
// The host repeats mergePartials until a single result per channel remains.
//
// Dispatch: (ceil(count / 4096), channels, 1)
// ─────────────────────────────────────────────────────────────────────────────

const WG        : u32 = 256u;
const ITEMS     : u32 = 16u;            // items per thread
const CHUNK     : u32 = WG * ITEMS;     // 4096 items per workgroup
const NONE      : u32 = 0xffffffffu;    // "no exceedance" sentinel
const BIG       : f32 = 3.0e38;

struct Stats {
  n           : u32,   // number of samples
  exceed      : u32,   // samples outside [lo, hi]
  firstExceed : u32,   // window index of the first exceedance (NONE if none)
  shift       : f32,   // K: the window's first sample (see "Shifted data")
  mean        : f32,   // mean of (x − K)
  m2          : f32,   // sum of squared deviations from the mean
  mn          : f32,
  mx          : f32,
};

struct Params {
  start     : u32,   // ring slot of window index 0           (fromSamples)
  count     : u32,   // samples (or partials) per channel
  capMask   : u32,   // ring capacity − 1                       (fromSamples)
  inStride  : u32,   // partials per channel in `inPartials`    (mergePartials)
  outStride : u32,   // partials per channel in `outPartials`
  _p0 : u32, _p1 : u32, _p2 : u32,
};

@group(0) @binding(0) var<uniform>             p           : Params;
@group(0) @binding(1) var<storage, read>       ring        : array<f32>;
@group(0) @binding(2) var<storage, read>       limits      : array<vec2f>;   // (lo, hi) per channel
@group(0) @binding(3) var<storage, read>       inPartials  : array<Stats>;
@group(0) @binding(4) var<storage, read_write> outPartials : array<Stats>;

var<workgroup> shared_ : array<Stats, WG>;

fn emptyStats() -> Stats {
  return Stats(0u, 0u, NONE, 0.0, 0.0, 0.0, BIG, -BIG);
}

fn addSample(s : Stats, x : f32, shift : f32) -> Stats {
  var r  = s;
  let xs = x - shift;
  r.n    = s.n + 1u;
  r.shift = shift;
  let d  = xs - s.mean;
  r.mean = s.mean + d / f32(r.n);
  r.m2   = s.m2 + d * (xs - r.mean);
  r.mn   = min(s.mn, x);
  r.mx   = max(s.mx, x);
  return r;
}

fn merge(a : Stats, b : Stats) -> Stats {
  if (a.n == 0u) { return b; }
  if (b.n == 0u) { return a; }
  let na = f32(a.n);
  let nb = f32(b.n);
  let n  = na + nb;
  let delta = b.mean - a.mean;
  var r : Stats;
  r.n           = a.n + b.n;
  r.mean        = a.mean + delta * (nb / n);
  r.m2          = a.m2 + b.m2 + delta * delta * (na * nb / n);
  r.mn          = min(a.mn, b.mn);
  r.mx          = max(a.mx, b.mx);
  r.exceed      = a.exceed + b.exceed;
  r.firstExceed = min(a.firstExceed, b.firstExceed);
  r.shift       = a.shift;   // every partial of a window uses the same K
  return r;
}

// Tree reduction in workgroup memory: 256 → 128 → … → 1.
fn reduceWorkgroup(lid : u32, s : Stats) -> Stats {
  shared_[lid] = s;
  workgroupBarrier();
  for (var stride = WG / 2u; stride > 0u; stride = stride / 2u) {
    if (lid < stride) {
      shared_[lid] = merge(shared_[lid], shared_[lid + stride]);
    }
    workgroupBarrier();
  }
  return shared_[0];
}

@compute @workgroup_size(WG)
fn fromSamples(@builtin(local_invocation_id) lid3 : vec3u,
               @builtin(workgroup_id)        wg   : vec3u) {
  let lid      = lid3.x;
  let ch       = wg.y;
  let capacity = p.capMask + 1u;
  let lim      = limits[ch];
  let shift    = ring[ch * capacity + (p.start & p.capMask)];   // K = window's first sample

  var s = emptyStats();
  for (var k = 0u; k < ITEMS; k = k + 1u) {
    // Neighbouring threads read neighbouring samples (coalesced memory access).
    let i = wg.x * CHUNK + k * WG + lid;
    if (i < p.count) {
      let x = ring[ch * capacity + ((p.start + i) & p.capMask)];
      s = addSample(s, x, shift);
      if (x < lim.x || x > lim.y) {
        s.exceed      = s.exceed + 1u;
        s.firstExceed = min(s.firstExceed, i);
      }
    }
  }

  let r = reduceWorkgroup(lid, s);
  if (lid == 0u) { outPartials[ch * p.outStride + wg.x] = r; }
}

@compute @workgroup_size(WG)
fn mergePartials(@builtin(local_invocation_id) lid3 : vec3u,
                 @builtin(workgroup_id)        wg   : vec3u) {
  let lid = lid3.x;
  let ch  = wg.y;

  var s = emptyStats();
  for (var k = 0u; k < ITEMS; k = k + 1u) {
    let i = wg.x * CHUNK + k * WG + lid;
    if (i < p.count) {
      s = merge(s, inPartials[ch * p.inStride + i]);
    }
  }

  let r = reduceWorkgroup(lid, s);
  if (lid == 0u) { outPartials[ch * p.outStride + wg.x] = r; }
}
