// ─────────────────────────────────────────────────────────────────────────────
// derived.wgsl — per-sample engine performance from calibrated channels
//
// One thread per new sample. Reads chamber pressure, thrust and both propellant
// mass flows, and writes three derived channels into the same ring buffer:
//
//   O/F  = ṁ_ox / ṁ_fuel                                  (mixture ratio, –)
//   Isp  = F / (ṁ_total · g0)                             (specific impulse, s)
//   c*   = Pc · At / ṁ_total                              (characteristic velocity, m/s)
//
// Units: Pc in psia (×psiToPa → Pa), F in N, ṁ in g/s (×0.001 → kg/s), At in m².
//
// Engine-off guard: if either propellant flow is below minFlow (g/s), all three
// are written as 0 rather than dividing by (almost) zero.
//
// Dispatch: (ceil(count / 256), 1, 1)
// ─────────────────────────────────────────────────────────────────────────────

override CH_PC      : u32;
override CH_THRUST  : u32;
override CH_MDOT_OX : u32;
override CH_MDOT_FU : u32;
override CH_OF      : u32;
override CH_ISP     : u32;
override CH_CSTAR   : u32;

struct Params {
  head          : u32,
  count         : u32,
  capMask       : u32,
  _pad          : u32,
  throatArea_m2 : f32,
  minFlow_gps   : f32,
  g0            : f32,
  psiToPa       : f32,
};

@group(0) @binding(0) var<uniform>             p    : Params;
@group(0) @binding(1) var<storage, read_write> ring : array<f32>;

fn at(ch : u32, i : u32) -> u32 {
  return ch * (p.capMask + 1u) + ((p.head + i) & p.capMask);
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= p.count) { return; }

  let pc_psia  = ring[at(CH_PC, i)];
  let thrust_N = ring[at(CH_THRUST, i)];
  let ox_gps   = ring[at(CH_MDOT_OX, i)];
  let fu_gps   = ring[at(CH_MDOT_FU, i)];

  var mixtureRatio = 0.0;
  var isp_s        = 0.0;
  var cstar_mps    = 0.0;

  if (ox_gps >= p.minFlow_gps && fu_gps >= p.minFlow_gps) {
    let mdot_kgps = (ox_gps + fu_gps) * 0.001;
    mixtureRatio  = ox_gps / fu_gps;
    isp_s         = thrust_N / (mdot_kgps * p.g0);
    cstar_mps     = (pc_psia * p.psiToPa) * p.throatArea_m2 / mdot_kgps;
  }

  ring[at(CH_OF, i)]    = mixtureRatio;
  ring[at(CH_ISP, i)]   = isp_s;
  ring[at(CH_CSTAR, i)] = cstar_mps;
}
