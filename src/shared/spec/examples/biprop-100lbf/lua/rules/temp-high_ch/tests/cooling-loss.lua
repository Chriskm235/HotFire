if off and offFor > 4 then return ruled_out('still hot ' .. f1(offFor) .. ' s after shutdown: the wall cools within seconds once the flame is out') end
local r = pcRatio()
if firing and r ~= nil and math.abs(r - 1) < 0.05 and not noisy('PC', 3) then return likely('Pc, flows and combustion are all normal: only the wall is too hot') end
