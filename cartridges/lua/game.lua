-- ORBS — last orb standing, written entirely in Lua, running inside the
-- deterministic cartridge sandbox. Up to 64 orbs on a shrinking disc: hold a
-- direction to drive, tap DASH (bit0) to lunge. Bump the others past the rim
-- — the void is always hungry. Last orb standing scores; the disc re-grows
-- and the next round begins.
--
-- The engine (shim.c) calls init(seed) / step(tick) / state() and gives us
-- cart.slots() / cart.input(i) / cart.emit(bytes). Everything else is Lua.
-- Snapshots, rollback and the per-tick state hash cover this file's entire
-- heap for free — every table below IS the netcode state.

local N = 0
local R0, RMIN = 34.0, 9.0
local SHRINK_AFTER, SHRINK_RATE = 600, 0.030 -- ticks, units/tick
local ORB_R = 1.1
local ACCEL, DAMP = 55.0, 0.92
local DASH_DV, DASH_CD = 16.0, 45
local ROUND_CAP, END_PAUSE = 5400, 180
local ATTACKER_WINDOW = 180

local EVENT_KNOCKOUT, EVENT_ROUND_END, EVENT_DASH = 2, 3, 5

local px, py, vx, vy = {}, {}, {}, {}
local fx, fy = {}, {} -- facing (last driven direction), for dashes
local alive, present, score = {}, {}, {}
local dash_cd, hitter, hit_tick = {}, {}, {}
local radius, phase, round, round_tick, end_timer, last_winner
local tick_now = 0

local function spawn(i)
  local ang = (i + 0.5) / N * 6.283185307179586
  local r = R0 * 0.62
  px[i], py[i] = math.cos(ang) * r, math.sin(ang) * r
  vx[i], vy[i] = 0.0, 0.0
  fx[i], fy[i] = -math.cos(ang), -math.sin(ang) -- face the center
  alive[i], dash_cd[i] = 1, 0
  hitter[i], hit_tick[i] = 255, 0
end

local function park(i)
  alive[i] = 0
  px[i], py[i], vx[i], vy[i] = 0.0, 0.0, 0.0, 0.0
end

local function reset_round()
  phase, round_tick, radius = 0, 0, R0
  for i = 0, N - 1 do
    if present[i] == 1 then spawn(i) else park(i) end
  end
end

function init(seed)
  N = cart.slots()
  math.randomseed(seed) -- unused today; here so future chaos is seeded
  round, last_winner, end_timer = 0, 255, 0
  for i = 0, N - 1 do
    present[i], score[i] = 0, 0
    park(i)
  end
  reset_round()
end

