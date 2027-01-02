-- the throat only wears while hot gas flows through it
if burning then mem.g = (mem.g or 0) + p.rate / 100 * level * dt end
fx.throat = (fx.throat or 1) * (1 + (mem.g or 0))
