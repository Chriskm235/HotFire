local r = pcRatio()
if not firing or r == nil then return nil end
local detail = 'Pc ' .. f1(m('PC')) .. ' psia; ' .. f1(m('FM_OX') + m('FM_FU')) .. ' g/s metered → ' .. f1(pcExpected()) .. ' psia expected (' .. pct(r) .. ')'
if r < BANDS.noCombustion then return 2, 'No combustion: chamber pressure near zero with propellant flowing', detail end
if r < 1 - BANDS.pcForFlow[2] then return 2, nil, detail end
if r < 1 - BANDS.pcForFlow[1] then return 1, nil, detail end
return 0
