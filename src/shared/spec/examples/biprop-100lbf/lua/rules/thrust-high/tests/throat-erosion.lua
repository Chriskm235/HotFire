local r = pcRatio(); if r ~= nil and r < 0.95 then return likely('Pc is ' .. pct(r) .. ' of what the metered flow gives, thrust is not') end
