if m('PC') > 10 then return likely('Pc ' .. f1(m('PC')) .. ' psia: propellant is still burning') end
if m('PC') < 2 then return ruled_out('Pc ' .. f1(m('PC')) .. ' psia: nothing reaches the chamber, so the valve is shut') end
