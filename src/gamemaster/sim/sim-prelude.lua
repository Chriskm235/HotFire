-- The Game Master's Lua for an engine spec: the API a spec's model and its failures' symptom
-- scripts call (docs/SIMULATION.md), the test sequence, and each injected failure's lifecycle.
-- The host (spec-sim.ts) registers the sensors, phases and scripts, then calls hf_run(n) for n
-- model steps at a time and gets every sensor's state for each step back as one string.

t, dt = 0, 0.001
sampleRate = 1000
command, phase, tPhase = 0, '', 0
onFor, offFor = 0, 0
fx = {}
-- Under the operator console: the stand's valves (by tag, 1 open / 0 shut) and regulator setpoints. nil otherwise.
stand = nil

local OUT, ORDER, RANGE = {}, {}, {}
local FIRING = nil
local PHASES, PHASE_BY_ID, SEQ = {}, {}, 0
local MODE, MODE_T0, LAST_IDX = 'auto', 0, nil
local SYM = {}
local FAULTS = {}
local ERRS, ERR_SEEN = {}, {}
local lastCmd = 0
local STEP = 0
-- the operator console: allowed by the spec, and the command it gives (now, and 0.12 s ahead)
local CONSOLE_OK, CONSOLE_PHASE = false, { id = 'console', name = 'OPERATOR CONSOLE', seconds = math.huge, command = 0 }
local EXT_CMD, EXT_AHEAD = 0, 0

local function slot(id)
  local o = OUT[id]
  if o == nil then error('no sensor "' .. tostring(id) .. '"', 3) end
  return o
end

-- ── what the model and the symptom scripts call ─────────────────────────────

-- Set a sensor's true reading this step, and optionally its noise (σ, in its unit).
function out(id, v, n)
  local o = slot(id)
  o.v = v
  if n ~= nil then o.n = n end
end
-- The reading and noise the model set this step.
function get(id)
  local o = slot(id)
  return o.v, o.n
end
-- Set only the noise.
function noise(id, n) slot(id).n = n end
-- Add a sine tone this step: hz, amplitude (its phase carries on from step to step).
function tone(id, hz, amp)
  local o = slot(id)
  local k = o.nt
  o.t[k + 1], o.t[k + 2], o.nt = hz, amp, k + 2
end
-- Add a resonance this step: noise through a band-pass filter at hz with quality q, scaled to rms.
function band(id, hz, q, rms)
  local o = slot(id)
  local k = o.nb
  o.b[k + 1], o.b[k + 2], o.b[k + 3], o.nb = hz, q, rms, k + 3
end
-- Multiply everything a sensor reports this step by k: its value, noise, tones and resonances (a gain error).
function scale(id, k)
  local o = slot(id)
  o.v, o.n = o.v * k, (o.n or 0) * math.abs(k)
  for j = 2, o.nt, 2 do o.t[j] = o.t[j] * k end
  for j = 3, o.nb, 3 do o.b[j] = o.b[j] * math.abs(k) end
end
-- No noise, tones or resonances on the sensor this step: it reads exactly its value.
function quiet(id)
  local o = slot(id)
  o.n, o.nt, o.nb = 0, 0, 0
end
-- The transducer's full scale.
function range(id)
  local r = RANGE[id]
  if r == nil then error('no sensor "' .. tostring(id) .. '"', 2) end
  return r[1], r[2]
end
-- Pin a sensor to the top ('high') or bottom ('low') of its range, with no noise.
function pin(id, which)
  local lo, hi = range(id)
  quiet(id)
  slot(id).v = (which == 'low' or which == 'lo') and lo or hi
end
-- First-order lag of x towards target with time constant tau (seconds), over one step.
function lag(x, target, tau)
  if tau <= 0 then return target end
  return x + (target - x) * (1 - math.exp(-dt / tau))
end
function rand() return math.random() end
function uniform(a, b) return a + (b - a) * math.random() end
local spare = nil
-- Standard normal noise.
function gauss()
  if spare then local v = spare; spare = nil; return v end
  local u = 0
  while u == 0 do u = math.random() end
  local r = math.sqrt(-2 * math.log(u))
  local a = 2 * math.pi * math.random()
  spare = r * math.sin(a)
  return r * math.cos(a)
