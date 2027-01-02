local fv, ft = expected('LC_F')
if fv and m('LC_F') > fv + ft then return ruled_out('thrust reads high (' .. f1(m('LC_F')) .. ' N): Cf follows the load cell, not PC') end
