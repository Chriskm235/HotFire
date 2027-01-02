local hz = p.hz * (1 + p.wander / 100 * math.sin(2 * math.pi * 0.25 * t))
local a = p.amplitude * level * (p.source == 'firing' and chamberFrac or 1)
if p.axis ~= 'y' then tone('ACC_X', hz, a) end
if p.axis ~= 'x' then tone('ACC_Y', hz, a) end

