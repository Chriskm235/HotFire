if not (command == 'off' and offFor >= 0.5) then return nil end
local f = math.abs(m(ch))
local title, detail = tag(ch) .. ' reads ' .. f1(m(ch)) .. ' g/s with the main valve shut', 'valve command 0 for ' .. f1(offFor) .. ' s'
if f > BANDS.flowShutGps[2] then return 2, title, detail end
if f > BANDS.flowShutGps[1] then return 1, title, detail end
return 0
