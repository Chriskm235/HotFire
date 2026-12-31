-- HotFire's failure-detector prelude: the Lua every check and test can call.
--
-- It runs once in the detector's own Lua 5.4 state, before the spec's library. The detector then
-- calls hf_update() once per monitor window (about every 100 ms of data) with the GPU's statistics of
-- every channel; hf_update runs every rule's check, and the candidates' tests where they count, and
-- hands the results back in one flat list. The API is documented in docs/FAILURES.md.

local abs, sqrt, huge, fmtstr = math.abs, math.sqrt, math.huge, string.format

local IDX = {}      -- channel id -> 1-based index
local INFO = {}     -- channel id -> { tag, unit, rlo, rhi, redlo, redhi, ef, eo }
local CMD = nil     -- index of the firing command, or nil
local N = 0
local MEAN, SD, MIN, MAX, CNT, OVER = {}, {}, {}, {}, {}, {}
local HIST = {}     -- { t, means = {}, maxes = {} }, oldest first, the last 3 s
local LAST_ON = nil -- means of the newest window with the command on throughout
local RULES = {}    -- { id, ch, check, tests = { fn | false } }
local OPEN = {}     -- rule id -> true while its anomaly is open

local function idx(id)
  local k = IDX[id]
  if not k then error('no channel "' .. tostring(id) .. '"', 3) end
  return k
end

-- ── channel statistics of the newest window ────────────────────────────────────────────────
function m(id) return MEAN[idx(id)] end
function sd(id) return SD[idx(id)] end
function lo(id) return MIN[idx(id)] end
function hi(id) return MAX[idx(id)] end
function count(id) return CNT[idx(id)] end
function over(id) return OVER[idx(id)] end

-- ── what the spec says about a channel ───────────────────────────────────────────────────────
function tag(id) idx(id); return INFO[id].tag end
function unit(id) idx(id); return INFO[id].unit end
function range(id) idx(id); local i = INFO[id]; return i.rlo, i.rhi end
function span(id) idx(id); local i = INFO[id]; return (i.rlo and i.rhi) and (i.rhi - i.rlo) or nil end
function redline(id) idx(id); local i = INFO[id]; return i.redlo, i.redhi end
--- The expected reading and tolerance for the stand's state now (firing or off), or nil.
function expected(id)
  idx(id)
  local e = (firing and INFO[id].ef) or (off and INFO[id].eo) or nil
  if e then return e[1], e[2] end
  return nil
end

-- ── history (the last 3 s of windows) ────────────────────────────────────────────────────────
--- Change per second of the channel's mean over the last overS seconds (nil until there is that much).
function slope(id, overS)
  local k = idx(id)
  overS = overS or 0.5
  for _, h in ipairs(HIST) do
    if h.t >= t - overS then
      if t - h.t < 0.6 * overS then return nil end
      return (MEAN[k] - h.means[k]) / (t - h.t)
    end
  end
  return nil
end
--- The channel's mean about ago seconds earlier, or nil.
function past(id, ago)
  local k = idx(id)
  for i = #HIST, 1, -1 do
    if HIST[i].t <= t - ago then return HIST[i].means[k] end
  end
  return nil
end
--- Highest maximum of the channel over the last overS seconds.
function recentMax(id, overS)
  local k, best = idx(id), -huge
  for _, h in ipairs(HIST) do
    if h.t > t - overS and h.maxes[k] > best then best = h.maxes[k] end
  end
  return best
end
--- σ the channel would show from its own trend alone inside the 100 ms window.
function rampSigma(id)
  return abs(slope(id, 0.3) or 0) * 0.1 / sqrt(12)
end
--- Typical σ of a healthy channel in the stand's state now. The library may define its own.
function typical(id) return nil end
--- True when the channel's σ is over k × its typical σ (plus its ramp and a sliver of its span).
function noisy(id, k)
  k = k or 4
  local typ = typical(id)
  if not typ then return false end
  return sd(id) > k * typ + rampSigma(id) + (k >= 12 and 0.005 or 0.002) * (span(id) or 0)
end

-- ── rules ─────────────────────────────────────────────────────────────────────────────────────
function isOpen(ruleId) return OPEN[ruleId] == true end
function likely(why) return { 1, tostring(why or '') } end
function ruled_out(why) return { -1, tostring(why or '') } end

