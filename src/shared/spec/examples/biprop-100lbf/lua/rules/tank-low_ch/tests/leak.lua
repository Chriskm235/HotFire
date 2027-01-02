local fm = SIDE[ch].fm
if off and math.abs(m(fm)) > BANDS.flowShutGps[1] then return likely(tag(fm) .. ' reads ' .. f1(m(fm)) .. ' g/s with the valve shut') end
if off and offFor > 2 and math.abs(m(fm)) < 1 then return ruled_out('no flow with the valve shut (' .. f1(m(fm)) .. ' g/s): nothing is draining the tank') end
