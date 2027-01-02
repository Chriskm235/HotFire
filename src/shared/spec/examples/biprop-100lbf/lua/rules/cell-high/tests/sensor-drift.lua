return sensorVerdict(function() local tr = thrustRatio(); if tr ~= nil and tr < 0.95 then return 'thrust is low for Pc (' .. pct(tr) .. '): the back-pressure is real' end end)
