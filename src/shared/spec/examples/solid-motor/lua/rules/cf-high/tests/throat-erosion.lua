local fv, ft = expected('LC_F')
if fv and m('LC_F') > fv + ft then return ruled_out('thrust itself reads high (' .. f1(m('LC_F')) .. ' N): erosion lowers thrust') end
-- erosion wears the throat steadily: PC must have fallen in each of the last two seconds, not in one step
local p2, p1 = past('PC', 2), past('PC', 1)
-- a fall of more than a third in 2 s is the tail-off at burnout, not wear
if p2 and m('PC') < 0.67 * p2 then return nil end
if p2 and p1 and p1 < 0.99 * p2 and m('PC') < 0.99 * p1 then return likely('PC fell ' .. pct(1 - m('PC') / p2) .. ' in 2 s, steadily, while Cf rose') end
