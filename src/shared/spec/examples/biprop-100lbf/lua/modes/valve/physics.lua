local pos = p.position / 100
if p.mode == 'fail-close' then fx.valveMin = math.max(fx.valveMin or 0, pos * level)
elseif p.mode == 'stuck' then fx.valveMax = math.min(fx.valveMax or 1, 1 + (pos - 1) * level)
else fx.valveTau = math.max(fx.valveTau or 0.0025, p.stroke / 1000 / 3 * level) end

