local k = cutoff
if not k then return nil end
local before = k.before('PC') or 0
if k.onFor < 0.3 or before < 30 or pcSuspect() or isOpen('burning-shut') then return nil end
-- windows that start 5–120 ms after the command are judged: earlier ones still hold the healthy decay's
-- first milliseconds, later ones have nothing left to see
local a = tailStart()
if a < 0.005 or a > 0.12 then return nil end
local bound = healthyTail(before, a)
-- still falling: a valve stuck part-open holds Pc up instead (that is burning-shut's business)
if hi('PC') > bound and lo('PC') < 0.6 * hi('PC') then
  return 1, nil, 'Pc still ' .. f1(hi('PC')) .. ' psia ' .. round(a * 1000) .. ' ms after the valve command shut (a valve that closes in a few ms leaves under ' .. f1(bound) .. ' psia)'
end
return 0
