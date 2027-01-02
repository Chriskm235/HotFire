if not firing then return nil end
local s = SIDE[ch]
local o = s.other
if math.abs(frac(o) - frac(s)) < 0.05 then return ruled_out(o.lname .. ' flow dropped by the same fraction: a one-sided clog would not do that') end
if crackle() then return nil end -- a cavitating line also loses flow on one side
if tankNormal(s) and math.abs(frac(o) - 1) < 0.05 then return likely('only this side dropped, with its tank pressure normal') end
