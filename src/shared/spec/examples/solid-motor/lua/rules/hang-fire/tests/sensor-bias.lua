if m('LC_F') > 200 then return likely('thrust reads ' .. f1(m('LC_F')) .. ' N: the motor is burning and PC does not see it') end
if m('LC_F') < 50 then return ruled_out('no thrust either (LC-F ' .. f1(m('LC_F')) .. ' N): nothing is burning') end
