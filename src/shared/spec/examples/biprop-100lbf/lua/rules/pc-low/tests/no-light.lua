local r = pcRatio()
if now and r ~= nil and r > 0.5 then return ruled_out('Pc is ' .. pct(r) .. ' of expected: the engine is burning') end
if onFor > 1 and m('TC_WALL') < BANDS.litWallC then return likely('TC-WALL still ' .. f1(m('TC_WALL')) .. ' °C after ' .. f1(onFor) .. ' s of flow') end
