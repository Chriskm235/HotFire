local s = slope('P_CELL', 1); if off and s ~= nil and s < -0.3 then return ruled_out('P-CELL falling ' .. fmt(-s, 2) .. ' torr/s with the engine off: the pumps are working') end
