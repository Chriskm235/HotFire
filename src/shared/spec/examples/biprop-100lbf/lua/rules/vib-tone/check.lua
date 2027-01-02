-- the spectrum is only computed while the view is live; a rough chamber is the noisy rules' business
if not peak or not (firing or off) or noisy('PC', 3) then return nil end
if isOpen('noisy:ACC_X') or isOpen('noisy:ACC_Y') then return 0 end
if peak.amplitude > BANDS.toneG and not isResonance(peak.hz) then
  return 1, nil, fmt(peak.amplitude, 2) .. ' g at ' .. round(peak.hz) .. ' Hz ' .. (firing and 'while firing' or 'with the engine off') .. " (the stand's own resonances peak below " .. num(BANDS.toneG) .. ' g)'
end
return 0
