-- another channel on the same DAQ still reading live clears the DAQ
for _, id in ipairs(SENSORS) do
  if id ~= ch and id ~= 'IGN_CMD' and sd(id) > 0 then
    return ruled_out(tag(id) .. ' on the same DAQ is reading live (σ ' .. fmt(sd(id), 3) .. ' ' .. unit(id) .. ')')
  end
end
