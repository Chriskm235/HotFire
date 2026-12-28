// ─────────────────────────────────────────────────────────────────────────────
// calibrate.wgsl — raw values → engineering units, written into the ring
//
// One thread per (sample, channel).
//
//   EU = c0 + c1·x + c2·x² + c3·x³          x = raw value
//
// For a source that sends ADC counts, (c0..c3) are the stand's calibrations. For a
// source that already sends engineering units, they are (0, 1, 0, 0), so EU = x.
// Counts are integers ≤ 65535, so they are exact in float32.
//
// The polynomial is evaluated with Horner's rule: c0 + x·(c1 + x·(c2 + x·c3)).
// The result goes into the channel's ring buffer at slot (head + i) mod capacity.
//
// Dispatch: (ceil(count / 256), channels, 1)
// ─────────────────────────────────────────────────────────────────────────────

struct Params {
  head      : u32,  // ring slot that receives sample 0 of this chunk
  count     : u32,  // samples per channel in this chunk
  capMask   : u32,  // ring capacity − 1 (capacity is a power of two)
  rawStride : u32,  // distance between channels in `raw`
};

@group(0) @binding(0) var<uniform>             p      : Params;
@group(0) @binding(1) var<storage, read>       raw    : array<f32>;
@group(0) @binding(2) var<storage, read>       coeffs : array<vec4f>;   // (c0, c1, c2, c3) per channel
@group(0) @binding(3) var<storage, read_write> ring   : array<f32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid : vec3u) {
  let i  = gid.x;
  let ch = gid.y;
  if (i >= p.count) { return; }

  let x  = raw[ch * p.rawStride + i];
  let c  = coeffs[ch];
  let eu = c.x + x * (c.y + x * (c.z + x * c.w));

  let capacity = p.capMask + 1u;
  ring[ch * capacity + ((p.head + i) & p.capMask)] = eu;
}
