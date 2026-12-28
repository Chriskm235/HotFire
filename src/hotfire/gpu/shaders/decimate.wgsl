// ─────────────────────────────────────────────────────────────────────────────
// decimate.wgsl — min/max envelope for plotting ("oscilloscope" decimation)
//
// Squeezes `count` samples into `buckets` screen columns. Bucket b covers window
// indices [lo, hi) with
//      lo = floor(b · count / buckets)
//      hi = floor((b + 1) · count / buckets)      (at least lo + 1)
// and stores (min, max) of those samples. Keeping both extremes means a
// single-sample spike is never lost, unlike averaging or picking every Nth point.
//
// When count < buckets, a bucket holds the single sample at index lo.
// When count = 0, every bucket is written as "empty" (min > max).
//
// Limit: (buckets) · count must fit in u32 → buckets ≤ 4096, count ≤ 2^19.
//
// Dispatch: (ceil(buckets / 64), channels, 1)
// ─────────────────────────────────────────────────────────────────────────────

const BIG : f32 = 3.0e38;

struct Params {
  start   : u32,   // ring slot of window index 0
  count   : u32,   // samples per channel in the window
  capMask : u32,
  buckets : u32,
};

@group(0) @binding(0) var<uniform>             p        : Params;
@group(0) @binding(1) var<storage, read>       ring     : array<f32>;
@group(0) @binding(2) var<storage, read_write> envelope : array<vec2f>;   // (min, max) per bucket

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid : vec3u) {
  let b  = gid.x;
  let ch = gid.y;
  if (b >= p.buckets) { return; }

  if (p.count == 0u) {
    envelope[ch * p.buckets + b] = vec2f(BIG, -BIG);
    return;
  }

  let lo = (b * p.count) / p.buckets;
  var hi = ((b + 1u) * p.count) / p.buckets;
  hi = min(max(hi, lo + 1u), p.count);

  let base = ch * (p.capMask + 1u);
  var mn = BIG;
  var mx = -BIG;
  for (var i = lo; i < hi; i = i + 1u) {
    let x = ring[base + ((p.start + i) & p.capMask)];
    mn = min(mn, x);
    mx = max(mx, x);
  }
  envelope[ch * p.buckets + b] = vec2f(mn, mx);
}
