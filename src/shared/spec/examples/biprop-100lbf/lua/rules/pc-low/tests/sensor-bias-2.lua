if not firing then return nil end
local o = ofNormal()
if o then return ruled_out(o) end
if pcNominal() then return likely('Pc is nominal (' .. f1(m('PC')) .. ' psia) while the metered flow is high: the flowmeter over-reads') end
