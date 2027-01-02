if m('LC_F') > 200 then return ruled_out('thrust reads ' .. f1(m('LC_F')) .. ' N: the motor is burning') end
-- the igniter's own gas gives a small pop on PC even when the grain does not light
local pk = recentMax('PC', math.min(onFor + 0.2, 3)) -- from just before the command
if pk > m('PC') + 10 then return likely('PC rose to ' .. f1(pk) .. ' psia after the command: the igniter fired but did not light the grain') end
