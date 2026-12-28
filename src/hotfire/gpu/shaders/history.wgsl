// ─────────────────────────────────────────────────────────────────────────────
// history.wgsl — the run's whole history as block summaries, for the timeline.
//
// The ring buffer holds the last 2¹⁹ samples per channel at full rate. Behind
// it, every block of B consecutive samples (B a power of two) is summarised in
// the same Stats struct stats.wgsl uses: n, mean, M2, min, max, redline
// exceedances and the first exceedance. Stats merge exactly (Chan et al.), so
// the statistics of any run of whole blocks can be rebuilt from the summaries,
// long after the samples themselves have left the ring.
//
// Store layout, block-major:  blocks[block · channels + channel]
//
// Each block keeps its own shift K_b (its first sample) and its mean relative
// to K_b. Combining blocks into a frame with shift K rebases each one first:
//         mean' = mean_b + (K_b − K)                          (n, M2, min, max unchanged)
// and moves its first-exceedance index by the samples that come before it:
//         firstExceed' = firstExceed_b + (samples before block b in the window)
//
// Entry points:
//   summarize       ring samples   → one Stats per new block       (B samples each)
//   compact         blocks 2j, 2j+1 → block j                        (B doubles)
//   fromBlocks      a run of blocks → partials for stats.wgsl's mergePartials
//   decimateBlocks  a run of blocks → (min, max) and exceedances per screen column
//
// When the store fills, the host compacts it: neighbouring pairs merge, the
// block size doubles, and half the store is free again. History is never
// dropped; it only gets coarser (an hour at 20 kHz is held at 25.6 ms blocks).
// ─────────────────────────────────────────────────────────────────────────────

const WG    : u32 = 256u;
const ITEMS : u32 = 16u;
const CHUNK : u32 = WG * ITEMS;   // blocks per workgroup in fromBlocks
const NONE  : u32 = 0xffffffffu;
const BIG   : f32 = 3.0e38;

struct Stats {
  n : u32, exceed : u32, firstExceed : u32, shift : f32,
  mean : f32, m2 : f32, mn : f32, mx : f32,
};

struct Params {
  ringStart : u32,   // (summarize) ring index of the first sample of the first new block (masked here)
  capMask   : u32,   // (summarize) ring capacity − 1
  blockSize : u32,   // samples per block (compact: the size before compacting)
  first     : u32,   // first block written (summarize), first output block (compact), first block read (fromBlocks, decimateBlocks)
  count     : u32,   // blocks in the store (compact), or in the run being read (fromBlocks, decimateBlocks)
  outStride : u32,   // partials per channel (fromBlocks), screen columns (decimateBlocks)
  chunk     : u32,   // output blocks in this dispatch (compact)
  channels  : u32,
};

@group(0) @binding(0) var<uniform>             p         : Params;
@group(0) @binding(1) var<storage, read>       ring      : array<f32>;
@group(0) @binding(2) var<storage, read>       limits    : array<vec2f>;
@group(0) @binding(3) var<storage, read>       blocks    : array<Stats>;
@group(0) @binding(4) var<storage, read_write> outBlocks : array<Stats>;
@group(0) @binding(5) var<storage, read_write> partials  : array<Stats>;
@group(0) @binding(6) var<storage, read_write> envelope  : array<vec2f>;
@group(0) @binding(7) var<storage, read_write> exceedOut : array<u32>;

var<workgroup> shared_ : array<Stats, WG>;

fn emptyStats() -> Stats {
  return Stats(0u, 0u, NONE, 0.0, 0.0, 0.0, BIG, -BIG);
}

// Chan et al. merge; both inputs must already use the same shift.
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
  r.shift       = a.shift;
  return r;
}

// Re-express a block in a frame with shift k, `before` samples into that frame.
fn rebase(s : Stats, k : f32, before : u32) -> Stats {
  var r = s;
  if (s.n == 0u) { return r; }
  r.mean  = s.mean + (s.shift - k);
  r.shift = k;
  if (s.firstExceed != NONE) { r.firstExceed = s.firstExceed + before; }
  return r;
}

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

