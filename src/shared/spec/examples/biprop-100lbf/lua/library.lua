-- The 100 lbf MMH/MON-3 thruster's failure library: HotFire's original failure detector, ported from
-- TypeScript to Lua. First what a healthy stand reads (the operating point, and each channel's noise
-- measured on fault-free runs), then helpers the rules share.

NOMINAL = { pc = 125, ox = 94, fu = 57 } -- psia, g/s
NOMINAL.flow = NOMINAL.ox + NOMINAL.fu
NOMINAL.of = NOMINAL.ox / NOMINAL.fu
THRUST_PER_PSIA = 3.5521789574401534 -- vacuum Cf × throat area at the nominal point, N/psia

-- the two feed lines; tank pressures in psia, regulated with no flow (set) and while firing
SIDES = {
  { name = 'Ox', lname = 'ox', fm = 'FM_OX', pt = 'PT_OX', pinj = 'PINJ_OX', nominal = NOMINAL.ox, set = 250, firing = 243 },
  { name = 'Fuel', lname = 'fuel', fm = 'FM_FU', pt = 'PT_FU', pinj = 'PINJ_FU', nominal = NOMINAL.fu, set = 248, firing = 243 },
}
SIDES[1].other, SIDES[2].other = SIDES[2], SIDES[1]
SIDE = {} -- by flowmeter or tank-pressure channel
for _, s in ipairs(SIDES) do SIDE[s.fm] = s; SIDE[s.pt] = s end

-- typical σ over the 100 ms window, { engine off, firing steadily }; false: not judged in that state
TYPICAL = {
  PC = { 0, 1.2 },
  PINJ_OX = { 0.17, 1.2 },
  PINJ_FU = { 0.17, 1.2 },
  PT_OX = { 0.25, 0.25 },
  PT_FU = { 0.25, 0.25 },
  FM_OX = { 0.15, 0.58 },
  FM_FU = { 0.15, 0.37 },
  LC_F = { 0.6, 1.2 },
  TC_WALL = { 0.4, false },
  TC_THR = { 0.4, false },
  TC_OXF = { 0.03, 0.03 },
  TC_FUF = { 0.03, 0.03 },
  ACC_X = { 0.021, 1.7 },
  ACC_Y = { 0.021, 1.7 },
}
function typical(id)
  local q = TYPICAL[id]
  if not q then return nil end
  local v = nil
  if firing then v = q[2] elseif off then v = q[1] end
  if v == false then return nil end
  return v
end

-- bands and thresholds; pairs are { warning, error }, fractions are of the expected value
BANDS = {
  pcForFlow = { 0.05, 0.25 },
  noCombustion = 0.3,
  thrustForPc = { 0.08, 0.2 },
  flow = { 0.08, 0.2 },
  tankPsi = { 8, 25 },
  flowShutGps = { 3, 8 },
  pcShutPsia = 15,
  wallWarnC = 980,
  throatWarnC = 1180,
  litWallC = 150,
  cellWarnTorr = 10,
  cellRiseTorrPerS = 0.3,
  noiseK = { 4, 12 },
  toneG = 2,
  hardStartS = 0.3,
  pulsePeak = 0.85,
  pulseImpulse = 0.12,
  pulseOfSkew = { 0.05, 0.1 },
  fmSpike = 1.18,
  pcDip = 0.88,
}
MAINS = { 50, 60 } -- Hz
RESONANCES = { 2100, 3650 } -- the stand's own structural resonances on the accelerometers, Hz
-- channels that move together when something real happens (a sensor fault moves only its own)
COUPLED = {
  PC = { 'PINJ_OX', 'PINJ_FU', 'LC_F' },
  PINJ_OX = { 'PC', 'FM_OX' },
  PINJ_FU = { 'PC', 'FM_FU' },
  FM_OX = { 'PINJ_OX', 'PC' },
  FM_FU = { 'PINJ_FU', 'PC' },
  LC_F = { 'PC' },
  TC_WALL = { 'TC_THR' },
  TC_THR = { 'TC_WALL' },
  ACC_X = { 'ACC_Y', 'PC' },
  ACC_Y = { 'ACC_X', 'PC' },
}

function round(x) return math.floor(x + 0.5) end
function num(x) return string.format('%.14g', x) end
-- like JavaScript's toPrecision, for σ in the details
function prec(x, n)
  if x == 0 then return fmt(0, n - 1) end
  local e = math.floor(math.log(math.abs(x), 10))
  return string.format('%.' .. math.max(0, n - 1 - e) .. 'f', x)
