-- feed system and chamber oscillate together: Pc and thrust swing, the injector pressures swing against them
mem.ph = ((mem.ph or 0) + 2 * math.pi * p.hz * dt) % (2 * math.pi)
local osc = p.amplitude / 100 * level * math.sin(mem.ph)
fx.pcOsc = (fx.pcOsc or 0) + osc
fx.injOsc = (fx.injOsc or 0) - 0.6 * osc
fx.accX = (fx.accX or 0) + 10 * osc * chamberFrac
fx.accY = (fx.accY or 0) + 6 * osc * chamberFrac

