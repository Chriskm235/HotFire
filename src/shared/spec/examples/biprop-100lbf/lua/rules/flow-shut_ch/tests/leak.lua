local s = SIDE[ch]
local rise = slope('P_CELL', 1)
if rise ~= nil and rise > 0.1 then return likely('P-CELL rising ' .. fmt(rise, 2) .. ' torr/s with the valve shut') end
if m(s.pt) < s.set - 4 then return likely(tag(s.pt) .. ' sagging (' .. f1(m(s.pt)) .. ' psia)') end
