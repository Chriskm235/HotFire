-- wrong gain and offset: everything the channel reports is scaled, then shifted
scale(p.channel, 1 + level * p.gain / 100)
out(p.channel, get(p.channel) + level * p.offset)

