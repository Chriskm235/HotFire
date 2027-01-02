local typ = typical(ch)
if typ == nil or typ == 0 or pinned(ch) then return nil end
if sd(ch) <= 1e-6 * span(ch) then return 2, tag(ch) .. ' frozen at ' .. f1(m(ch)) .. ' ' .. unit(ch), 'σ = 0 over 100 ms (typically ' .. num(typ) .. ' ' .. unit(ch) .. ')' end
return 0
