if pinned(ch) then return nil end
local a, b, span, tol = rails(ch)
-- a reading that lives near the rail can touch it for real
local toHi = hi(ch) >= b - tol and math.abs(m(ch) - b) > 0.1 * span
local toLo = lo(ch) <= a + tol and not lowRailNormal(ch) and math.abs(m(ch) - a) > 0.1 * span
if toHi or toLo then
  return 1, tag(ch) .. ' spikes to ' .. (toHi and 'full scale' or 'zero') .. ' and back', 'min ' .. f1(lo(ch)) .. ', max ' .. f1(hi(ch)) .. ', mean ' .. f1(m(ch)) .. ' ' .. unit(ch)
end
return 0
