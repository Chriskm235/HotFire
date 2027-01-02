-- The 98 mm motor on its thrust stand, stepped at 1 kHz. Pressures in psi, thrust in N,
-- temperatures in °C, acceleration in g. A failure's physics script changes the engine through fx:
--   fx.noFire   the igniter never fires (the firing circuit is open)
--   fx.dud      the igniter fires but does not light the grain
--   fx.throat   throat area ÷ design area (erosion makes it grow)
--   fx.breach   0–1: hot gas through failed insulation heats the case and vents chamber gas
-- The model sets the global burning for them to read (it is last step's value in a physics script).

PAMB_KPA = 101.3
local PAMB = PAMB_KPA * kPaToPsi
local IGN_DELAY = 0.06 -- s from the igniter firing to the grain lighting
local BURN_S = 3.14    -- s to burn the web at the design throat
local TAIL_S = 0.11    -- s: tail-off time constant after web burnout
local N = 0.35         -- burn-rate pressure exponent: Pc goes as (burning area ÷ throat area)^(1 / (1 − n))

burning = false

-- each pass of the test sequence fires a fresh motor; the thermocouples cool on from the last one
function restart()
  firedAt, litAt, outAt = nil, nil, nil -- litAt: when the grain lit, or false if it never will
  web = 0 -- fraction of the grain's web burned
  pg = 0  -- chamber pressure above ambient, psi
end

function init()
  restart()
  tcFwd, tcAft, tcNoz = 22, 22, 22
end

-- chamber pressure over the web at the design throat, psi above ambient: progressive, then regressive
local function curve(u) return 735 + 110 * math.sin(math.pi * u * 0.9) - 40 * u end
-- thrust coefficient: a little higher at higher pressure (better expansion)
local function cf(p) if p < 30 then return 1.2 end return 1.38 + 0.09 * math.min(1, p / 900) end

function step()
  if command > 0.5 and onFor == 0 and not fx.noFire then firedAt = t end
  -- the igniter lights the grain or does not, once: a dud does not light it later
  if firedAt and litAt == nil and t >= firedAt + IGN_DELAY then litAt = (not fx.dud) and t or false end
  -- what the gas can leave through: the throat, and any breach in the case
  local open = (fx.throat or 1) + 0.3 * (fx.breach or 0)
  local scale = open ^ (-1 / (1 - N))
  local target = 0
  if litAt then
    if web < 1 then
      local eq = curve(web) * scale
      local spike = 260 * math.exp(-((t - litAt - 0.05) ^ 2) / (2 * 0.02 ^ 2)) -- ignition overshoot
      target = eq + spike
      web = web + dt / BURN_S * scale ^ N -- the grain burns slower at lower pressure
      if web >= 1 then outAt = t end
    else
      target = curve(1) * scale * math.exp(-(t - outAt) / TAIL_S)
    end
  end
  pg = lag(pg, target, 0.012)
  -- the igniter's own gas: a small pop whether or not the grain lights
  local pop = firedAt and 25 * math.exp(-(t - firedAt) / 0.08) or 0
  burning = litAt and pg > 20 or false
  out('PC', PAMB + pg + pop, math.sqrt(0.36 + (0.006 * pg) ^ 2))
  out('LC_F', cf(pg) * pg * psiToPa * throatArea * (fx.throat or 1), 4)

  local b = burning and (fx.breach or 0) or 0
  tcFwd = lag(tcFwd, burning and 140 + 250 * b or 22, burning and 9 - 6 * b or 60)
  tcAft = lag(tcAft, burning and 260 + 900 * b or 22, burning and 6 - 4.8 * b or 50)
  tcNoz = lag(tcNoz, burning and 1050 or 22, burning and 2.2 or 25)
  out('TC_FWD', tcFwd, 0.3)
  out('TC_AFT', tcAft, 0.3)
  out('TC_NOZ', tcNoz, 0.8)

  -- vibration grows with chamber pressure: a 62 Hz stand mode axially, a 180 Hz case tone and a 1.25 kHz ring radially
  local lv = burning and pg / 800 or 0
  out('ACC_AX', 0, burning and 1.5 * lv or 0.05)
  out('ACC_RAD', 0, burning and 1.2 * lv or 0.05)
  if burning then
    tone('ACC_AX', 62, 0.8 * lv)
    tone('ACC_RAD', 180, 4 * lv)
    band('ACC_RAD', 1250, 8, 0.8 * lv)
  end
  out('P_AMB', PAMB_KPA, 0.02)
end
