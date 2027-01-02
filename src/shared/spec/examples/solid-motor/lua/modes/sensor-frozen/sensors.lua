-- hold the reading the sensor had when the fault started
if mem.v == nil then mem.v = get(p.channel) end
out(p.channel, mem.v)
quiet(p.channel)