function step(tick)
  tick_now = tick
  local dt = 1.0 / 60.0

  -- presence: the vacant bit (0x80) parks and revives orbs mid-round
  local npresent = 0
  for i = 0, N - 1 do
    local inp = cart.input(i)
    local here = inp < 0x80 and 1 or 0
    if here == 1 and present[i] == 0 and phase == 0 then spawn(i) end
    if here == 0 and present[i] == 1 and alive[i] == 1 then park(i) end
    present[i] = here
    npresent = npresent + here
  end
  if npresent == 0 then return end -- an empty room idles

  -- drive + dash
  for i = 0, N - 1 do
    if alive[i] == 1 then
      local inp = cart.input(i)
      local dx = (inp & 0x08 ~= 0 and 1.0 or 0.0) - (inp & 0x04 ~= 0 and 1.0 or 0.0)
      local dy = (inp & 0x10 ~= 0 and 1.0 or 0.0) - (inp & 0x02 ~= 0 and 1.0 or 0.0)
      if dx ~= 0.0 and dy ~= 0.0 then dx, dy = dx * 0.70710678, dy * 0.70710678 end
      if dx ~= 0.0 or dy ~= 0.0 then fx[i], fy[i] = dx, dy end
      vx[i] = (vx[i] + dx * ACCEL * dt) * DAMP
      vy[i] = (vy[i] + dy * ACCEL * dt) * DAMP
      if dash_cd[i] > 0 then dash_cd[i] = dash_cd[i] - 1 end
      if inp & 0x01 ~= 0 and dash_cd[i] == 0 then
        dash_cd[i] = DASH_CD
        vx[i] = vx[i] + fx[i] * DASH_DV
        vy[i] = vy[i] + fy[i] * DASH_DV
        cart.emit(string.pack("<I1I1ff", EVENT_DASH, i, px[i], py[i]))
      end
      px[i] = px[i] + vx[i] * dt
      py[i] = py[i] + vy[i] * dt
    end
  end

  -- collisions: equal-mass elastic bumps, and the bumper is on the hook for
  -- knockout credit for a while (N <= 64, the O(N^2) pass is nothing)
  for i = 0, N - 2 do
    if alive[i] == 1 then
      for j = i + 1, N - 1 do
        if alive[j] == 1 then
          local ddx, ddy = px[j] - px[i], py[j] - py[i]
          local d2 = ddx * ddx + ddy * ddy
          local min = 2.0 * ORB_R
          if d2 < min * min and d2 > 1e-9 then
            local d = math.sqrt(d2)
            local nx, ny = ddx / d, ddy / d
            local overlap = min - d
            px[i] = px[i] - nx * overlap * 0.5
            py[i] = py[i] - ny * overlap * 0.5
            px[j] = px[j] + nx * overlap * 0.5
            py[j] = py[j] + ny * overlap * 0.5
            local ui = vx[i] * nx + vy[i] * ny -- normal components trade places
            local uj = vx[j] * nx + vy[j] * ny
            vx[i], vy[i] = vx[i] + (uj - ui) * nx, vy[i] + (uj - ui) * ny
            vx[j], vy[j] = vx[j] + (ui - uj) * nx, vy[j] + (ui - uj) * ny
            hitter[i], hit_tick[i] = j, tick
            hitter[j], hit_tick[j] = i, tick
          end
        end
      end
    end
  end

  if phase == 0 then
    round_tick = round_tick + 1
    if round_tick > SHRINK_AFTER and radius > RMIN then
      radius = radius - SHRINK_RATE
      if radius < RMIN then radius = RMIN end
    end

    -- past the rim: into the void
    for i = 0, N - 1 do
      if alive[i] == 1 and px[i] * px[i] + py[i] * py[i] > radius * radius then
        local attacker = 255
        if hitter[i] ~= 255 and tick - hit_tick[i] <= ATTACKER_WINDOW then
          attacker = hitter[i]
        end
        cart.emit(string.pack("<I1I1I1I1", EVENT_KNOCKOUT, i, attacker, 0))
        park(i)
      end
    end

    -- round over: last orb standing (or the cap = draw)
    local nalive, last = 0, 255
    for i = 0, N - 1 do
      if alive[i] == 1 then nalive, last = nalive + 1, i end
    end
    local over = nalive == 0 or (npresent >= 2 and nalive <= 1) or round_tick >= ROUND_CAP
    if over and round_tick > 60 then
      local winner = 255
      if nalive == 1 and npresent >= 2 then
        winner = last
        score[winner] = score[winner] + 1
      end
      last_winner = winner
      cart.emit(string.pack("<I1I1", EVENT_ROUND_END, winner))
      phase, end_timer = 1, END_PAUSE
    end
  else
    end_timer = end_timer - 1
    if end_timer <= 0 then
      round = round + 1
      reset_round()
    end
  end
end

function state()
  local parts = {
    string.pack("<I4I4fI4I4I4", tick_now, N, radius, phase, round, last_winner)
  }
  for i = 0, N - 1 do
    parts[#parts + 1] = string.pack("<ffffBBI2",
      px[i], py[i], vx[i], vy[i], alive[i], present[i], score[i])
  end
  return table.concat(parts)
end
