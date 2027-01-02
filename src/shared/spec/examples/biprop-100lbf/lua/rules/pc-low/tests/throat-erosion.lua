local tr, r = thrustRatio(), pcRatio()
if tr == nil or r == nil then return nil end
if r < 0.95 and math.abs(tr - 1) < 0.04 then return ruled_out('thrust fell with Pc (' .. pct(tr) .. ' of Cf × At × Pc): the throat has not grown') end
if tr > 1.06 then return likely('thrust is ' .. pct(tr) .. ' of what Pc alone gives: Pc fell, thrust did not') end