-- ── text ──────────────────────────────────────────────────────────────────────────────────────
local function finite(x) return type(x) == 'number' and x == x and x ~= huge and x ~= -huge end
function fmt(x, decimals)
  if not finite(x) then return '—' end
  return fmtstr('%.' .. (decimals or 1) .. 'f', x)
end
function f1(x) return fmt(x, 1) end
function pct(r)
  if not finite(r) then return '—' end
  return fmtstr('%d %%', math.floor(r * 100 + 0.5))
end

-- ── the host's side ───────────────────────────────────────────────────────────────────────────
--- Every channel id in the spec's order, and the measured ones alone.
CHANNELS, SENSORS = {}, {}

function hf_channel(id, tg, un, rlo, rhi, redlo, redhi, efv, eft, eov, eot, measured)
  N = N + 1
  IDX[id] = N
  CHANNELS[N] = id
  if measured then SENSORS[#SENSORS + 1] = id end
  INFO[id] = {
    tag = tg, unit = un, rlo = rlo or nil, rhi = rhi or nil, redlo = redlo or nil, redhi = redhi or nil,
    ef = efv and { efv, eft } or nil, eo = eov and { eov, eot } or nil,
  }
end

function hf_command(id) CMD = IDX[id] end

local function compile(body, where)
  -- the body alone first, so a syntax error is reported on a line the script has (a missing
  -- 'end' would otherwise land on the wrapper's closing line, one past the script's last)
  local plain, pe = load(body, '=' .. where, 't')
  if not plain then return nil, pe end
  -- on one line with the body, so any other error's line numbers count the body's own lines
  local chunk, e = load('return function(ch, now) ' .. body .. '\nend', '=' .. where, 't')
  if not chunk then return nil, e end
  local ok, fn = pcall(chunk)
  if not ok then return nil, fn end
  return fn
end

--- Add a rule; returns '' or the first compile error.
function hf_rule(id, ch, check, where, tests, wheres, persist)
  local r = { id = id, ch = ch or nil, tests = {}, persist = persist }
  local fn, e = compile(check, where .. ' check')
  if not fn then return e end
  r.check = fn
  for i = 1, #tests do
    if tests[i] then
      local tf, te = compile(tests[i], wheres[i])
      if not tf then return te end
      r.tests[i] = tf
    else
      r.tests[i] = false
    end
  end
  RULES[#RULES + 1] = r
  return ''
end

--- Start over. A library that keeps its own state between windows clears it in on_reset().
function hf_reset()
  HIST, LAST_ON, OPEN = {}, nil, {}
  if type(on_reset) == 'function' then on_reset() end
end

local function level(v)
  if v == nil then return -1 end
  if v == false then return 0 end
  if v == true then return 1 end
  if type(v) ~= 'number' then error('a check must return nil, 0, 1 or 2 (got ' .. type(v) .. ')', 0) end
  if v >= 2 then return 2 elseif v >= 1 then return 1 else return 0 end
end

local function text(v) if v == nil or v == false then return false end return tostring(v) end

--- One monitor window. st: { t, cmd (0 none, 1 off, 2 on, 3 mixed), onFor, offFor, sinceOn, cutoffAgo, cutoffOnFor,
--- pulsingSeconds, peakHz, peakAmplitude, firing, off }. stats: 6 numbers a channel (mean, sd, min, max, n, over).
--- open: per rule 1 (its anomaly is open), 0, or 2 (skip it: a channel it reads is absent).
--- since: per rule, the data time its check started holding (−1 if it is not holding). Returns { #errors, error..., then per rule: level, title, detail, #tests, (verdict, why)... }.
function hf_update(st, stats, open, since)
  t = st[1]
  local c = st[2]
  command = (c == 2 and 'on') or (c == 3 and 'mixed') or (c == 1 and 'off') or nil
  onFor, offFor, sinceOn = st[3], st[4], st[5]
  firing, off = st[11] == 1, st[12] == 1
  for k = 1, N do
    local b = (k - 1) * 6
    MEAN[k], SD[k], MIN[k], MAX[k], CNT[k], OVER[k] = stats[b + 1], stats[b + 2], stats[b + 3], stats[b + 4], stats[b + 5], stats[b + 6]
  end
  local means, maxes = {}, {}
  for k = 1, N do means[k], maxes[k] = MEAN[k], MAX[k] end
  HIST[#HIST + 1] = { t = t, means = means, maxes = maxes }
  while #HIST > 2 and HIST[1].t < t - 3 do table.remove(HIST, 1) end
  if command == 'on' then LAST_ON = means end

  local lastOn = LAST_ON
  cutoff = st[6] >= 0 and {
    ago = st[6], onFor = st[7],
    before = function(id) local k = idx(id); return lastOn and lastOn[k] or nil end,
  } or nil
  pulsing = st[8] >= 0 and {
    seconds = st[8],
    perDuty = function(id)
      local k, sum, duty = idx(id), 0, 0
      if not CMD then return nil end
      for _, h in ipairs(HIST) do
        if h.t > t - 2 then sum = sum + h.means[k]; duty = duty + h.means[CMD] end
      end
      return duty > 0 and sum / duty or nil
    end,
  } or nil
  peak = st[9] >= 0 and { hz = st[9], amplitude = st[10] } or nil

  OPEN = {}
  -- 1 open, 3 tripped: its per-sample trigger held since the last window
  for i, r in ipairs(RULES) do if open[i] == 1 then OPEN[r.id] = true end end
  local settled = firing or off or not CMD

  local errs, out = {}, {}
  for i, r in ipairs(RULES) do
    if open[i] == 2 then
      -- skipped: a channel it reads is not being sent
      out[#out + 1] = -1; out[#out + 1] = false; out[#out + 1] = false; out[#out + 1] = #r.tests
      for _ = 1, #r.tests do out[#out + 1] = 0; out[#out + 1] = false end
      goto continue
    end
    local ok, lv, title, detail = pcall(r.check, r.ch)
    if ok then
      ok, lv = pcall(level, lv)
      if not ok then lv = r.id .. ': ' .. lv end
    end
    if not ok then
      errs[#errs + 1] = tostring(lv)
      lv, title, detail = -1, nil, nil
    end
    out[#out + 1] = lv
    out[#out + 1] = text(title)
    out[#out + 1] = text(detail)
    out[#out + 1] = #r.tests
    -- the tests run while the anomaly shows (open already, or opening now that the check has held its persist time),
    -- or while it is open but the check cannot be made, once the stand has settled
    local s0 = since[i]
    local due = OPEN[r.id] or t - (s0 >= 0 and s0 or t) >= r.persist - 1e-6
    -- a check that holds while its trigger does opens now, with no persist time
    local tripped = open[i] == 3
    local judge = (lv > 0 and (due or tripped)) or (lv == -1 and OPEN[r.id] and settled)
    local now = lv > 0 or nil
    for k = 1, #r.tests do
      local v, why = 0, false
      local fn = r.tests[k]
      if judge and fn then
        local tok, res = pcall(fn, r.ch, now)
        if not tok then
          errs[#errs + 1] = tostring(res)
        elseif type(res) == 'table' and (res[1] == 1 or res[1] == -1) then
          v, why = res[1], tostring(res[2] or '')
        elseif res ~= nil then
          errs[#errs + 1] = r.id .. ': a test must return nil, likely(why) or ruled_out(why)'
        end
      end
      out[#out + 1] = v
      out[#out + 1] = why
    end
    ::continue::
  end
  local res = { #errs }
  for _, e in ipairs(errs) do res[#res + 1] = e end
  for _, v in ipairs(out) do res[#res + 1] = v end
  return res
end

-- One window, packed: the host passes "st|stats|open|since", each a comma-separated list of numbers, and gets
-- hf_update's result back as one string, values separated by "\31". Crossing between JavaScript and Lua costs
-- per value, and text crosses whole, so this is far faster than handing over tables.
local function nums(s)
  local out, n = {}, 0
  for x in string.gmatch(s, '[^,]+') do
    n = n + 1
    out[n] = tonumber(x) or (x == 'NaN' and 0 / 0) or (x == 'Infinity' and math.huge) or (x == '-Infinity' and -math.huge) or 0
  end
  return out
end

function hf_update_packed(s)
  local a, b, c, d = string.match(s, '^([^|]*)|([^|]*)|([^|]*)|([^|]*)$')
  local res = hf_update(nums(a), nums(b), nums(c), nums(d))
  local parts = {}
  for i = 1, #res do
    local v = res[i]
    if v == false or v == nil then
      parts[i] = ''
    elseif type(v) == 'string' then
      parts[i] = (string.gsub(v, '[\30\31]', ' '))
    else
      parts[i] = tostring(v)
    end
  end
  return table.concat(parts, '\31')
end
