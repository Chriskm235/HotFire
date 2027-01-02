local r = impulse()
if r == nil then return nil end
if math.abs(r - 1) < BANDS.pulseImpulse then return ruled_out('Pc averages ' .. pct(r) .. ' of valve duty × full Pc: the pulses get their full propellant, only later') end
local p = pulseOF()
if p == nil then return nil end
if math.abs(p.skew) > BANDS.pulseOfSkew[2] then return likely("the pulses' O/F is " .. fmt(p.of, 2) .. ' (normally ' .. fmt(NOMINAL.of, 2) .. '): the ' .. (p.skew > 0 and 'fuel' or 'ox') .. ' side delivers less than its share') end
if math.abs(p.skew) < BANDS.pulseOfSkew[1] and flowsShort() then return ruled_out('both propellants fell together (O/F ' .. fmt(p.of, 2) .. ' as normal): a clog restricts one side') end
