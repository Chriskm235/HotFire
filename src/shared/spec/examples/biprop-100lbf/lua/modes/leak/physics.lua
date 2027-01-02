-- downstream of the meter: in the feed line always, in the injector manifold only with the valve open
local e = perSide(p.location == 'manifold' and 'leakManifold' or 'leakFeed', 0)
for _, i in ipairs(sidesOf(p.side)) do e[i] = e[i] + p.rate * level end

