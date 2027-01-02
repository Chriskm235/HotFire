local s = slope('P_CELL', 1)
if not (off and offFor > 1.5) or s == nil then return nil end
if s > BANDS.cellRiseTorrPerS then return 1, nil, 'P-CELL ' .. f1(m('P_CELL')) .. ' torr, rising ' .. fmt(s, 2) .. ' torr/s' end
return 0