end
local function tags(list)
  local out = {}
  for i, k in ipairs(list) do out[i] = tag(k) end
  return out
end

function isMains(hz)
  for _, f in ipairs(MAINS) do
    for _, k in ipairs({ 1, 2, 3, 5 }) do if math.abs(hz - f * k) < 4 then return true end end
  end
  return false
end
function isResonance(hz)
  for _, f in ipairs(RESONANCES) do if math.abs(hz - f) < 0.03 * f then return true end end
  return false
end
-- cavitation crackle: the vibration peak in the 5–6 kHz band with Pc steady (an acoustic mode shakes Pc too)
function crackle() return peak ~= nil and peak.hz >= 5000 and peak.hz <= 6000 and not noisy('PC', 3) end
-- valve shut and nothing burning (a valve that fails to close keeps the engine lit after cutoff)
function quiet() return off and m('PC') < 5 end
function engineOff(what, now)
  if now and quiet() then return ruled_out('seen with the engine off for ' .. f1(offFor) .. ' s: ' .. what .. ' needs combustion') end
  return nil
end

-- ── the physics of a healthy stand ──
function pcExpected() return NOMINAL.pc * (m('FM_OX') + m('FM_FU')) / NOMINAL.flow end
-- measured Pc ÷ what the metered flow should give (nil with too little flow to judge)
function pcRatio()
  local q = m('FM_OX') + m('FM_FU')
  if q > 0.2 * NOMINAL.flow then return m('PC') / (NOMINAL.pc * q / NOMINAL.flow) end
  return nil
end
-- measured thrust ÷ (thrust per psia × Pc), nil when Pc is too low to judge
function thrustRatio()
  if m('PC') > 20 then return m('LC_F') / (THRUST_PER_PSIA * m('PC')) end
  return nil
end
-- one side's flow with the valve fully open at its tank pressure, and the Pc both give
function flowFull(s) return s.nominal * math.sqrt(math.max(0, m(s.pt) - NOMINAL.pc) / (s.firing - NOMINAL.pc)) end
function pcFull() return (NOMINAL.pc * (flowFull(SIDES[1]) + flowFull(SIDES[2]))) / NOMINAL.flow end
-- the flow one side should have for its tank pressure and Pc now
function flowForTank(s) return s.nominal * math.sqrt(math.max(0, m(s.pt) - m('PC')) / (s.firing - NOMINAL.pc)) end
function frac(s) return m(s.fm) / s.nominal end
function tankNormal(s) return math.abs(m(s.pt) - s.firing) < 5 end
function cellHigh() return m('P_CELL') > 9 end
function pcNominal() return math.abs(m('PC') / NOMINAL.pc - 1) < 0.02 end
-- σ against a healthy firing's
function sig(ch) return sd(ch) / TYPICAL[ch][2] end
function feedSteady() return sig('PC') > 0.5 and sig('PC') < 1.12 and sig('FM_OX') < 1.12 and sig('FM_FU') < 1.2 end
function feedWanders() return sig('PC') > 1.2 or sig('FM_OX') > 1.3 or sig('FM_FU') > 1.35 end
-- did the flowmeter follow its tank pressure (√ΔP)? 'real', 'false', or nil when it cannot be told
function flowFollowsTank(s)
  if not firing then return nil end
  local fe, fm = flowForTank(s), m(s.fm)
  if math.abs(fm / fe - 1) < 0.03 and math.abs(fm / s.nominal - 1) > 0.03 then return 'real' end
  if math.abs(fm / s.nominal - 1) < 0.02 and math.abs(fm / fe - 1) > 0.03 then return 'false' end
  return nil
end

-- ── sensor faults ──
-- a reading is real if an independent channel moved with it: real() and suspect() return a reason or nil
function sensorVerdict(real, suspect)
  local r = real()
  if r then return ruled_out(r) end
  if suspect then
    local s = suspect()
    if s then return likely(s) end
  end
  return nil
end
function pcIsReal()
  local tr = thrustRatio()
  if tr ~= nil and math.abs(tr - 1) < 0.05 then return 'thrust agrees with Pc (' .. pct(tr) .. ' of ' .. fmt(THRUST_PER_PSIA, 2) .. ' N/psia × Pc): the Pc reading is real' end
  return nil
end
function pcAgreesWithFlow()
  local r = pcRatio()
  if r ~= nil and math.abs(r - 1) < 0.04 then return 'Pc agrees with the metered flow (' .. pct(r) .. ')' end
  return nil
