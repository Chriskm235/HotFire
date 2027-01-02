-- vapour chokes the flow a little and makes it ragged; the model adds the crackle
local k = p.intensity / 100 * level
local c, f = perSide('cav', 0), perSide('flowMul', 1)
for _, i in ipairs(sidesOf(p.side)) do
  c[i] = math.max(c[i], k)
  f[i] = f[i] * (1 - 0.15 * k)
end

