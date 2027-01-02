local p = pinned(ch)
if p then return 2, tag(ch) .. ' pinned at ' .. railName(ch, p), 'flat at the rail, σ ' .. prec(sd(ch), 2) end
return 0
