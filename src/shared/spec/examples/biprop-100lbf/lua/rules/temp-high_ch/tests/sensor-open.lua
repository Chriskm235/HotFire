local _, b, span = rails(ch); if lo(ch) < b - 0.001 * span then return ruled_out('not pinned at full scale') end return likely('pinned at full scale')
