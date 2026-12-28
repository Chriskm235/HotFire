// ─────────────────────────────────────────────────────────────────────────────
// render.wgsl — draws strip charts and the spectrum straight from GPU buffers.
// No sample data goes back through the CPU to be plotted.
//
// Envelope: one instanced quad per screen column, spanning that column's (min, max)
// from decimate.wgsl. It is joined to the previous column's midpoint so a smooth
// signal reads as a continuous trace, and it is at least MIN_TRACE_CSS_PX tall.
//
// Axis range and redline positions come from finalize.wgsl (axisLo, axisHi,
// limitLoFrac, limitHiFrac). The HTML axis labels show those same numbers, so the
// chart and its labels cannot disagree.
// ─────────────────────────────────────────────────────────────────────────────

// Mirrors `Final` in finalize.wgsl (64 bytes).
struct Final {
  n : u32, exceedances : u32, firstExceedance : u32, _pad0 : u32,
  mean : f32, variance : f32, stdDev : f32, min : f32, max : f32,
  axisLo : f32, axisHi : f32, limitLoFrac : f32, limitHiFrac : f32,
  windowSeconds : f32, firstExceedanceAgo_s : f32, _pad1 : f32,
};

struct View {
  channel   : u32,
  buckets   : u32,
  pxHeight  : f32,   // canvas height, device pixels
  pxRatio   : f32,   // devicePixelRatio
  color     : vec4f,
};

const MIN_TRACE_CSS_PX : f32 = 1.5;   // thinnest trace, in CSS pixels

@group(0) @binding(0) var<uniform>       v        : View;
@group(0) @binding(1) var<storage, read> envelope : array<vec2f>;
@group(0) @binding(2) var<storage, read> results  : array<Final>;

struct VOut {
  @builtin(position) pos : vec4f,
  @location(0) color : vec4f,
};

fn yRange() -> vec2f {
  let r = results[v.channel];
  return vec2f(r.axisLo, r.axisHi);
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
  let minClip = 2.0 * MIN_TRACE_CSS_PX * v.pxRatio / v.pxHeight;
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

// Two thin horizontal lines at the redlines (instance 0 = lo, 1 = hi). finalize.wgsl
// gives their height as a fraction of the chart, or −1 when off-scale or unset.
@vertex
fn limitVS(@builtin(vertex_index) vi : u32, @builtin(instance_index) which : u32) -> VOut {
  var out : VOut;
  let r = results[v.channel];
  let frac = select(r.limitLoFrac, r.limitHiFrac, which == 1u);
  out.color = vec4f(0.863, 0.235, 0.239, 0.9);   // status "critical" #dc3c3d
  if (frac < 0.0) {
    out.pos = vec4f(0.0, 0.0, 0.0, 1.0);
    out.color = vec4f(0.0);
    return out;
  }
  let y = frac * 2.0 - 1.0;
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

// ── timeline marks ──────────────────────────────────────────────────────────
// One instanced quad per overview column, drawn only where the column qualifies:
//   mode 0 (alarm):  any channel in `mask` has a redline exceedance in the column
//   mode 1 (firing): the channel's column maximum is above `threshold` (valve open)
// The band spans [y0, y1] of the chart height (0 = bottom, 1 = top), and is at least
// minWidth wide (clip-space units), so a 10 ms event in an hour-long run is still visible.
struct MarkView {
  columns   : u32,
  mode      : u32,
  channel   : u32,
  mask      : u32,
  threshold : f32,
  y0        : f32,
  y1        : f32,
  channels  : u32,
  color     : vec4f,
  minWidth  : f32,
  _p0 : f32, _p1 : f32, _p2 : f32,
};

@group(0) @binding(0) var<uniform>       mv      : MarkView;
@group(0) @binding(1) var<storage, read> markEnv : array<vec2f>;
@group(0) @binding(3) var<storage, read> markEx  : array<u32>;

@vertex
fn markVS(@builtin(vertex_index) vi : u32, @builtin(instance_index) b : u32) -> VOut {
  var out : VOut;
  var on = false;
  if (mv.mode == 0u) {
    for (var ch = 0u; ch < mv.channels; ch = ch + 1u) {
      if ((mv.mask & (1u << ch)) != 0u && markEx[ch * mv.columns + b] > 0u) { on = true; }
    }
  } else {
    let e = markEnv[mv.channel * mv.columns + b];
    on = e.x <= e.y && e.y > mv.threshold;
  }
  if (!on) {
    out.pos = vec4f(0.0, 0.0, 0.0, 1.0);
    out.color = vec4f(0.0);
    return out;
  }
  let k = CORNERS[vi];
  let c = (f32(b) + 0.5) / f32(mv.columns) * 2.0 - 1.0;
  let half = max(1.0 / f32(mv.columns), 0.5 * mv.minWidth);
  out.pos = vec4f(c + (k.x * 2.0 - 1.0) * half, mix(mv.y0, mv.y1, k.y) * 2.0 - 1.0, 0.0, 1.0);
  out.color = mv.color;
  return out;
}
