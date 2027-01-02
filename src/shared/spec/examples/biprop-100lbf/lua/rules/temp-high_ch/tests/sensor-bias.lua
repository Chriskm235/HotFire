return sensorVerdict(function() local o = ch == 'TC_WALL' and 'TC_THR' or 'TC_WALL'; if m(o) > (o == 'TC_WALL' and 980 or 1180) then return tag(o) .. ' is high too: two thermocouples agree' end end)
