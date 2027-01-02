local p = pulsing
if not p or p.seconds < 1 or pcSuspect() then return nil end
local full = pcFull()
local pk = recentMax('PC', 0.6)
if full < 30 then return nil end
local r = pk / full
if r < BANDS.pulsePeak then return 1, nil, 'pulses peak at ' .. f1(pk) .. ' psia; the tank pressures give ' .. f1(full) .. ' psia fully open (' .. pct(r) .. ')' end
return 0
