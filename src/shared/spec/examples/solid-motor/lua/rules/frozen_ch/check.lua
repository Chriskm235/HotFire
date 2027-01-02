-- only judged while burning: at rest a quiet channel can be steady to the last count
if not burning() then return nil end
-- a reading at either end of the range is the rail rule's
local a, b = range(ch)
if m(ch) <= a + 0.002 * (b - a) or m(ch) >= b - 0.002 * (b - a) then return 0 end
if count(ch) > 10 and sd(ch) == 0 then return 1, nil, tag(ch) .. ' has read exactly ' .. f1(m(ch)) .. ' ' .. unit(ch) .. ' for the whole window' end
return 0
