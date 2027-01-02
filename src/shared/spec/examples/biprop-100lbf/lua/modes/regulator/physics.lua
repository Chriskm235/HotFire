local r = perSide('regOffset', 0)
local sign = p.mode == 'droop' and -1 or 1
for _, i in ipairs(sidesOf(p.side)) do r[i] = r[i] + sign * p.magnitude * level end

