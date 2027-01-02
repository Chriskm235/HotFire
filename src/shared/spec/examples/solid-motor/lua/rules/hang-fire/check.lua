if command ~= 'on' or onFor < 1 then return 0 end
-- a burn that has ended is not a hang-fire: Pc must not have risen since the command (the last 3 s are kept)
if recentMax('PC', math.min(onFor, 3)) >= minPc then return 0 end
if m('PC') < minPc then return 2, nil, 'IGN-CMD on for ' .. f1(onFor) .. ' s; PC ' .. f1(m('PC')) .. ' psia, under the ' .. f1(minPc) .. ' psia of a burn' end
return 0
