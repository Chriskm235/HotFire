if not firing then return nil end
if cellHigh() then return ruled_out('P-CELL high (' .. f1(m('P_CELL')) .. ' torr): helium ingestion leaves the cell pressure normal') end
if feedWanders() then return likely('Pc (σ ' .. fmt(sd('PC'), 1) .. ' psia) and the flow wander as bubbles pass') end
if feedSteady() then return ruled_out('Pc and both flows are as steady as a healthy burn: bubbles would make them wander') end
