if now and quiet() then return likely('vibration with the engine off: it does not come from combustion') end
if peak and peak.amplitude > 0 and not isResonance(peak.hz) and not noisy('PC', 3) then return likely('a ' .. round(peak.hz) .. ' Hz tone that is not a known resonance, with Pc steady') end
