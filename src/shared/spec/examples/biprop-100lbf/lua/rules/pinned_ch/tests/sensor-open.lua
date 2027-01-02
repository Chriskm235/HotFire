local p = pinState(ch)
if p.climbing then return ruled_out('it climbed into the end of its range (from ' .. f1(p.before) .. ' ' .. unit(ch) .. '): a real reading past the end of the range, not a broken wire') end
if p.before ~= nil and atRail(ch, p.before) then return nil end -- it never left the rail: as likely frozen there
if p.before ~= nil then return likely('jumped from ' .. f1(p.before) .. ' ' .. unit(ch) .. ' straight to the rail and stays flat') end
return likely('flat at the end of the range with no noise')