end
function clamp(x, a, b) if x < a then return a elseif x > b then return b else return x end end
-- A source of slow random wander: unit-σ noise through a band-pass filter at hz with quality q, at the
-- model rate. Call bandnoise(hz, q) once (in the model's top level or init) and the result once per step.
function bandnoise(hz, q)
  local w = 2 * math.pi * hz * dt
  local alpha = math.sin(w) / (2 * q)
  local a0 = 1 + alpha
  local b0, b2, a1, a2 = alpha / a0, -alpha / a0, -2 * math.cos(w) / a0, (1 - alpha) / a0
  -- exact unit σ: the filter's white-noise gain is the energy of its impulse response
  local e, x1, x2, y1, y2 = 0, 0, 0, 0, 0
  for i = 0, 1000000 do
    local x = (i == 0) and 1 or 0
    local y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2
    x2, x1, y2, y1 = x1, x, y1, y
    e = e + y * y
    if i > 4 and math.abs(y) + math.abs(y2) < 1e-12 then break end
  end
  local norm = 1 / math.sqrt(e)
  x1, x2, y1, y2 = 0, 0, 0, 0
  return function()
    local x = gauss()
    local y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2
    x2, x1, y2, y1 = x1, x, y1, y
    return y * norm
  end
end

-- ── setup (called by the host) ──────────────────────────────────────────────

function hf_sensor(id, lo, hi)
  -- sent: the noise, tones and resonances last sent to the host (-1: never)
  OUT[id] = { v = 0, n = 0, t = {}, nt = 0, b = {}, nb = 0, sn = -1, st = {}, snt = -1, sb = {}, snb = -1 }
  ORDER[#ORDER + 1] = id
  RANGE[id] = { lo, hi }
end
function hf_firing(id) FIRING = id; firingCommand = id end
function hf_phase(id, name, seconds, cmd, on, off, hold)
  local p = { id = id, name = name, seconds = seconds, command = cmd, on = on or nil, off = off or nil, hold = hold }
  PHASES[#PHASES + 1] = p
  PHASE_BY_ID[id] = p
  SEQ = SEQ + seconds
end
function hf_setup(stepS, seed, rate)
  dt = stepS
  sampleRate = rate
  math.randomseed(seed)
  SENSORS = ORDER
end

local function note(where, e)
  e = tostring(e)
  -- an error raised in the script already starts with its place
  local msg = (e:sub(1, #where) == where) and e or (where .. ': ' .. e)
  if not ERR_SEEN[msg] then
    ERR_SEEN[msg] = true
    ERRS[#ERRS + 1] = msg
  end
end

-- Load the model; '' or the error.
function hf_model(src)
  local f, e = load(src, '=simulation.model', 't')
  if not f then return e end
  local ok, err = pcall(f)
  if not ok then return tostring(err) end
  if type(step) ~= 'function' then return 'simulation.model: it must define a function step()' end
  return ''
end

-- Compile a failure's symptom scripts; '' or the error.
function hf_symptoms(mode, physics, sensors, where)
  local s = {}
  for _, k in ipairs({ 'physics', 'sensors' }) do
    local src = sensors
    if k == 'physics' then src = physics end
    if src then
      -- the body alone first, so a syntax error is reported on a line the script has (a missing
      -- 'end' would otherwise land on the wrapper's closing line, one past the script's last)
      local plain, pe = load(src, '=' .. where .. '.' .. k, 't')
      if not plain then return tostring(pe) end
      -- the body starts on the header's line, so line numbers are the script's own
      local f, e = load('return function(level, age, p, mem) ' .. src .. '\nend', '=' .. where .. '.' .. k, 't')
      if not f then return tostring(e) end
      s[k] = f()
    end
  end
  s.where = where
  SYM[mode] = s
  return ''
end

-- ── the test sequence ───────────────────────────────────────────────────────

local function phaseAt(tt)
  if MODE == 'console' then return CONSOLE_PHASE, tt - MODE_T0, nil end
  if MODE == 'auto' then
    local tm = tt % SEQ
    local acc = 0
    for i, p in ipairs(PHASES) do
      if tm < acc + p.seconds then return p, tm - acc, i end
      acc = acc + p.seconds
    end
    local p = PHASES[#PHASES]
    return p, p.seconds, #PHASES
  end
  return PHASE_BY_ID[MODE], tt - MODE_T0, nil
end

local function commandAt(p, tp)
  if p == CONSOLE_PHASE then return EXT_CMD end
  if p.on then
    if (tp % (p.on + p.off)) < p.on - 1e-9 then return p.command end
    return 0
  end
  return p.command
end

function hf_mode(m)
  if m == 'console' then
    if not CONSOLE_OK then return end
  elseif m ~= 'auto' and not PHASE_BY_ID[m] then return end
  MODE, MODE_T0, LAST_IDX = m, t, nil
  if m ~= 'console' then stand, EXT_CMD, EXT_AHEAD = nil, 0, 0 end
end
function hf_console() CONSOLE_OK = true end
-- The stand under the console, packed "key\31value\31…" (values are numbers); '' for none.
function hf_stand(packed)
  if packed == '' then stand = nil; return end
  local s, parts = {}, {}
  for x in (packed .. '\31'):gmatch('(.-)\31') do parts[#parts + 1] = x end
  for i = 1, #parts - 1, 2 do s[parts[i]] = tonumber(parts[i + 1]) end
  stand = s
end

-- "name|seconds into the phase|held (1/0)|command"
function hf_status()
  local p, tp = phaseAt(t)
  return p.name .. '\31' .. tp .. '\31' .. ((MODE == 'auto') and 0 or 1) .. '\31' .. command
end

-- ── injected failures ───────────────────────────────────────────────────────

-- params packed as "key\31n:1.5\31key2\31s:high"
function hf_add(uid, mode, packed, start, delay, ramp, dur, eas)
  local p = {}
  local parts = {}
  for x in (packed .. '\31'):gmatch('(.-)\31') do parts[#parts + 1] = x end
  for i = 1, #parts - 1, 2 do
    local v = parts[i + 1]
    p[parts[i]] = (v:sub(1, 2) == 'n:') and tonumber(v:sub(3)) or v:sub(3)
  end
  FAULTS[#FAULTS + 1] = { uid = uid, mode = mode, p = p, start = start, delay = delay, ramp = ramp, dur = dur, eas = eas,
    state = 'armed', addedAt = t, startedAt = -1, endedAt = -1, mem = {} }
end

local function finish(f)
  f.state, f.endedAt = 'ended', t
  -- keep the newest 40 ended failures
  local n = 0
  for _, q in ipairs(FAULTS) do if q.state == 'ended' then n = n + 1 end end
  if n > 40 then
    for i, q in ipairs(FAULTS) do
      if q.state == 'ended' then table.remove(FAULTS, i); break end
    end
  end
end

function hf_clear(uid)
  for _, f in ipairs(FAULTS) do if f.uid == uid and f.state ~= 'ended' then finish(f) end end
end
function hf_clear_all()
  for _, f in ipairs(FAULTS) do if f.state ~= 'ended' then finish(f) end end
end

local function level(f)
  if f.ramp > 0 then return clamp((t - f.startedAt) / f.ramp, 0, 1) end
  return 1
end

-- every failure, oldest first: uid, mode, state, level, addedAt, seconds active (−1 if never), packed
function hf_faults()
  local b = {}
  for _, f in ipairs(FAULTS) do
    local active = -1
    if f.startedAt >= 0 then active = ((f.state == 'ended') and f.endedAt or t) - f.startedAt end
    b[#b + 1] = f.uid; b[#b + 1] = f.mode; b[#b + 1] = f.state
    b[#b + 1] = (f.state == 'active') and level(f) or 0
    b[#b + 1] = f.addedAt; b[#b + 1] = active
  end
  return table.concat(b, '\31')
end

local function lifecycle(cmd)
  local on, was = cmd > 0.5, lastCmd > 0.5
  local rising = on and not was
  local shutdown = false
  if was and not on then
    if MODE == 'console' then shutdown = EXT_AHEAD <= 0.5
    else
      local p, tp = phaseAt(t + 0.12)
      shutdown = commandAt(p, tp) <= 0.5
    end
  end
  for _, f in ipairs(FAULTS) do
    if f.state == 'armed' then
      if t - f.addedAt >= f.delay - 1e-9 then
        if f.start == 'now' or (f.start == 'firing' and on) or (f.start == 'next-ignition' and rising) then
          f.state, f.startedAt = 'active', t
        end
      end
    elseif f.state == 'active' then
      if (f.dur > 0 and t - f.startedAt >= f.dur) or (f.eas and shutdown) then finish(f) end
    end
  end
end

local function run(f, k)
  local s = SYM[f.mode]
  local fn = s and s[k]
  if not fn then return end
  local ok, e = pcall(fn, level(f), t - f.startedAt, f.p, f.mem)
  if not ok then note(s.where .. '.' .. k, e) end
end

-- ── the run ─────────────────────────────────────────────────────────────────

local initDone = false

-- Did a sensor's noise, tones or resonances change since they were last sent? Sizes count as the same
-- within 0.01 %, frequencies and q within 1e-7 (relative).
local function same(a, b, tol)
  local d = a - b
  if d < 0 then d = -d end
  local m = a < 0 and -a or a
  return d <= tol * m + 1e-12
end
local function changed(o)
  if o.nt ~= o.snt or o.nb ~= o.snb or not same(o.n or 0, o.sn, 1e-4) then return true end
  local t, st = o.t, o.st
  for j = 1, o.nt, 2 do
    if not same(t[j], st[j], 1e-7) or not same(t[j + 1], st[j + 1], 1e-4) then return true end
  end
  local b, sb = o.b, o.sb
  for j = 1, o.nb, 3 do
    if not same(b[j], sb[j], 1e-7) or not same(b[j + 1], sb[j + 1], 1e-7) or not same(b[j + 2], sb[j + 2], 1e-4) then return true end
  end
  return false
end

-- Run n model steps. Per step and sensor, in sensor order, comma-separated: the value; then, only when
-- they changed, '*', the noise, the tone count and each tone's hz and amplitude, the resonance count and
-- each one's hz, q and rms. A sensor keeps its last noise, tones and resonances until new ones are sent.
-- Under the operator console the host passes the firing command for these steps, and what it will be 0.12 s on.
function hf_run(n, cmd, ahead)
  if cmd ~= nil then EXT_CMD, EXT_AHEAD = cmd, ahead end
  local buf, bi = {}, 0
  if not initDone then
    initDone = true
    if type(init) == 'function' then
      local ok, e = pcall(init)
      if not ok then note('simulation.model init()', e) end
    end
  end
  for _ = 1, n do
    local p, tp, idx = phaseAt(t)
    if idx and LAST_IDX and idx < LAST_IDX and type(restart) == 'function' then
      local ok, e = pcall(restart)
      if not ok then note('simulation.model restart()', e) end
    end
    LAST_IDX = idx
    phase, tPhase = p.id, tp
    local cmd = commandAt(p, tp)
    if cmd > 0.5 then
      onFor = (lastCmd > 0.5) and (onFor + dt) or 0
      offFor = 0
    else
      offFor = (lastCmd <= 0.5) and (offFor + dt) or 0
      onFor = 0
    end
    command = cmd
    if #FAULTS > 0 then lifecycle(cmd) end
    for k in pairs(fx) do fx[k] = nil end
    for _, id in ipairs(ORDER) do
      local o = OUT[id]
      o.nt, o.nb = 0, 0
    end
    for _, f in ipairs(FAULTS) do if f.state == 'active' then run(f, 'physics') end end
    local ok, e = pcall(step)
    if not ok then note('simulation.model step()', e) end
    for _, f in ipairs(FAULTS) do if f.state == 'active' then run(f, 'sensors') end end
    if FIRING then
      local o = OUT[FIRING]
      o.v, o.n, o.nt, o.nb = command, 0, 0, 0
    end
    for _, id in ipairs(ORDER) do
      local o = OUT[id]
      local v = o.v
      if type(v) ~= 'number' or v ~= v then v = 0 end
      bi = bi + 1
      buf[bi] = v
      if changed(o) then
        local n = o.n or 0
        buf[bi + 1], buf[bi + 2], buf[bi + 3] = '*', n, o.nt // 2
        bi = bi + 3
        o.sn, o.snt, o.snb = n, o.nt, o.nb
        local t, st = o.t, o.st
        for j = 1, o.nt do buf[bi + j] = t[j]; st[j] = t[j] end
        bi = bi + o.nt
        buf[bi + 1] = o.nb // 3
        bi = bi + 1
        local b, sb = o.b, o.sb
        for j = 1, o.nb do buf[bi + j] = b[j]; sb[j] = b[j] end
        bi = bi + o.nb
      end
    end
    lastCmd = cmd
    STEP = STEP + 1
    t = STEP * dt
  end
  return table.concat(buf, ',')
end

-- Errors since the last call, separated by \31.
function hf_errors()
  local s = table.concat(ERRS, '\31')
  ERRS = {}
  return s
end
