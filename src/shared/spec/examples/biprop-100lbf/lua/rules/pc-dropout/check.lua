if not firing or pcSuspect() then return nil end
local spikes = fmSpikes()
if not pcDips() or #spikes == 0 then return 0 end
local s = spikes[1]
return 1, 'Chamber pressure drops out as the ' .. s.lname .. ' flowmeter spikes',
  'Pc dips to ' .. f1(lo('PC')) .. ' psia (mean ' .. f1(m('PC')) .. ') while ' .. tag(s.fm) .. ' jumps to ' .. f1(hi(s.fm)) .. ' g/s (mean ' .. f1(m(s.fm)) .. ')'
