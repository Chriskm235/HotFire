-- every other channel stopped too: one sensor cannot do that, the DAQ can
for _, id in ipairs(SENSORS) do
  if id ~= ch and id ~= 'IGN_CMD' and sd(id) > 0 then return nil end
end
return ruled_out('every channel on the DAQ stopped at the same time: not one sensor')
