local p = pinState(ch)
if p.dur >= 3 then return ruled_out('pinned for ' .. f1(p.dur) .. ' s without recovering') end
