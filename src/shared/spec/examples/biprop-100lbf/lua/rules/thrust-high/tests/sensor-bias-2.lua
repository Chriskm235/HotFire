return sensorVerdict(function() if math.abs(m('LC_F') / (THRUST_PER_PSIA * pcExpected()) - 1) < 0.05 then return 'thrust is what the metered flow should give' end end)
