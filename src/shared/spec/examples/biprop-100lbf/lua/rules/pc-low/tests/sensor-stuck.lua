if not firing then return nil end
if sd('PC') > 0 then return ruled_out('Pc is moving (σ > 0)') end
return likely('Pc σ = 0 while firing')
