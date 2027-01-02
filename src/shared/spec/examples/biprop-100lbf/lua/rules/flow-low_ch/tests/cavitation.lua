if not firing then return nil end
if crackle() then return likely('crackle at ' .. round(peak.hz) .. ' Hz in the vibration spectrum') end
