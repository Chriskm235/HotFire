if not (command == 'on' and onFor >= 1) then return nil end
if m('TC_WALL') < BANDS.litWallC then return 2, nil, 'TC-WALL ' .. f1(m('TC_WALL')) .. ' °C after ' .. f1(onFor) .. ' s of firing (a lit engine passes ' .. num(BANDS.litWallC) .. ' °C within a second)' end
return 0
