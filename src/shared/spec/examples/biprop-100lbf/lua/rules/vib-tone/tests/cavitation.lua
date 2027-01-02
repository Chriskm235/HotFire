if now and peak and (peak.hz < 4500 or peak.hz > 6500) then return ruled_out('the tone is at ' .. round(peak.hz) .. " Hz, far from cavitation's 5–6 kHz crackle") end
