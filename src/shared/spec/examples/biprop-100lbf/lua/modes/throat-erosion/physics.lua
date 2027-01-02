-- the throat grows only while propellant burns through it, up to 60 %
mem.growth = math.min(0.6, (mem.growth or 0) + p.rate / 100 * level * chamberFrac * dt)
fx.throatMul = (fx.throatMul or 1) * (1 + mem.growth)

