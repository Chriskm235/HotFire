local a = range('TC_WALL')
if lo('TC_WALL') > a + 1 then return ruled_out('not pinned at the bottom of its range') end
if hi('TC_WALL') <= a + 1 then return likely('pinned at the bottom of its range (' .. f1(a) .. ' °C): colder than the cell itself') end
