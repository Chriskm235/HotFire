if m('P_CELL') > 12 then return likely('P-CELL ' .. f1(m('P_CELL')) .. ' torr') end
if m('P_CELL') < 8 then return ruled_out('P-CELL normal (' .. f1(m('P_CELL')) .. ' torr): no back-pressure') end
