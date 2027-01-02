-- at every ignition (and at once if it starts mid-firing) the pooled propellant lights late, all at once
if command > 0.5 and (onFor == 0 or age == 0) then mem.t0 = t + p.delay / 1000 end
if mem.t0 and t <= mem.t0 + 0.05 then fx.hardStart = { mem.t0, p.spike } end

