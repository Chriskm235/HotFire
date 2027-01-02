-- judged in the first 0.6 s of windows wholly after the valve opened or shut: a healthy stand has
-- stopped ringing by the first of them
local after = (command == 'on' and onFor) or (command == 'off' and offFor) or -1
if after < 0 or after > 0.6 then return nil end
-- the engine itself is rough or still burning: the load cell follows it, so the stand cannot be judged,
-- and a Pc channel that is stuck or pinned cannot vouch for a steady chamber
if (command == 'on' and sd('PC') == 0) or isOpen('pinned:PC') or isOpen('frozen:PC') then return nil end
if pcRough() or (command == 'off' and (hi('PC') > 5 or math.abs(m('FM_OX')) > BANDS.flowShutGps[1] or math.abs(m('FM_FU')) > BANDS.flowShutGps[1]))
  or isOpen('burning-shut') or isOpen('flow-shut:FM_OX') or isOpen('flow-shut:FM_FU') then return nil end
-- a load cell that is noisy all the time is its own anomaly
if isOpen('noisy:LC_F') then return 0 end
local typ = TYPICAL.LC_F[command == 'on' and 2 or 1]
local limit = 6 * typ + (command == 'on' and 0.002 or 0.0045) * span('LC_F')
if sd('LC_F') > limit then
  return 1, nil, 'LC-F σ ' .. fmt(sd('LC_F'), 1) .. ' N ' .. f1(after) .. ' s after the valve ' .. (command == 'on' and 'opened' or 'shut') .. ' (a healthy stand settles below ' .. fmt(limit, 1) .. ' N)'
end
return 0
