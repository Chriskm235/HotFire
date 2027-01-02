if math.abs(m('FM_OX')) > BANDS.flowShutGps[1] or math.abs(m('FM_FU')) > BANDS.flowShutGps[1] then return likely('a flowmeter reads flow with the valve shut') end
