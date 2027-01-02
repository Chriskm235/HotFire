-- The ~100 lbf (445 N) MMH / MON-3 thruster on its vacuum test stand, stepped at 4 kHz. Pressures in psia,
-- flows in g/s, thrust in N, temperatures in °C, acceleration in g, cell pressure in torr. Shaped like real
-- hot-fire data: valve lag, chamber-pressure rise, combustion roughness, load-cell ringing at the stand's
-- natural frequency, water hammer on valve close, slow thermocouples, structural resonances on the
-- accelerometers, and the vacuum cell's back-pressure.
--
-- A failure's physics script changes the engine through fx (each defaults to "healthy"). Per-side
-- effects are {oxidiser, fuel} tables made with perSide(name, default):
--   fx.flowMul       flow multiplier                fx.injClog      injector orifices clogged (true)
--   fx.leakFeed      feed-line leak, g/s            fx.leakManifold injector-manifold leak, g/s
--   fx.cav           cavitation intensity 0–1       fx.gas          gas volume fraction in the line 0–0.9
--   fx.regOffset     regulator setpoint shift, psi
--   fx.valveMax / fx.valveMin / fx.valveTau   main valve: travel limit, leak-through, time constant (s)
--   fx.pcOsc / fx.injOsc   oscillation on Pc and the injector pressures, × nominal Pc
--   fx.accX / fx.accY      extra acceleration, g      fx.noLight     0–1: the propellants do not burn
--   fx.throatMul     throat area ÷ design area      fx.coolingExtra extra wall heating at full flow, °C
--   fx.mountHz / fx.mountZeta   thrust-stand natural frequency and damping
--   fx.vacTrip       the cell's vacuum pumps have stopped
--   fx.hardStart     {time, psi}: a pressure spike starting at that time
-- The model sets the global chamberFrac (chamber flow ÷ nominal) for them to read: last step's value.
--
-- Under the operator console the global stand holds the stand's valves (1 open) and setpoints:
-- HV-101 helium isolation, PV-201 / PV-301 tank pressurisation, VV-202 / VV-302 tank vents,
-- PG-401 the injector purge (the controller's own purge included), VP-501 the vacuum pumps, setOx, setFu.

local PC0, CF = pcNominal, 1.84
local NOM = { oxNominal, fuNominal }
local NOM_TOTAL = oxNominal + fuNominal
local TANK_SET = { 250, 248 }     -- regulated tank pressure with no flow, psia
local DROOP = { 7, 5 }            -- regulator droop at full flow, psi
local TANK_FIRING = { TANK_SET[1] - DROOP[1], TANK_SET[2] - DROOP[2] }
local INJ_DROP = { 38, 31 }       -- across the injector orifices at nominal flow, psi
local FEED_DROP = { TANK_FIRING[1] - PC0 - INJ_DROP[1], TANK_FIRING[2] - PC0 - INJ_DROP[2] }
local LEAK_SAG = 0.8              -- tank pressure lost per g/s of a feed-line leak, psi
local EXIT_AREA = 40 * throatArea -- nozzle exit, m² (area ratio 40)
local TORR_TO_PA = 133.322
local ATM = 14.7                  -- a vented tank ends up here, psia
local REG_FILL, REG_RELIEF = 60, 100 -- regulator fill and self-relief rates, psi/s
local BLOWDOWN = 0.04             -- locked-up tank: fraction lost per s at nominal flow
local PURGE_PSIA, PURGE_GAS = 35, 0.03
local PINJ, PTANK, FM = { 'PINJ_OX', 'PINJ_FU' }, { 'PT_OX', 'PT_FU' }, { 'FM_OX', 'FM_FU' }
local PRESS, VENT, SETP = { 'PV-201', 'PV-301' }, { 'VV-202', 'VV-302' }, { 'setOx', 'setFu' }
local TWO_PI = 2 * math.pi
-- Pc's roughness is white at the sample rate; driving the load cell at the model rate, this σ has the same density
local ROUGH = math.sqrt(1 / (dt * sampleRate))
-- the accelerometers' structural resonances: hz, q, and the σ white noise of unit gain gives through each
local MODES = { { 2100, 12, 1.0 }, { 3650, 18, 0.6 }, { 420, 6, 0.5 } }
for _, m in ipairs(MODES) do m[3] = m[3] * math.sqrt(math.pi * m[1] / (m[2] * sampleRate)) end

local ONE, ZERO, NO = { 1, 1 }, { 0, 0 }, { false, false }
local OX, FU, BOTH = { 1 }, { 2 }, { 1, 2 }

-- For the symptom scripts: the sides a "side" knob picks (1 oxidiser, 2 fuel).
function sidesOf(s)
  if s == 'both' then return BOTH elseif s == 'fu' then return FU end
  return OX
end
-- For the symptom scripts: this step's per-side effect fx[name], made {init, init} on first use.
function perSide(name, init)
  local e = fx[name]
  if e == nil then e = { init, init }; fx[name] = e end
  return e
end

chamberFrac = 0
local valvePos, lastCmd = 0, 0
local pTank = { TANK_SET[1], TANK_SET[2] }
local flow, gasMeter = { 0, 0 }, { 0, 0 }
local meterFrac, pcState = 0, 0
local lcPos, lcVel = 0, 0
local tWall, tThroat, tOxFeed, tFuFeed = 20, 20, 21, 22
local pCell = 0.3
local hammerAmp, hammerT0 = 0, 0
local cavLf = { bandnoise(40, 1.5), bandnoise(40, 1.5) }
local gasLf = { bandnoise(25, 0.7), bandnoise(25, 0.7) }
local cavBurst = bandnoise(25, 0.7)

-- One run tank under the operator console. A vent wins: the tank blows down to atmosphere. With helium
-- reaching it the regulator drives it to the setpoint (at its fill and relief rates). With no helium the
-- tank is locked up and loses pressure as propellant leaves it.
local function operatedTank(s, set, leak)
  local p = pTank[s]
  if stand[VENT[s]] == 1 then return lag(p, ATM, 1.5) end
  if stand['HV-101'] == 1 and stand[PRESS[s]] == 1 then
    return math.min(p + REG_FILL * dt, math.max(p - REG_RELIEF * dt, lag(p, set, 0.08)))
  end
  return math.max(ATM, p - (BLOWDOWN * p * (flow[s] / NOM[s]) + LEAK_SAG * leak) * dt)
end

function step()
  local op = stand
  local cmd = command
  if cmd < 0.5 and lastCmd > 0.5 then hammerAmp, hammerT0 = 18, t end -- valve close: water hammer
  lastCmd = cmd
  local flowMul, leakFeed, leakMan = fx.flowMul or ONE, fx.leakFeed or ZERO, fx.leakManifold or ZERO
  local cav, gas, regOff, injClog = fx.cav or ZERO, fx.gas or ZERO, fx.regOffset or ZERO, fx.injClog or NO
  local noLight, throatMul, coolingExtra = fx.noLight or 0, fx.throatMul or 1, fx.coolingExtra or 0

  -- main valve: first order, 2.5 ms (a failure can cap it, hold it open or slow it)
  valvePos = lag(valvePos, cmd > 0.5 and (fx.valveMax or 1) or (fx.valveMin or 0), fx.valveTau or 0.0025)
  local v = valvePos

  -- run tanks and flows. The regulator holds the tank, which sags with flow and with a feed-line leak;
  -- flow follows √ΔP between tank and chamber. The meters lag 4 ms.
  for s = 1, 2 do
    local set = (op and op[SETP[s]] or TANK_SET[s]) - DROOP[s] * meterFrac + regOff[s] - LEAK_SAG * leakFeed[s]
    if op then pTank[s] = operatedTank(s, set, leakFeed[s]) else pTank[s] = lag(pTank[s], set, 0.08) end
    local drive = math.sqrt(math.max(0, pTank[s] - PC0) / (TANK_FIRING[s] - PC0))
    local flicker = 1
    if cav[s] > 0 then flicker = 1 + 0.08 * cav[s] * cavLf[s]() end
    -- helium takes up volume the orifices would pass as liquid; bubbly gas wanders ±30 % slowly, slugs arrive whole
    local g = gas[s]
    if g > 0 and g < 0.85 then g = clamp(g * (1 + 0.3 * gasLf[s]()), 0, 0.9) end
    gasMeter[s] = lag(gasMeter[s], g, 0.004)
    flow[s] = lag(flow[s], NOM[s] * v * flowMul[s] * drive * flicker * (1 - g), 0.004)
  end
  -- a turbine meter measures volume as if it were all liquid, and over-speeds in gas by (1 + 0.6·gas²)
  local m1 = flow[1] / (1 - gasMeter[1]) * (1 + 0.6 * gasMeter[1] ^ 2)
  local m2 = flow[2] / (1 - gasMeter[2]) * (1 + 0.6 * gasMeter[2] ^ 2)
  local c1 = math.max(0, flow[1] - leakMan[1] * v)
  local c2 = math.max(0, flow[2] - leakMan[2] * v)
  meterFrac = (flow[1] + flow[2]) / NOM_TOTAL
  local flowFrac = (c1 + c2) / NOM_TOTAL
  chamberFrac = flowFrac

  -- chamber pressure follows chamber flow (6 ms) and falls if the throat has grown; plus any instability
  pcState = lag(pcState, PC0 * flowFrac * (1 - 0.93 * noLight) / throatMul, 0.006)
  local pc = pcState + (fx.pcOsc or 0) * PC0 * flowFrac
  local kick = 0
  local hs = fx.hardStart
  if hs and t >= hs[1] then
    local age = t - hs[1]
    pc = pc + hs[2] * math.exp(-age / 0.0035) * (1 + 0.3 * math.sin(TWO_PI * 900 * age))
    kick = math.exp(-age / 0.004)
  end

  -- vacuum cell: exhaust, leaks and purge gas fill it; the pumps hold it near 0.3 torr unless they stop
  local purging = op ~= nil and op['PG-401'] == 1
  local load = flowFrac + (leakFeed[1] + leakFeed[2] + (leakMan[1] + leakMan[2]) * v) / NOM_TOTAL + (purging and PURGE_GAS or 0)
  local normal = 0.3 + 7 * load
  if fx.vacTrip or (op ~= nil and op['VP-501'] ~= 1) then pCell = math.min(49, pCell + (15.6 * load + 0.05) * dt)
  else pCell = lag(pCell, normal, load > 0.05 and 0.45 or 3) end

  -- thrust F = Cf·Pc·At, less cell back-pressure above normal on the nozzle exit, through a load cell
  -- that rings at the stand's natural frequency (110 Hz, ζ 0.12)
  local back = math.max(0, pCell - normal) * TORR_TO_PA * EXIT_AREA * math.min(1, flowFrac * 4)
  local thrust = CF * math.max(0, pc + 0.008 * pcState * ROUGH * gauss()) * psiToPa * throatArea * throatMul - back
  local wn = TWO_PI * (fx.mountHz or 110)
  lcVel = lcVel + (wn * wn * (thrust - lcPos) - 2 * (fx.mountZeta or 0.12) * wn * lcVel) * dt
  lcPos = lcPos + lcVel * dt

  -- feed pressures. The manifold is chamber + injector drop, or, with clogged orifices, tank − feed-line
  -- drop (it rises toward tank pressure). The purge holds it at 35 psia with the valve shut.
  local hammer = hammerAmp * math.exp(-(t - hammerT0) / 0.08) * math.sin(TWO_PI * 35 * (t - hammerT0))
  if t - hammerT0 > 0.6 then hammerAmp = 0 end
  local open4 = math.min(1, v * 4)
  local cflow = { c1, c2 }
  for s = 1, 2 do
    local manifold
    if injClog[s] then manifold = pTank[s] - FEED_DROP[s] * (flow[s] / NOM[s]) ^ 2
    else manifold = pc + INJ_DROP[s] * (cflow[s] / NOM[s]) ^ 2 end
    local p = manifold * open4 + (fx.injOsc or 0) * PC0 * flowFrac + (purging and PURGE_PSIA * (1 - open4) or 0)
    out(PINJ[s], p, math.sqrt((0.008 * pcState * open4) ^ 2 + 0.09))
    tone(PINJ[s], 420, 0.9 * flowFrac * open4)
  end
  out(PTANK[1], pTank[1] + hammer, 0.25)
  out(PTANK[2], pTank[2] - 0.8 * hammer, 0.25)
  out(FM[1], m1 + leakFeed[1], math.sqrt((0.006 * (m1 + leakFeed[1])) ^ 2 + 0.0225))
  out(FM[2], m2 + leakFeed[2], math.sqrt((0.006 * (m2 + leakFeed[2])) ^ 2 + 0.0225))

  -- Pc: roughness (0.8 %) and the 420 Hz feed-system tone ride on it
  out('PC', pc, 0.008 * pcState)
  tone('PC', 420, 0.9 * flowFrac)
  out('LC_F', lcPos, 0.6)

  -- thermal: no heat if it did not light; lost film cooling or an instability adds heat
  local lit = flowFrac * (1 - noLight)
  local hot = flowFrac > 0.05
  tWall = lag(tWall, hot and (20 + 940 * lit + coolingExtra * flowFrac) or 20, hot and 1.3 or 5)
  tThroat = lag(tThroat, hot and (20 + 1130 * lit + 1.2 * coolingExtra * flowFrac) or 20, hot and 1.1 or 5)
  tOxFeed = lag(tOxFeed, 21 - 1.6 * meterFrac, 1.0)
  tFuFeed = lag(tFuFeed, 22 - 1.1 * meterFrac, 1.2)
  out('TC_WALL', tWall, 0.4)
  out('TC_THR', tThroat, 0.4)
  out('TC_OXF', tOxFeed, 0.03)
  out('TC_FUF', tFuFeed, 0.03)

  -- vibration: noise coloured by the structural resonances, scaled by combustion intensity, plus
  -- cavitation crackle around 5.5 kHz in bursts
  local gain = 0.04 + 9 * flowFrac * (1 - 0.8 * noLight) + 30 * kick
  local cavK = math.max(cav[1], cav[2]) * v
  local burst = cavK > 0 and (0.5 + math.abs(cavBurst())) or 0
  for a, id in ipairs({ 'ACC_X', 'ACC_Y' }) do
    out(id, a == 1 and (fx.accX or 0) or (fx.accY or 0), 0.02)
    for _, m in ipairs(MODES) do band(id, m[1], m[2], gain * m[3]) end
    if cavK > 0 then band(id, 5500, 2.5, 6 * cavK * burst) end
  end
  out('P_CELL', pCell, 0.01)
end

