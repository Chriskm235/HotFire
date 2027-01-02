-- the connector breaks contact at random, for 1-20 ms at a time, to either rail
if t >= (mem.till or -1) and rand() < p.rate * level * dt then
  mem.till = t + uniform(0.001, 0.02)
  mem.high = rand() < 0.5
end
if mem.till and t < mem.till then pin(p.channel, mem.high and 'high' or 'low') end

