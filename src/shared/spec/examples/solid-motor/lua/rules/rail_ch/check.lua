local a, b = range(ch)
local e = 0.002 * (b - a)
local now = tag(ch) .. ' ' .. f1(m(ch)) .. ' ' .. unit(ch)
if lo(ch) >= b - e then return 2, tag(ch) .. ' pinned at the top of its range', now .. ', full scale ' .. f1(b) end
if hi(ch) <= a + e then return 2, tag(ch) .. ' pinned at the bottom of its range', now .. ', range starts at ' .. f1(a) end
return 0
