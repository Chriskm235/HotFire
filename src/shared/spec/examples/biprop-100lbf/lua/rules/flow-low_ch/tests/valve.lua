local s = SIDE[ch]
local o = s.other
if math.abs(frac(o) - frac(s)) < 0.05 then return likely('both sides dropped to ' .. pct(frac(s)) .. ' of nominal') end
if math.abs(frac(o) - 1) < 0.05 then return ruled_out(o.lname .. ' flow is normal: the valve feeds both sides') end
