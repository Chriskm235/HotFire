local p = pinState(ch)
if p.before == nil then return nil end
if atRail(ch, p.before) then return likely('it has read ' .. f1(p.before) .. ' ' .. unit(ch) .. ' since before the engine changed state') end
return ruled_out('it jumped from ' .. f1(p.before) .. ' ' .. unit(ch) .. ' to the rail: a frozen channel holds its last value')
