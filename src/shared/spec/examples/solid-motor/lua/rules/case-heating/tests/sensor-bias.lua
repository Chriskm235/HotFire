local s = slope('TC_FWD', 1)
if s and s > 20 then return ruled_out('TC-FWD is rising too (' .. f1(s) .. ' °C/s): the case really is heating') end
