local v = get(p.channel)
out(p.channel, v * (1 + level * p.gain / 100) + level * p.offset)
