if not firing then return nil end
local s = SIDE[ch]
local dev = m(s.pt) - s.firing
if math.abs(dev) < 5 then return ruled_out(tag(s.pt) .. ' is normal (' .. f1(m(s.pt)) .. ' psia)') end
if dev < 0 then return ruled_out(tag(s.pt) .. ' is low (' .. f1(m(s.pt)) .. ' psia): a regulator that fails open would move it the other way') end
return likely(tag(s.pt) .. ' ' .. f1(m(s.pt)) .. ' psia vs ' .. num(s.firing) .. ' psia normal')
