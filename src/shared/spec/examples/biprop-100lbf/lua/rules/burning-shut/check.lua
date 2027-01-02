if not (command == 'off' and offFor >= 0.3) then return nil end
if m('PC') > BANDS.pcShutPsia then return 2, nil, 'Pc ' .. f1(m('PC')) .. ' psia ' .. f1(offFor) .. ' s after the valve command went to 0' end
return 0
