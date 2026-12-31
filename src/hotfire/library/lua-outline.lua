-- The outline of a Lua script, from luacheck's parser: its functions (global, local, in tables, methods,
-- and those defined inside other functions), its top-level locals and globals, and the fields of a table
-- they are given. One row per symbol, rows separated by \30 and fields by \31: kind (function, local
-- function, method, global, local, field), name (dotted for a table's: BANDS.pcForFlow; a:b for a
-- method), its arguments for a function, depth (0 at the top level), the name's first and last
-- character (1-based, counted in code points) and its line. nil if the script does not parse.
local parser = require 'luacheck.parser'
local decoder = require 'luacheck.decoder'
return function(src)
  local ok, ast = pcall(parser.parse, decoder.decode(src))
  if not ok then return nil end
  local out = {}
  local function emit(kind, name, detail, depth, node)
    out[#out + 1] = table.concat({ kind, name, detail or '', depth, node.offset, node.end_offset, node.line }, '\31')
  end
  local function nameOf(n)
    if n.tag == 'Id' then return n[1] end
    if n.tag == 'Index' and n[2].tag == 'String' then
      local b = nameOf(n[1])
      if b then return b .. '.' .. n[2][1] end
    end
    return nil
  end
  local function args(fn)
    local t = {}
    for _, a in ipairs(fn[1]) do
      if a.tag == 'Id' then
        if not a.implicit then t[#t + 1] = a[1] end
      else
        t[#t + 1] = '...'
      end
    end
    return '(' .. table.concat(t, ', ') .. ')'
  end
  local block
  local function body(fn, depth) block(fn[2], depth + 1, false, {}) end
  local function fields(tbl, prefix, depth)
    for _, x in ipairs(tbl) do
      if x.tag == 'Pair' and x[1].tag == 'String' then
        local v = x[2]
        if v.tag == 'Function' then
          emit('method', prefix .. '.' .. x[1][1], args(v), depth, x[1])
          body(v, depth)
        else
          emit('field', prefix .. '.' .. x[1][1], '', depth, x[1])
        end
      end
    end
  end
  -- top: the chunk's own level, where locals and globals are listed (inside a function only functions are)
  function block(b, depth, top, locals)
    for _, s in ipairs(b) do
      local tag = s.tag
      if tag == 'Localrec' then
        local id, fn = s[1][1], s[2][1]
        locals[id[1]] = true
        emit('local function', id[1], args(fn), depth, id)
        body(fn, depth)
      elseif tag == 'Local' then
        for i, id in ipairs(s[1]) do
          local v = s[2] and s[2][i]
          locals[id[1]] = true
          if v and v.tag == 'Function' then
            emit('local function', id[1], args(v), depth, id)
            body(v, depth)
          elseif top then
            emit('local', id[1], '', depth, id)
            if v and v.tag == 'Table' then fields(v, id[1], depth + 1) end
          end
        end
      elseif tag == 'Set' then
        for i, l in ipairs(s[1]) do
          local v = s[2][i]
          local name = nameOf(l)
          if name then
            local at = l.tag == 'Index' and l[2] or l
            if v and v.tag == 'Function' then
              if v[1][1] and v[1][1].implicit then name = name:gsub('%.([^.]*)$', ':%1') end
              emit(l.tag == 'Index' and 'method' or 'function', name, args(v), depth, at)
              body(v, depth)
            elseif top and l.tag == 'Id' and not locals[name] and not locals['=' .. name] then
              -- a global, listed where it is first set
              locals['=' .. name] = true
              emit('global', name, '', depth, at)
              if v and v.tag == 'Table' then fields(v, name, depth + 1) end
            end
          end
        end
      elseif tag == 'Do' then
        block(s, depth, false, locals)
      elseif tag == 'While' then
        block(s[2], depth, false, {})
      elseif tag == 'Repeat' then
        block(s[1], depth, false, {})
      elseif tag == 'If' then
        for i = 2, #s, 2 do block(s[i], depth, false, {}) end
        if #s % 2 == 1 then block(s[#s], depth, false, {}) end
      elseif tag == 'Fornum' then
        block(s[#s], depth, false, {})
      elseif tag == 'Forin' then
        block(s[3], depth, false, {})
      end
    end
  end
  block(ast, 0, true, {})
  return table.concat(out, '\30')
end
