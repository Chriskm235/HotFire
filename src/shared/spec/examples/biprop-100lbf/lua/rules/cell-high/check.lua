local v = m('P_CELL')
local _, rhi = redline('P_CELL')
local detail = f1(v) .. ' torr (normal firing tops out near 7.3 torr; redline ' .. num(rhi) .. ' torr)'
if v > rhi then return 2, nil, detail end
if v > BANDS.cellWarnTorr then return 1, nil, detail end
return 0
