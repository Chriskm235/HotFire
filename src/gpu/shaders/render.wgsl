// ─────────────────────────────────────────────────────────────────────────────
// render.wgsl — draws strip charts and the spectrum straight from GPU buffers.
// No sample data goes back through the CPU to be plotted.
//
// Envelope: one instanced quad per screen column, spanning that column's (min, max)
// from decimate.wgsl. It is joined to the previous column's midpoint so a smooth
// signal reads as a continuous trace, and it is at least `minPx` tall.
//
// Autoscale (must match yRange() in charts.ts, which labels the axis):
//   c = (min + max) / 2,  h = max((max − min) / 2, minHalfSpan)
//   visible range = [c − 1.1·h, c + 1.1·h]
// min and max come from the window statistics computed by stats.wgsl.
// ─────────────────────────────────────────────────────────────────────────────

struct Stats {
  n : u32, exceed : u32, firstExceed : u32, shift : f32,
  mean : f32, m2 : f32, mn : f32, mx : f32,
};

struct View {
  channel     : u32,
  buckets     : u32,
  pxHeight    : f32,
  minHalfSpan : f32,
  color       : vec4f,
  limitLo     : f32,
  limitHi     : f32,
  minPx       : f32,
  _pad        : f32,
};

@group(0) @binding(0) var<uniform>       v        : View;
@group(0) @binding(1) var<storage, read> envelope : array<vec2f>;
@group(0) @binding(2) var<storage, read> stats    : array<Stats>;

struct VOut {
  @builtin(position) pos : vec4f,
  @location(0) color : vec4f,
};

fn yRange() -> vec2f {
  let s = stats[v.channel];
  if (s.n == 0u) { return vec2f(-1.0, 1.0); }
  let c = 0.5 * (s.mn + s.mx);
  let h = max(0.5 * (s.mx - s.mn), v.minHalfSpan) * 1.1;
  return vec2f(c - h, c + h);
}

fn toClipY(value : f32, r : vec2f) -> f32 {
  return clamp((value - r.x) / (r.y - r.x), -0.05, 1.05) * 2.0 - 1.0;
}

const CORNERS = array<vec2f, 6>(
  vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(0.0, 1.0),
  vec2f(0.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0),
);

@vertex
fn envelopeVS(@builtin(vertex_index) vi : u32, @builtin(instance_index) b : u32) -> VOut {
  var out : VOut;
  let e = envelope[v.channel * v.buckets + b];
  if (e.x > e.y) {                       // empty column: degenerate quad, nothing drawn
    out.pos = vec4f(0.0, 0.0, 0.0, 1.0);
    out.color = vec4f(0.0);
    return out;
  }
  var lo = e.x;
  var hi = e.y;
  if (b > 0u) {
    let prev = envelope[v.channel * v.buckets + b - 1u];
    if (prev.x <= prev.y) {
      let mid = 0.5 * (prev.x + prev.y);
      lo = min(lo, mid);
      hi = max(hi, mid);
    }
  }
  let r = yRange();
  var y0 = toClipY(lo, r);
  var y1 = toClipY(hi, r);
  let minClip = 2.0 * v.minPx / v.pxHeight;
  if (y1 - y0 < minClip) {
    let c = 0.5 * (y0 + y1);
    y0 = c - 0.5 * minClip;
    y1 = c + 0.5 * minClip;
  }
  let k = CORNERS[vi];
  let x = (f32(b) + k.x) / f32(v.buckets) * 2.0 - 1.0;
  out.pos = vec4f(x, mix(y0, y1, k.y), 0.0, 1.0);
  out.color = v.color;
  return out;
}

// Two thin horizontal lines at the redlines (instance 0 = lo, 1 = hi), drawn only if finite and in view.
@vertex
fn limitVS(@builtin(vertex_index) vi : u32, @builtin(instance_index) which : u32) -> VOut {
  var out : VOut;
  let value = select(v.limitLo, v.limitHi, which == 1u);
  let r = yRange();
  out.color = vec4f(0.863, 0.235, 0.239, 0.9);   // status "critical" #dc3c3d
  if (abs(value) > 1.0e37 || value < r.x || value > r.y) {
    out.pos = vec4f(0.0, 0.0, 0.0, 1.0);
    out.color = vec4f(0.0);
    return out;
  }
  let y = toClipY(value, r);
  let hpx = 1.0 / v.pxHeight;
  let k = CORNERS[vi];
  // dashed look comes from the fragment shader
  out.pos = vec4f(k.x * 2.0 - 1.0, y + (k.y * 2.0 - 1.0) * hpx, 0.0, 1.0);
  return out;
}

@fragment
fn solidFS(in : VOut) -> @location(0) vec4f {
  return vec4f(in.color.rgb * in.color.a, in.color.a);
}

@fragment
fn dashedFS(in : VOut) -> @location(0) vec4f {
  if (fract(in.pos.x / 12.0) > 0.6) { discard; }
  return vec4f(in.color.rgb * in.color.a, in.color.a);
}

// ── spectrum ────────────────────────────────────────────────────────────────
struct SpecView {
  bins   : u32,     // N/2 + 1
  dbLo   : f32,
  dbHi   : f32,
  _pad   : f32,
  color  : vec4f,
};

@group(0) @binding(0) var<uniform>       sv  : SpecView;
@group(0) @binding(1) var<storage, read> amp : array<f32>;

@vertex
fn spectrumVS(@builtin(vertex_index) vi : u32, @builtin(instance_index) k : u32) -> VOut {
  var out : VOut;
  let db = 20.0 * log2(max(amp[k], 1.0e-9)) / log2(10.0);
  let y1 = clamp((db - sv.dbLo) / (sv.dbHi - sv.dbLo), 0.0, 1.0) * 2.0 - 1.0;
  let c = CORNERS[vi];
  let x = (f32(k) + c.x) / f32(sv.bins) * 2.0 - 1.0;
  out.pos = vec4f(x, mix(-1.0, y1, c.y), 0.0, 1.0);
  out.color = sv.color;
  return out;
}
