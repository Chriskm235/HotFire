local _, rhi = redline('PC')
if now and command == 'off' then return ruled_out('it also rings after shutdown, where there is no ignition') end
if now and hi('PC') < rhi then return ruled_out('no Pc spike (peak ' .. f1(hi('PC')) .. ' psia)') end
