-- mains hum and its 3rd harmonic, plus broadband pickup, sized to the channel's span
local lo, hi = range(p.channel)
local a = level * p.amplitude / 100 * (hi - lo)
local hz = tonumber(p.hz)
tone(p.channel, hz, a)
tone(p.channel, 3 * hz, 0.35 * a)
local _, n = get(p.channel)
noise(p.channel, math.sqrt(n * n + (0.4 * a) ^ 2))

