local p = past('PC', 1)
if p and m('PC') < 0.9 * p then return likely('PC dropped ' .. pct(1 - m('PC') / p) .. ' in 1 s: gas is escaping') end
