local _, rhi = redline('PC')
if now and not pcRough() and not (command == 'on' and hi('PC') > rhi) then return likely('Pc is steady: the stand rings, not the engine') end
