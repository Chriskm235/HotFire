-- Every name in a Lua script and what it refers to, from luacheck's parser (which keeps each node's place).
-- One row per name, rows separated by \30 and fields by \31: first and last character (1-based, counted in
-- code points), the name, its binding (0: a global; n: the nth local, argument or loop variable declared),
-- 1 where this is its declaration (for a global: an assignment to it), and its kind: local, arg, ref or global.
-- nil if the script does not parse.
local parser = require 'luacheck.parser'
local decoder = require 'luacheck.decoder'
return function(src)
  local ok, ast = pcall(parser.parse, decoder.decode(src))
  if not ok then return nil end
  local out, nb, scope = {}, 0, nil
  local function push() scope = { vars = {}, parent = scope } end
  local function pop() scope = scope.parent end
  local function emit(n, b, decl, kind)
    out[#out + 1] = table.concat({ n.offset, n.end_offset, n[1], b, decl and 1 or 0, kind }, '\31')
  end
  local function declare(id, kind)
    nb = nb + 1
    scope.vars[id[1]] = nb
    if not id.implicit then emit(id, nb, true, kind) end
  end
  local function lookup(name)
    local s = scope
    while s do
      local b = s.vars[name]
      if b then return b end
      s = s.parent
    end
    return 0
  end
  local expr, block
  local function exprs(list, from)
    for i = from or 1, #list do expr(list[i]) end
  end
  local function ref(id) local b = lookup(id[1]) emit(id, b, false, b == 0 and 'global' or 'ref') end
  function expr(n)
    local tag = n.tag
    if tag == 'Id' then ref(n)
    elseif tag == 'Function' then
      push()
      for _, a in ipairs(n[1]) do if a.tag == 'Id' then declare(a, 'arg') end end
      block(n[2])
      pop()
    elseif tag == 'Table' then
      for _, x in ipairs(n) do
        if x.tag == 'Pair' then expr(x[1]) expr(x[2]) else expr(x) end
      end
    elseif tag == 'Op' then expr(n[2]) if n[3] then expr(n[3]) end
    elseif tag == 'Paren' then expr(n[1])
    elseif tag == 'Call' then exprs(n, 1)
    elseif tag == 'Invoke' then expr(n[1]) exprs(n, 3)
    elseif tag == 'Index' then expr(n[1]) expr(n[2])
    end
  end
  local function stmt(n)
    local tag = n.tag
    if tag == 'Local' then
      if n[2] then exprs(n[2]) end
      for _, id in ipairs(n[1]) do declare(id, 'local') end
    elseif tag == 'Localrec' then
      declare(n[1][1], 'local')
      expr(n[2][1])
    elseif tag == 'Set' or tag == 'OpSet' then
      exprs(n[2])
      for _, l in ipairs(n[1]) do
        if l.tag == 'Id' then
          local b = lookup(l[1])
          emit(l, b, b == 0, b == 0 and 'global' or 'ref')
        else expr(l) end
      end
    elseif tag == 'Do' then push() block(n) pop()
    elseif tag == 'While' then expr(n[1]) push() block(n[2]) pop()
    elseif tag == 'Repeat' then push() block(n[1]) expr(n[2]) pop()
    elseif tag == 'If' then
      local i = 1
      while i <= #n do
        if n[i + 1] then
          expr(n[i]) push() block(n[i + 1]) pop()
          i = i + 2
        else
          push() block(n[i]) pop()
          i = i + 1
        end
      end
    elseif tag == 'Fornum' then
      expr(n[2]) expr(n[3])
      if #n == 5 then expr(n[4]) end
      push() declare(n[1], 'local') block(n[#n]) pop()
    elseif tag == 'Forin' then
      exprs(n[2])
      push()
      for _, id in ipairs(n[1]) do declare(id, 'local') end
      block(n[3])
      pop()
    elseif tag == 'Return' then exprs(n)
    elseif tag == 'Call' or tag == 'Invoke' then expr(n)
    end
  end
  function block(b) for _, s in ipairs(b) do stmt(s) end end
  push()
  block(ast)
  pop()
  return table.concat(out, '\30')
end
