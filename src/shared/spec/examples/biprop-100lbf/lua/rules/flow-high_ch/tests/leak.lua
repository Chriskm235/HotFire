if firing and m('P_CELL') > 9 then return likely('P-CELL ' .. f1(m('P_CELL')) .. ' torr') end
if off and offFor > 0.5 and math.abs(m(ch)) > BANDS.flowShutGps[1] then return likely(tag(ch) .. ' still reads ' .. f1(m(ch)) .. ' g/s with the valve shut') end
if quiet() and offFor > 2 and math.abs(m(ch)) < 1 then return ruled_out(tag(ch) .. ' reads ' .. f1(m(ch)) .. ' g/s with the valve shut: nothing is leaking past it') end
