if not firing then return nil end
if cellHigh() then return likely('P-CELL ' .. f1(m('P_CELL')) .. ' torr: propellant is escaping into the cell') end
local tr = thrustRatio()
if (tr or 1) > 1.05 then return ruled_out('thrust is ' .. pct(tr) .. ' of what Pc gives: the chamber is not short of propellant, Pc reads low for another reason') end
if pcNominal() then return ruled_out('Pc is nominal (' .. f1(m('PC')) .. ' psia): the chamber gets its full flow, so the metered flow reads high instead') end
if feedSteady() then return likely('Pc and both flows are as steady as a healthy burn: a steady loss between the flowmeters and the chamber') end
if feedWanders() then return ruled_out('Pc and the flow wander: a leak loses propellant steadily') end