end
function ofNormal()
  local of = m('OF')
  if math.abs(of / NOMINAL.of - 1) < 0.03 then return 'O/F is normal (' .. fmt(of, 3) .. '): both flowmeters would have to be off by the same factor' end
  return nil
end

-- the ends of a channel's range, and how close to one counts as at it
function rails(ch)
  local a, b = range(ch)
  return a, b, b - a, 0.001 * (b - a)
end
-- in the vacuum cell Pc and the injector pressures read 0 psia with the engine off, and the window
-- still holds some of those samples just after the valve opens
function lowRailNormal(ch)
  return (ch == 'PC' or ch == 'PINJ_OX' or ch == 'PINJ_FU') and not (command == 'on' and onFor >= 0.2)
end
function pinned(ch)
  local a, b, _, tol = rails(ch)
  if lo(ch) >= b - tol then return 'hi' end
  if hi(ch) <= a + tol and not lowRailNormal(ch) then return 'lo' end
  return nil
end
function railName(ch, w)
  local a, b = range(ch)
  if w == 'hi' then return 'full scale (' .. f1(b) .. ' ' .. unit(ch) .. ')' end
  return 'zero (' .. f1(a) .. ' ' .. unit(ch) .. ')'
end
function atRail(ch, v)
  local a, b, _, tol = rails(ch)
  return math.abs(v - (pinned(ch) == 'lo' and a or b)) <= tol
end
-- how long a channel has been pinned, and what it read just before (latched when the pinning started,
-- the first time a test asks)
PIN = {}
function on_reset() PIN = {} end
function pinState(ch)
  local p = PIN[ch]
  if not p then p = { since = math.huge }; PIN[ch] = p end
  local w = pinned(ch)
  if w then
    if p.since == math.huge then p.since, p.before, p.earlier = t, past(ch, 0.4), past(ch, 0.8) end
  else
    p.since, p.before, p.earlier = math.huge, nil, nil
  end
  -- a real reading creeping past the end of the range: near the rail and already heading for it
  local a, b, span = rails(ch)
  local r = (w == 'lo') and a or b
  local climbing = p.before ~= nil and p.earlier ~= nil and math.abs(p.before - r) < 0.15 * span and math.abs(p.before - r) < math.abs(p.earlier - r) - 0.005 * span
  return { dur = p.since < math.huge and t - p.since or 0, before = p.before, climbing = climbing }
end

-- ── noise ──
function noisyCheck(ch)
  local typ = typical(ch)
  if typ == nil or not (firing or off) or (off and m('PC') > BANDS.pcShutPsia) or isOpen('glitch:' .. ch) or isOpen('pinned:' .. ch) then return nil end
  local overRed = over(ch) > 0 and (ch == 'ACC_X' or ch == 'ACC_Y')
  local level = 0
  if noisy(ch, BANDS.noiseK[2]) or overRed then level = 2 elseif noisy(ch, BANDS.noiseK[1]) then level = 1 end
  if level == 0 then return 0 end
  return level, tag(ch) .. ' unusually noisy' .. (overRed and ', over its redline' or ''),
    'σ ' .. prec(sd(ch), 3) .. ' ' .. unit(ch) .. ' (typically ' .. num(typ) .. ' ' .. (firing and 'while firing' or 'with the engine off') .. ')'
