if not (firing or off) then return nil end
local s = SIDE[ch]
local expect = firing and s.firing or s.set
local dev = 1 * (m(ch) - expect)
local _, rhi = redline(ch)
local overR = rhi ~= nil and m(ch) > rhi
local detail = f1(m(ch)) .. ' psia vs ' .. num(expect) .. ' psia ' .. (firing and 'while firing' or 'regulated')
if overR or dev > BANDS.tankPsi[2] then return 2, nil, detail end
if dev > BANDS.tankPsi[1] then return 1, nil, detail end
return 0
