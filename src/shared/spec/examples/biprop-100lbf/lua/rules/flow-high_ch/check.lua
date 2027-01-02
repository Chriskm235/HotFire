if not firing then return nil end
local s = SIDE[ch]
local dev = -1 * (1 - frac(s))
local detail = f1(m(ch)) .. ' g/s vs ' .. num(s.nominal) .. ' g/s nominal (' .. pct(frac(s)) .. '); O/F ' .. fmt(m('OF'), 3)
if dev > BANDS.flow[2] then return 2, nil, detail end
if dev > BANDS.flow[1] then return 1, nil, detail end
return 0