end
function sensorNoiseTest(ch)
  local others = {}
  for _, k in ipairs(COUPLED[ch] or {}) do if noisy(k, 3) then others[#others + 1] = k end end
  if #others > 0 then
    return ruled_out(table.concat(tags(others), ' and ') .. ' ' .. (#others > 1 and 'are' or 'is') .. ' noisy too: a real oscillation, not pickup on one wire')
  end
  if (ch == 'ACC_X' or ch == 'ACC_Y') and peak and peak.amplitude > 0 then
    if isMains(peak.hz) then return likely('the spectrum peak is at ' .. round(peak.hz) .. ' Hz: mains hum') end
    return ruled_out('the spectrum peak is at ' .. round(peak.hz) .. ' Hz, not mains hum')
  end
  local c = COUPLED[ch]
  if c and #c > 0 then return likely('only ' .. tag(ch) .. ' is noisy; ' .. table.concat(tags(c), ', ') .. ' are quiet') end
  return nil
end
function chugTest(now)
  local e = engineOff('chugging (low-frequency instability)', now)
  if e then return e end
  if not firing then return nil end
  if not noisy('PC', 3) then return ruled_out('Pc is steady: chugging always shows on chamber pressure') end
  if peak and peak.hz > 1000 and not isResonance(peak.hz) then return ruled_out('the vibration peak is at ' .. round(peak.hz) .. ' Hz, far above a 100–300 Hz chug') end
  if peak and peak.hz < 500 then return likely('a ' .. round(peak.hz) .. ' Hz tone in the vibration spectrum') end
  return nil
end
function acousticTest(now)
  local e = engineOff('acoustic combustion instability', now)
  if e then return e end
  if not firing then return nil end
  if peak and peak.hz < 1000 then return ruled_out('the vibration peak is at ' .. round(peak.hz) .. ' Hz, too low for a chamber acoustic mode') end
  if peak and peak.hz > 2500 and not isResonance(peak.hz) and noisy('PC', 3) then return likely('a strong ' .. round(peak.hz) .. ' Hz peak with Pc rough') end
  return nil
end
function cavitationNoiseTest(now)
  local e = engineOff('cavitation', now)
  if e then return e end
  if not firing then return nil end
  if crackle() then return likely('crackle at ' .. round(peak.hz) .. ' Hz in the vibration spectrum with Pc steady') end
  if noisy('PC', 3) then return ruled_out('Pc is rough: cavitation upstream of the injector leaves Pc steady') end
  return nil
end
function gasNoiseTest(now)
  local e = engineOff('helium ingestion', now)
  if e then return e end
  if not firing then return nil end
  local r = pcRatio()
  if r ~= nil and r > 0.97 then return ruled_out('Pc is ' .. pct(r) .. ' of what the metered flow should give: no propellant is missing') end
  if r ~= nil and r < 0.92 then return likely('Pc is low (' .. pct(r) .. ') and rough for the metered flow') end
  return nil
end

-- ── valve timing and pulse trains ──
-- a Pc channel that cannot be trusted to follow the chamber
function pcSuspect() return isOpen('pinned:PC') or isOpen('frozen:PC') or isOpen('glitch:PC') end
-- highest Pc a healthy cutoff leaves a seconds after the command: Pc holds about 6 ms (valve stroke, then the
-- chamber empties), then falls with a ~6 ms time constant. Bound: 8 ms, then 8 ms.
function healthyTail(pcBefore, a) return pcBefore * math.exp(-math.max(0, a - 0.008) / 0.008) + 3 end
-- how long after the command the current window starts
function tailStart() return cutoff and cutoff.ago - 0.1 or -1 end
-- Pc per unit of valve duty ÷ full Pc: 1 when every pulse delivers its full impulse, however it is shaped
function impulse()
  local q = pulsing and pulsing.perDuty('PC')
  if q == nil then return nil end
  return q / pcFull()
end
-- metered flow per unit of duty ÷ full flow for the tank pressures
function flowShare()
  local qo = pulsing and pulsing.perDuty('FM_OX')
  local qf = pulsing and pulsing.perDuty('FM_FU')
  if qo == nil or qf == nil then return nil end
  return (qo + qf) / (flowFull(SIDES[1]) + flowFull(SIDES[2]))
end
function flowsShort() return (flowShare() or 1) < 1 - BANDS.pulseImpulse end
-- the pulse train's O/F (each side's metered flow summed over the same windows), and how far it is from nominal
function pulseOF()
  local qo = pulsing and pulsing.perDuty('FM_OX')
  local qf = pulsing and pulsing.perDuty('FM_FU')
  if qo == nil or qf == nil or qf < 0.05 * NOMINAL.fu then return nil end
  local of = qo / qf
  return { of = of, skew = of / NOMINAL.of - 1 }
end

-- ── gas slugs ──
-- flowmeters running well above their own window mean: a turbine over-speeding in a pocket of gas
function fmSpikes()
  local out = {}
  for _, s in ipairs(SIDES) do
    if m(s.fm) > 0.3 * s.nominal and hi(s.fm) > BANDS.fmSpike * m(s.fm) then out[#out + 1] = s end
  end
  return out
end
function pcDips() return lo('PC') < BANDS.pcDip * m('PC') end
-- Pc rougher than a healthy firing, judged against the firing σ even in the first half-second
function pcRough() return sd('PC') > 2 * TYPICAL.PC[2] and m('PC') > BANDS.pcShutPsia end
-- did both injector manifolds spike with Pc? A real pressure spike reaches them; a Pc connector glitch does not.
function manifoldsSpiked()
  local exc = hi('PC') - m('PC')
  return exc > 0 and hi('PINJ_OX') - m('PINJ_OX') > 0.5 * exc and hi('PINJ_FU') - m('PINJ_FU') > 0.5 * exc
end
