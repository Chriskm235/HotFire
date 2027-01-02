if sinceOn <= BANDS.hardStartS and manifoldsSpiked() then return ruled_out('both injector manifolds spiked with Pc: a connector glitch on PC would not reach them') end
local _, b = range('PC')
if isOpen('hard-start') and not isOpen('glitch:PC') then return ruled_out('the spike peaked below full scale (' .. f1(b) .. ' psia): a connector glitch jumps to the end of the range') end
