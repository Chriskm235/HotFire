local r = pcRatio()
if r ~= nil and r < BANDS.noCombustion then return likely('Pc is ' .. pct(r) .. ' of expected') end
if now and r ~= nil and r > 0.6 then return ruled_out('Pc is ' .. pct(r) .. ' of expected: the engine is burning') end
