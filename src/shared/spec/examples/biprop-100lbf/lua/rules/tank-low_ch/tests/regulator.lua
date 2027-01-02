local s = SIDE[ch]
local f = flowFollowsTank(s)
if f == 'real' then return likely(tag(s.fm) .. ' followed the tank pressure (√ΔP): the pressure is real') end
if f == 'false' then return ruled_out(tag(s.fm) .. ' stayed at nominal while firing: the tank pressure did not really change') end
