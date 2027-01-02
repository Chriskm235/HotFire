local s = now and fmSpikes()[1] or nil
if s then return ruled_out(tag(s.fm) .. ' over-reads (' .. f1(hi(s.fm)) .. ' g/s): cavitation lowers the metered flow, it does not raise it') end
