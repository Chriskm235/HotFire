local fv, ft = expected('LC_F')
local pv, pt = expected('PC')
if fv and pv and m('LC_F') > fv + ft and math.abs(m('PC') - pv) <= pt then
  return likely('thrust reads ' .. f1(m('LC_F')) .. ' N, over its ' .. f1(fv + ft) .. ' N band, with PC in its band')
end
