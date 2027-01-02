local f = perSide('flowMul', 1)
for _, i in ipairs(sidesOf(p.side)) do
  f[i] = f[i] * (1 - p.severity / 100 * level)
  if p.location == 'injector' then perSide('injClog', false)[i] = true end
end

