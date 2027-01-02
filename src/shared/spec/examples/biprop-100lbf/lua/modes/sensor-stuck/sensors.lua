-- the reading it had when the fault started, exactly
if mem.v == nil then mem.v = get(p.channel) end
out(p.channel, mem.v)
quiet(p.channel)

