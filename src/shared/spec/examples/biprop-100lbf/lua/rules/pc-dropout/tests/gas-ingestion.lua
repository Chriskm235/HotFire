local s = now and fmSpikes()[1] or nil
if s then return likely(tag(s.fm) .. ' over-reads by ' .. round((hi(s.fm) / m(s.fm) - 1) * 100) .. ' % at the moment Pc drops: gas, not liquid, is passing the meter') end
