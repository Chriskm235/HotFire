if not now or not cutoff then return nil end
local q = math.max(hi('FM_OX'), hi('FM_FU'))
if q > BANDS.flowShutGps[1] then return likely('the flowmeters still read up to ' .. f1(q) .. ' g/s ' .. round(tailStart() * 1000) .. ' ms after the command: propellant keeps flowing while the valve closes') end
