-- a chamber acoustic mode: a tone on Pc (and the injector manifolds, which sit on it) and both
-- accelerometers, and the scrubbing heats the wall
local a = p.amplitude / 100 * level
for _, id in ipairs({ 'PC', 'PINJ_OX', 'PINJ_FU' }) do tone(id, p.hz, a * pcNominal * chamberFrac) end
tone('ACC_X', p.hz, 160 * a * chamberFrac)
tone('ACC_Y', p.hz, 120 * a * chamberFrac)
fx.coolingExtra = (fx.coolingExtra or 0) + 15 * p.amplitude * level

