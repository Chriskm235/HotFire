if not firing or m('PC') < minPc then return nil end
local v, tol = expected('CF')
if not v then return nil end
if m('CF') > v + tol then return 1, nil, 'Cf ' .. fmt(m('CF'), 3) .. ', expected ' .. fmt(v, 2) .. ' ± ' .. fmt(tol, 2) end
return 0
