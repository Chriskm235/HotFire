for _, id in ipairs(SENSORS) do
  if id ~= firingCommand then
    if p.mode == 'dropout' then
      pin(id, 'low')
    else
      if mem[id] == nil then mem[id] = get(id) end
      out(id, mem[id])
      quiet(id)
    end
  end
end
