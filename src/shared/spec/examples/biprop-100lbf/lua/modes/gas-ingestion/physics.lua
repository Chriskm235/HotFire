local g = perSide('gas', 0)
for _, i in ipairs(sidesOf(p.side)) do
  if p.mode == 'slug' then
    -- a slug of ullage gas, 20-60 ms long and 85 % gas, arriving at random
    if t >= (mem.till or -1) and rand() < p.rate * level * dt then mem.till = t + uniform(0.02, 0.06) end
    if mem.till and t < mem.till then g[i] = math.max(g[i], 0.85) end
  else
    g[i] = math.max(g[i], p.void / 100 * level)
  end
end

