if not burning() then return nil end
local s = slope('TC_AFT', 1)
if s and s > 40 then return 2, nil, 'TC-AFT ' .. f1(m('TC_AFT')) .. ' °C, rising ' .. f1(s) .. ' °C/s' end
return 0
