local q = m('FM_OX') + m('FM_FU')
if command ~= 'off' then return nil end
if q > 10 then return likely(f1(q) .. ' g/s still flowing') end
if q < 2 then return ruled_out('no propellant flowing (' .. f1(q) .. ' g/s): the valve is shut') end
