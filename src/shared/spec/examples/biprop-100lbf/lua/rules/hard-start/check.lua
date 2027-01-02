if sinceOn > BANDS.hardStartS then return 0 end
local pk = hi('PC')
local _, rhi = redline('PC')
if pk > rhi then return 2, nil, 'Pc peaked at ' .. f1(pk) .. ' psia within ' .. round(sinceOn * 1000) .. ' ms of the valve opening (redline ' .. num(rhi) .. ' psia)' end
return 0
