local tr = thrustRatio()
if not firing or tr == nil then return nil end
local detail = f1(m('LC_F')) .. ' N at Pc ' .. f1(m('PC')) .. ' psia → ' .. f1(THRUST_PER_PSIA * m('PC')) .. ' N expected (' .. pct(tr) .. ')'
if tr < 1 - BANDS.thrustForPc[2] then return 2, nil, detail end
if tr < 1 - BANDS.thrustForPc[1] then return 1, nil, detail end
return 0
