-- Shared helpers for the 98 mm motor's rules.

-- The motor is burning: chamber pressure or thrust well above rest.
function burning()
  return m('PC') > minPc or m('LC_F') > 200
end
