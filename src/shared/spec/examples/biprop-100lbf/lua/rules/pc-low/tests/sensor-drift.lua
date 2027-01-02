return sensorVerdict(pcIsReal, function() local tr = thrustRatio(); if tr ~= nil and tr > 1.06 then return 'thrust (' .. f1(m('LC_F')) .. ' N) is normal for the flow; only Pc is low' end end)
