local v = m(ch)
local warn = ch == 'TC_WALL' and BANDS.wallWarnC or BANDS.throatWarnC
local _, rhi = redline(ch)
local detail = round(v) .. ' °C (normal firing tops out near ' .. (ch == 'TC_WALL' and 960 or 1150) .. ' °C; redline ' .. num(rhi) .. ' °C)'
if v > rhi then return 2, nil, detail end
if v > warn then return 1, nil, detail end
return 0
