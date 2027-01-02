if firing and not noisy('PC', 3) and not noisy('ACC_X', 2) then return ruled_out('Pc and the injector accelerometer are steady: no instability') end
if noisy('ACC_X', 4) then return likely('the injector is shaking hard') end
