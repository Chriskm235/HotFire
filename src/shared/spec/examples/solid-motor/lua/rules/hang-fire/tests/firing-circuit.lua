if m('LC_F') > 200 then return ruled_out('thrust reads ' .. f1(m('LC_F')) .. ' N: the igniter fired') end
local pk = recentMax('PC', math.min(onFor + 0.2, 3)) -- from just before the command
if pk > m('PC') + 10 then return ruled_out('PC rose to ' .. f1(pk) .. ' psia after the command: the igniter fired, so the circuit works') end
