local r = impulse()
if r == nil then return nil end
if math.abs(r - 1) < BANDS.pulseImpulse then return likely('Pc averages ' .. pct(r) .. ' of valve duty × full Pc: each pulse still delivers its full impulse, spread out in time, as a slow valve does') end
local p = pulseOF()
if p == nil then return nil end
if math.abs(p.skew) > BANDS.pulseOfSkew[2] then return ruled_out("the pulses' O/F is " .. fmt(p.of, 2) .. ' (normally ' .. fmt(NOMINAL.of, 2) .. '): one propellant is short, but the main valve feeds both') end
if math.abs(p.skew) < BANDS.pulseOfSkew[1] and flowsShort() then
  return likely('both propellants fell together (' .. pct(flowShare()) .. ' of full flow per unit of duty, O/F ' .. fmt(p.of, 2) .. ' as normal): something common to both lines throttles every pulse, a main valve that does not open fully')
end