// One workgroup per (new block, channel). Same Welford update as stats.wgsl,
// with K = the block's first sample.
// Dispatch: (new blocks, channels, 1)
@compute @workgroup_size(WG)
fn summarize(@builtin(local_invocation_id) lid3 : vec3u,
             @builtin(workgroup_id)        wg   : vec3u) {
  let lid   = lid3.x;
  let ch    = wg.y;
  let base  = ch * (p.capMask + 1u);
  let s0    = p.ringStart + wg.x * p.blockSize;
  let shift = ring[base + (s0 & p.capMask)];
  let lim   = limits[ch];

  var s = emptyStats();
  s.shift = shift;
  for (var i = lid; i < p.blockSize; i = i + WG) {
    let x  = ring[base + ((s0 + i) & p.capMask)];
    let xs = x - shift;
    s.n    = s.n + 1u;
    let d  = xs - s.mean;
    s.mean = s.mean + d / f32(s.n);
    s.m2   = s.m2 + d * (xs - s.mean);
    s.mn   = min(s.mn, x);
    s.mx   = max(s.mx, x);
    if (x < lim.x || x > lim.y) {
      s.exceed      = s.exceed + 1u;
      s.firstExceed = min(s.firstExceed, i);
    }
  }
  let r = reduceWorkgroup(lid, s);
  if (lid == 0u) { outBlocks[(p.first + wg.x) * p.channels + ch] = r; }
}

// One thread per (output block, channel): block j = blocks 2j and 2j + 1 merged.
// Writes to a scratch buffer; the host copies it back over the store.
// Dispatch: (ceil(chunk / 64), channels, 1)
@compute @workgroup_size(64)
fn compact(@builtin(global_invocation_id) gid : vec3u) {
  if (gid.x >= p.chunk) { return; }
  let ch = gid.y;
  let j  = p.first + gid.x;
  let a  = blocks[(2u * j) * p.channels + ch];
  var r  = a;
  if (2u * j + 1u < p.count) {
    r = merge(a, rebase(blocks[(2u * j + 1u) * p.channels + ch], a.shift, p.blockSize));
  }
  outBlocks[gid.x * p.channels + ch] = r;
}

// Blocks [first, first + count) → one partial per 4096 blocks, all with
// K = the shift of block `first`, ready for stats.wgsl's mergePartials.
// Dispatch: (ceil(count / 4096), channels, 1)
@compute @workgroup_size(WG)
fn fromBlocks(@builtin(local_invocation_id) lid3 : vec3u,
              @builtin(workgroup_id)        wg   : vec3u) {
  let lid = lid3.x;
  let ch  = wg.y;
  var k   = 0.0;
  if (p.count > 0u) { k = blocks[p.first * p.channels + ch].shift; }

  var s = emptyStats();
  for (var t = 0u; t < ITEMS; t = t + 1u) {
    let i = wg.x * CHUNK + t * WG + lid;
    if (i < p.count) {
      s = merge(s, rebase(blocks[(p.first + i) * p.channels + ch], k, i * p.blockSize));
    }
  }
  let r = reduceWorkgroup(lid, s);
  if (lid == 0u) { partials[ch * p.outStride + wg.x] = r; }
}

// Same bucket rule as decimate.wgsl, over blocks instead of samples:
//   column b covers blocks [first + ⌊b·count/columns⌋, first + ⌊(b+1)·count/columns⌋), at least one.
// The block min/max are exact, so a one-sample spike anywhere in history still
// shows. Also counts the redline exceedances in each column (for the timeline's alarm marks).
// Limit: columns · count must fit in u32.
// Dispatch: (ceil(columns / 64), channels, 1)
@compute @workgroup_size(64)
fn decimateBlocks(@builtin(global_invocation_id) gid : vec3u) {
  let b  = gid.x;
  let ch = gid.y;
  let columns = p.outStride;
  if (b >= columns) { return; }
  let o = ch * columns + b;
  if (p.count == 0u) {
    envelope[o]  = vec2f(BIG, -BIG);
    exceedOut[o] = 0u;
    return;
  }
  let lo = (b * p.count) / columns;
  var hi = ((b + 1u) * p.count) / columns;
  hi = min(max(hi, lo + 1u), p.count);

  var mn = BIG;
  var mx = -BIG;
  var ex = 0u;
  for (var i = lo; i < hi; i = i + 1u) {
    let s = blocks[(p.first + i) * p.channels + ch];
    mn = min(mn, s.mn);
    mx = max(mx, s.mx);
    ex = ex + s.exceed;
  }
  envelope[o]  = vec2f(mn, mx);
  exceedOut[o] = ex;
}
