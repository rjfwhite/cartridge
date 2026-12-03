// PILLDRIVER renderer + state decoders. Three.js (vendored in
// cartridges/common, MIT) on WebGL — a real depth buffer, lighting, and
// shadows. This file owns the sumo state layout (see cartridge.c); the
// decoders are plain byte reads.

import * as THREE from "../../common/three.module.js";
import { createCrowd, createCrowdDriver } from "../../common/crowd.js";

// 1000 players (mirrors NUM_PLAYERS in cartridge.c): first four keep the
// classic colors/names, the rest get golden-angle hues and P-numbers.
// Players AND zombies render through the common instanced character crowd
// (cartridges/common/crowd.js — one merged skinned mesh, one draw call,
// per-instance bone rows in a data texture); an instanced pill crowd stands
// in until the rig is live.
export const NUM_PLAYERS = 1000;
const BASE_COLORS = [[111, 209, 138], [142, 199, 255], [216, 167, 255], [255, 215, 111]];
const BASE_NAMES = ["green", "blue", "purple", "yellow"];
function hsl2rgb(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = n => { const k = (n + h * 12) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return [f(0), f(8), f(4)];
}
export const PLAYER_COLORS = Array.from({ length: NUM_PLAYERS }, (_, i) =>
  i < 4 ? BASE_COLORS[i] : hsl2rgb((i * 0.381966) % 1, 0.62, 0.62));
export const SLOT_NAMES = Array.from({ length: NUM_PLAYERS }, (_, i) => i < 4 ? BASE_NAMES[i] : `P${i + 1}`);

export const EVENT_HIT = 1;
export const EVENT_KNOCKOUT = 2;
export const EVENT_ROUND_END = 3;
export const EVENT_BOOM = 4;

// mirrors cartridge.c: GRID x GRID tiles, rings drop outermost-first (ring r
// from tick 600 + r*600), one tile per 4 ticks, walked clockwise with the
// start rotated a quarter turn per round. The center 2x2 never drops.
export const GRID = 40;
export const TILE_COUNT = GRID * GRID;
export const OBS_BASE = NUM_PLAYERS + TILE_COUNT;
export const CRATE_COUNT = 500; // mirrors NUM_OBS in cartridge.c — if these drift, zombies render as crates
export const NPC_BASE = OBS_BASE + CRATE_COUNT; // zombies from here up
const MAX_NPC = 24; // mirrors NUM_NPC in cartridge.c (the zombie pool)
const dropCache = new Map();
export function dropTicks(round) {
  const key = round % 4;
  if (dropCache.has(key)) return dropCache.get(key);
  const d = new Array(TILE_COUNT).fill(0);
  const ring = (r, start) => {
    const lo = r, hi = GRID - 1 - r;
    const order = [];
    for (let ix = lo; ix <= hi; ix++) order.push(lo * GRID + ix);
    for (let iz = lo + 1; iz <= hi; iz++) order.push(iz * GRID + hi);
    for (let ix = hi - 1; ix >= lo; ix--) order.push(hi * GRID + ix);
    for (let iz = hi - 1; iz >= lo + 1; iz--) order.push(iz * GRID + lo);
    const offset = key * (order.length / 4);
    order.forEach((tile, k) => { d[order[(k + offset) % order.length]] = start + 4 * k; });
  };
  for (let r = 0; r < GRID / 2 - 1; r++) ring(r, 600 + r * 600);
  dropCache.set(key, d);
  return d;
}

/** Bodies: u32 tick, u32 n, then 10 f32 per body (pos, quat, half-extents).
 *  Returns a POOLED array — the same objects every call, values overwritten.
 *  1274 bodies × 60fps of fresh objects was measurable GC pressure ("other"
 *  stalls in the perf panel); consume within the frame, don't hold refs. */
const bodyPool = [];
export function parseBodies(replica) {
  const dv = replica.stateView();
  const n = dv.getUint32(4, true);
  if (bodyPool.length > n) bodyPool.length = n;
  while (bodyPool.length < n) bodyPool.push({ x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qs: 1, hx: 0, hy: 0, hz: 0 });
  for (let i = 0; i < n; i++) {
    const o = 8 + i * 40;
    const b = bodyPool[i];
    b.x = dv.getFloat32(o, true);      b.y = dv.getFloat32(o + 4, true);  b.z = dv.getFloat32(o + 8, true);
    b.qx = dv.getFloat32(o + 12, true); b.qy = dv.getFloat32(o + 16, true);
    b.qz = dv.getFloat32(o + 20, true); b.qs = dv.getFloat32(o + 24, true);
    b.hx = dv.getFloat32(o + 28, true); b.hy = dv.getFloat32(o + 32, true); b.hz = dv.getFloat32(o + 36, true);
  }
  return bodyPool;
}

/** The game block: 28-byte header + 8 bytes per player. Pooled like
 *  parseBodies — same object and arrays every call, values overwritten. */
const gamePool = { round: 0, phase: 0, roundTick: 0, nextDropTick: 0, lastWinner: 0,
                   npcAlive: 0, playerCount: 0, alive: [], present: [], scores: [], boomCd: [], charge: [] };
export function parseGame(replica) {
  const dv = replica.stateView();
  const g = 8 + dv.getUint32(4, true) * 40;
  const n = dv.getUint32(g + 24, true);
  const gp = gamePool;
  for (const k of ["alive", "present", "scores", "boomCd", "charge"]) gp[k].length = n;
  for (let i = 0; i < n; i++) {
    const q = g + 28 + i * 8;
    gp.scores[i] = dv.getUint16(q, true);
    gp.alive[i] = dv.getUint8(q + 2);
    gp.present[i] = dv.getUint8(q + 3); // 0 = vacant slot (no client connected)
    gp.boomCd[i] = dv.getUint16(q + 4, true);
    gp.charge[i] = dv.getUint16(q + 6, true);
  }
  gp.round = dv.getUint32(g, true);
  gp.phase = dv.getUint32(g + 4, true); // 0 play, 1 round-end pause
  gp.roundTick = dv.getUint32(g + 8, true);
  gp.nextDropTick = dv.getUint32(g + 12, true); // 0xFFFFFFFF = none scheduled
  gp.lastWinner = dv.getUint32(g + 16, true);   // 0xFF = none / draw
  gp.npcAlive = dv.getUint32(g + 20, true);
  gp.playerCount = n;
  return gp;
}

/** Fill mask[i] with 1 iff slot i's input can affect the sim right now
 *  (alive && present). Feeds PredictedSession's divergence filter: dead or
 *  vacant players mashing keys must not trigger rollbacks. */
export function fillAliveMask(replica, mask) {
  const dv = replica.stateView();
  const g = 8 + dv.getUint32(4, true) * 40;
  const n = dv.getUint32(g + 24, true);
  for (let i = 0; i < n && i < mask.length; i++) {
    const q = g + 28 + i * 8;
    mask[i] = dv.getUint8(q + 2) & dv.getUint8(q + 3); // alive && present
  }
}

/** Decode a tick's event list (Uint8Array[]). */
export function parseEvents(events) {
  const out = [];
  for (const ev of events) {
    const dv = new DataView(ev.buffer, ev.byteOffset, ev.byteLength);
    if (ev[0] === EVENT_HIT) {
      out.push({
        kind: "hit",
        a: dv.getUint16(1, true), b: dv.getUint16(3, true),
        x: dv.getFloat32(5, true), y: dv.getFloat32(9, true), z: dv.getFloat32(13, true),
        speed: dv.getFloat32(17, true),
      });
    } else if (ev[0] === EVENT_KNOCKOUT) {
      out.push({ kind: "knockout", player: ev[1], attacker: ev[2], round: dv.getUint32(4, true) });
    } else if (ev[0] === EVENT_BOOM) {
      out.push({
        kind: "boom", player: ev[1],
        x: dv.getFloat32(4, true), y: dv.getFloat32(8, true), z: dv.getFloat32(12, true),
        power: ev.byteLength >= 20 ? dv.getFloat32(16, true) : 1,
      });
    } else if (ev[0] === EVENT_ROUND_END) {
      out.push({ kind: "roundEnd", winner: ev[1], round: dv.getUint32(4, true) });
    }
  }
  return out;
}

const SLATE = new THREE.Color(0x39434f);
const FALLING = new THREE.Color(0x252c34);
const AMBER = new THREE.Color(0xd98a2b);

/** Create a renderer bound to a canvas. Returns render(bodies, game, slot, hits). */
export function createRenderer(canvas, opts = {}) {
  // layout size comes from CSS (fullscreen); the buffer scales by pixel ratio
  const W = canvas.clientWidth || canvas.width, H = canvas.clientHeight || canvas.height;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  // ?dpr=1 halves the fragment load on retina displays; default caps at 2
  const dprCap = opts.dpr ?? (Number(new URLSearchParams(location.search).get("dpr")) || 2);
  renderer.setPixelRatio(Math.min(devicePixelRatio ?? 1, dprCap));
  renderer.setSize(W, H, false); // CSS owns the element size
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0a0d10);
  scene.fog = new THREE.Fog(0x0a0d10, 130, 340); // dropped tiles fade into the void (120m arena)

  const camera = new THREE.PerspectiveCamera(38, W / H, 0.1, 400);
  camera.position.set(...(opts.camPos ?? [30, 40, 52]));
  const lookAt = new THREE.Vector3(...(opts.lookAt ?? [0, -2, 0]));
  const viewDir = camera.position.clone().sub(lookAt).normalize();
  // fit-to-screen: dolly the camera along its view direction until a sphere
  // around the arena fits BOTH the vertical and horizontal fov, whatever
  // shape the window is — the world frames itself to the screen
  const FIT_R = opts.fitRadius ?? 88;      // whole-arena framing (observers, death, round end)
  const FOLLOW_R = opts.followRadius ?? 12; // ~2x closer when following your pill
  const followPos = lookAt.clone();
  let followR = FIT_R;
  function fit(target, r) {
    const vhalf = (camera.fov * Math.PI) / 360;
    const hhalf = Math.atan(Math.tan(vhalf) * camera.aspect);
    const d = r / Math.sin(Math.min(vhalf, hhalf));
    camera.position.copy(target).addScaledVector(viewDir, d);
    camera.lookAt(target);
  }
  fit(followPos, followR);
  const followTarget = new THREE.Vector3();
  // follow the local pill while it lives; breathe back out to the whole
  // arena when it dies or nobody is being followed
  function updateCamera(dt, me) {
    const alive = me && me.y > -20;
    if (alive) followTarget.set(me.x, Math.max(-1, me.y) - 1, me.z);
    else followTarget.set(0, -2, 0);
    const k = 1 - Math.exp(-dt / 0.35);
    followPos.lerp(followTarget, k);
    followR += ((alive ? FOLLOW_R : FIT_R) - followR) * k;
    fit(followPos, followR);
  }

  // with a full debris field the shadows overlap; keep them soft and the
  // ambient high so shadowed floor reads as floor, not as holes
  scene.add(new THREE.AmbientLight(0x8ea0b8, 0.85));
  scene.add(new THREE.HemisphereLight(0x30404f, 0x0a0d10, 0.5));
  const sun = new THREE.DirectionalLight(0xfff2dd, 1.15);
  sun.position.set(28, 52, 16);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0004;
  const sc = sun.shadow.camera;
  sc.left = sc.bottom = -62;
  sc.right = sc.top = 62;
  sc.far = 220;
  scene.add(sun);

  // one mesh per tile; the unit box scaled per body from its half-extents.
  // Tiles keep individual materials: the drop-warning color ramp is per-tile.
  const unit = new THREE.BoxGeometry(2, 2, 2); // half-extent 1 -> scale by (hx,hy,hz)
  const meshes = [];
  const materials = [];
  const mesh = i => {
    if (meshes[i]) return meshes[i];
    const mat = new THREE.MeshStandardMaterial({ color: SLATE.clone(), roughness: 0.85, metalness: 0.05 });
    const m = new THREE.Mesh(unit, mat);
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
    meshes[i] = m;
    materials[i] = mat;
    return m;
  };

  // ---- characters: the common instanced crowd (cartridges/common/crowd.js)
  // renders every player AND every zombie as one instance of one merged
  // low-poly skinned mesh — a single draw call for the whole lot, with
  // per-instance tint (slot colors; the horde a sickly green) and height
  // (zombies stand twice player size). The sim knows nothing of this —
  // players are still capsules in the physics; the shared driver derives
  // velocity from position deltas and picks idle / run / air from it.
  const CROWD_CAP = NUM_PLAYERS + MAX_NPC;
  const chars = createCrowd(scene, CROWD_CAP);
  const driver = createCrowdDriver(chars, CROWD_CAP);
  const charColor = i => {
    const c = new THREE.Color();
    if (i < NUM_PLAYERS) return c.setRGB(PLAYER_COLORS[i][0] / 255, PLAYER_COLORS[i][1] / 255, PLAYER_COLORS[i][2] / 255);
    const k = (Math.imul(i + 13, 2654435761) >>> 24) / 255;
    return c.setHSL(0.24 + 0.06 * k, 0.25, 0.42 + 0.12 * k);
  };
  let charColorsSeeded = false;

  // the standin until the rig is live: every player (and zombie) is one
  // instance of a shared pill — a single draw call, colored per slot. No
  // shadow casting (a thousand capsules would double the shadow pass); the
  // sim locks player rotation so position alone drives the matrix.
  let crowd = null;
  let standinHalfH = 0.9; // capsule half-height the pill geometry was built from
  function crowdMesh(b) {
    if (crowd) return crowd;
    standinHalfH = b.hy;
    crowd = new THREE.InstancedMesh(
      new THREE.CapsuleGeometry(b.hx, 2 * (b.hy - b.hx), 5, 12),
      new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.05 }),
      CROWD_CAP
    );
    crowd.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    crowd.castShadow = false;
    crowd.receiveShadow = true;
    for (let i = 0; i < CROWD_CAP; i++) crowd.setColorAt(i, charColor(i));
    crowd.instanceColor.needsUpdate = true;
    scene.add(crowd);
    return crowd;
  }

  // a thousand crates = one draw call: InstancedMesh with per-instance
  // warm tones. Parked/void crates collapse to a zero-scale matrix.
  let crates = null;
  const tmpMat = new THREE.Matrix4();
  const tmpQuat = new THREE.Quaternion();
  const tmpPos = new THREE.Vector3();
  const tmpScale = new THREE.Vector3();
  const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
  function crateMesh(count) {
    if (crates) return crates;
    crates = new THREE.InstancedMesh(
      unit,
      new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.05 }),
      count
    );
    crates.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    crates.castShadow = true;
    crates.receiveShadow = true;
    const c = new THREE.Color();
    for (let k = 0; k < count; k++) {
      const h = (Math.imul(k + 40, 2654435761) >>> 24) / 255;
      crates.setColorAt(k, c.setHSL(0.07 + 0.04 * h, 0.28, 0.30 + 0.14 * h));
    }
    crates.instanceColor.needsUpdate = true;
    scene.add(crates);
    return crates;
  }

  // "you are here": a ring at your cube's feet + a bobbing diamond overhead,
  // both in your color — readable at a glance among four moving cubes
  let youRing = null, youDiamond = null;
  function youMarkers(slot) {
    if (youRing) return;
    const color = new THREE.Color(`rgb(${PLAYER_COLORS[slot]})`);
    youRing = new THREE.Mesh(
      new THREE.RingGeometry(1.15, 1.45, 48),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide })
    );
    youRing.rotation.x = -Math.PI / 2;
    scene.add(youRing);
    youDiamond = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.3),
      new THREE.MeshBasicMaterial({ color })
    );
    scene.add(youDiamond);
  }
  let markerT = 0;

  // the vortex: inward-spiraling particles while charging, driven from
  // game.charge state each frame (no events: rollback-safe). Both the
  // particle systems AND the lights are FIXED pools created up front and
  // assigned per-frame to the strongest chargers: three.js recompiles every
  // shader when the light count changes, and per-slot lazy systems at 1000
  // players is an unbounded scene leak. Chargers beyond the pool still work
  // — they just glow by proximity to their light-lit rivals.
  const SWIRL_N = 48;
  const SWIRL_LIGHTS = 4;
  const swirlLights = Array.from({ length: SWIRL_LIGHTS }, () => {
    const l = new THREE.PointLight(0xffffff, 0, 12, 1.8);
    scene.add(l);
    return l;
  });
  const swirlPool = Array.from({ length: SWIRL_LIGHTS }, () => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(SWIRL_N * 3), 3));
    geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(SWIRL_N * 3), 3));
    const points = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 0.26, vertexColors: true, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    points.frustumCulled = false;
    scene.add(points);
    const st = { points, slot: -1, ang: new Float32Array(SWIRL_N), rad: new Float32Array(SWIRL_N), h: new Float32Array(SWIRL_N) };
    for (let i = 0; i < SWIRL_N; i++) {
      st.ang[i] = Math.random() * Math.PI * 2;
      st.rad[i] = 1 + Math.random() * 6;
      st.h[i] = Math.random() * 2.2;
    }
    return st;
  });
  const swirlColor = (st, slot) => {
    const c = new THREE.Color(`rgb(${PLAYER_COLORS[slot]})`);
    const cols = st.points.geometry.attributes.color.array;
    for (let i = 0; i < SWIRL_N; i++) {
      const w = 0.6 + 0.4 * Math.random(); // some white-hot sparks in the stream
      cols[i * 3] = c.r * w + (1 - w); cols[i * 3 + 1] = c.g * w + (1 - w); cols[i * 3 + 2] = c.b * w + (1 - w);
    }
    st.points.geometry.attributes.color.needsUpdate = true;
  };
  function updateSwirls(dt, bodies, game) {
    const chargers = []; // [frac, slot, body] — pools go to the strongest
    for (let slot = 0; slot < (game ? game.playerCount : 0); slot++) {
      const chg = game.charge[slot];
      if (!chg) continue;
      const b = bodies[slot];
      if (!b || b.y < -20) continue;
      chargers.push([Math.min(1, chg / 180), slot, b]);
    }
    chargers.sort((a, z) => z[0] - a[0]);
    const top = chargers.slice(0, SWIRL_LIGHTS);
    for (const st of swirlPool) { // release systems whose charger fell out of the top set
      if (st.slot >= 0 && !top.some(t => t[1] === st.slot)) { st.slot = -1; st.points.material.opacity = 0; }
    }
    for (let i = 0; i < SWIRL_LIGHTS; i++) {
      const l = swirlLights[i];
      if (i >= top.length) { l.intensity = 0; continue; }
      const [frac, slot, b] = top[i];
      l.color.set(`rgb(${PLAYER_COLORS[slot]})`);
      l.position.set(b.x, b.y + 0.8, b.z);
      l.intensity = 14 * frac;

      let sw = swirlPool.find(q => q.slot === slot);
      if (!sw) {
        sw = swirlPool.find(q => q.slot < 0);
        if (!sw) continue;
        sw.slot = slot;
        swirlColor(sw, slot);
      }
      const pos = sw.points.geometry.attributes.position.array;
      for (let k = 0; k < SWIRL_N; k++) {
        sw.rad[k] -= (3.5 + 9 * frac) * dt;
        sw.ang[k] += (2.5 + 5 * frac) * dt;
        sw.h[k] += (b.y + 0.4 - sw.h[k]) * dt * 2;
        if (sw.rad[k] < 0.45) { // consumed: respawn at the rim
          sw.rad[k] = 5 + Math.random() * 2;
          sw.ang[k] = Math.random() * Math.PI * 2;
          sw.h[k] = Math.random() * 2.4;
        }
        pos[k * 3] = b.x + Math.cos(sw.ang[k]) * sw.rad[k];
        pos[k * 3 + 1] = sw.h[k];
        pos[k * 3 + 2] = b.z + Math.sin(sw.ang[k]) * sw.rad[k];
      }
      sw.points.geometry.attributes.position.needsUpdate = true;
      sw.points.material.opacity = 0.35 + 0.6 * frac;
    }
  }

  // BOOM: pooled particle bursts — additive ember points with gravity and
  // drag, a ground shockwave ring, and a light flash. Cosmetic, driven by
  // sim BOOM events; re-fires on rollback are harmless sparkle.
  const BURSTS = 6, PARTS = 150, BOOM_LIFE = 0.9;
  const burstPool = [];
  function makeBurst() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(PARTS * 3), 3));
    geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(PARTS * 3), 3));
    const points = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 0.32, vertexColors: true, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    points.frustumCulled = false;
    points.visible = false;
    scene.add(points);
    const wave = new THREE.Mesh(
      new THREE.RingGeometry(0.92, 1, 48),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false,
        side: THREE.DoubleSide, blending: THREE.AdditiveBlending })
    );
    wave.rotation.x = -Math.PI / 2;
    wave.visible = false;
    scene.add(wave);
    const light = new THREE.PointLight(0xffc080, 0, 18, 1.6);
    scene.add(light);
    const b = { points, wave, light, vel: new Float32Array(PARTS * 3), t: -1 };
    burstPool.push(b);
    return b;
  }
  // build the whole pool NOW: lazily adding the first burst's light mid-game
  // changes the scene's light count and forces a full shader recompile hitch
  for (let i = 0; i < BURSTS; i++) makeBurst();
  function updateBursts(dt) {
    for (const b of burstPool) {
      if (b.t < 0) continue;
      b.t += dt;
      const k = b.t / BOOM_LIFE;
      if (k >= 1) {
        b.t = -1;
        b.points.visible = b.wave.visible = false;
        b.light.intensity = 0;
        continue;
      }
      const pos = b.points.geometry.attributes.position.array;
      const drag = Math.exp(-2.2 * dt);
      for (let i = 0; i < PARTS; i++) {
        b.vel[i * 3] *= drag;
        b.vel[i * 3 + 1] = b.vel[i * 3 + 1] * drag - 22 * dt;
        b.vel[i * 3 + 2] *= drag;
        pos[i * 3] += b.vel[i * 3] * dt;
        pos[i * 3 + 1] += b.vel[i * 3 + 1] * dt;
        pos[i * 3 + 2] += b.vel[i * 3 + 2] * dt;
        if (pos[i * 3 + 1] < 0.04) { pos[i * 3 + 1] = 0.04; b.vel[i * 3 + 1] *= -0.35; } // embers bounce
      }
      b.points.geometry.attributes.position.needsUpdate = true;
      b.points.material.opacity = Math.pow(1 - k, 1.35);
      const grow = 1 - (1 - k) * (1 - k);
      b.wave.scale.setScalar(0.6 + 5.4 * grow);
      b.wave.material.opacity = 0.85 * (1 - k);
      b.light.intensity = 70 * Math.pow(1 - k, 3);
    }
  }

  // impact rings: camera-facing, expanding, fading. The pool is HARD-CAPPED:
  // a mega-collapse emits hundreds of hits per tick, and an unbounded pool
  // once hit 4000 draw calls and a 600ms frame. Excess hits just don't ring.
  const RING_MAX = 28;
  const ringGeo = new THREE.RingGeometry(0.85, 1, 40);
  const ringPool = [];
  let ringsInUse = 0;
  const ring = () => {
    if (ringsInUse < ringPool.length) return ringPool[ringsInUse++];
    if (ringPool.length >= RING_MAX) return null;
    const mat = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, depthWrite: false });
    const m = new THREE.Mesh(ringGeo, mat);
    scene.add(m);
    ringPool.push(m);
    ringsInUse++;
    return m;
  };

  const tmpColor = new THREE.Color();
  let lastT = performance.now();

  // per-stage render timing: sums/maxes since the last perfFlush(), plus the
  // raw stage times of the most recent frame (worst-frame attribution in the
  // HUD). Timed as segments, not per-body — 3k bodies × performance.now()
  // would cost more than the work being measured.
  const PERF_KEYS = ["players", "tiles", "crates", "zombies", "fx", "draw"];
  let perfSum = {}, perfMax = {};
  const perfLast = {};
  const perfZero = () => { for (const k of PERF_KEYS) { perfSum[k] = 0; perfMax[k] = 0; } };
  perfZero();
  let segT = 0;
  const seg = k => {
    const t = performance.now(), ms = t - segT;
    perfSum[k] += ms;
    if (ms > perfMax[k]) perfMax[k] = ms;
    perfLast[k] = ms;
    segT = t;
  };

  function render(bodies, game, highlightSlot = -1, hits = []) {
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0, (now - lastT) / 1000)); // animation time, hitch-clamped
    lastT = now;
    const drops = game ? dropTicks(game.round) : null;
    const inst = bodies.length > OBS_BASE ? crateMesh(Math.min(bodies.length, NPC_BASE) - OBS_BASE) : null;
    segT = performance.now();

    const nPlayers = Math.min(bodies.length, NUM_PLAYERS);
    const rig = chars.ready;      // characters being driven (may still warm up)
    const standin = !chars.live;  // pills still on screen
    const cm = nPlayers ? crowdMesh(bodies[0]) : null;
    if (rig && !charColorsSeeded) {
      charColorsSeeded = true;
      for (let i = 0; i < CROWD_CAP; i++) chars.setColor(i, charColor(i));
    }
    if (rig) driver.begin(dt, camera.position);
    for (let bi = 0; bi < nPlayers; bi++) {
      const b = bodies[bi];
      if (b.y < -20) {
        if (rig) driver.hide(bi);
        if (standin) cm.setMatrixAt(bi, ZERO);
      } else {
        if (rig) driver.move(bi, b.x, b.y, b.z, b.hy); // yaw follows movement
        if (standin) {
          tmpQuat.set(b.qx, b.qy, b.qz, b.qs);
          tmpPos.set(b.x, b.y, b.z);
          tmpScale.set(1, 1, 1);
          cm.setMatrixAt(bi, tmpMat.compose(tmpPos, tmpQuat, tmpScale));
        }
      }
    }
    seg("players");

    const nTiles = Math.min(bodies.length, OBS_BASE);
    for (let bi = NUM_PLAYERS; bi < nTiles; bi++) {
      const b = bodies[bi];
      const m = mesh(bi);
      if (b.y < -20) { m.visible = false; continue; }
      m.visible = true;
      m.position.set(b.x, b.y, b.z);
      m.quaternion.set(b.qx, b.qy, b.qz, b.qs);
      // tiles render a hair under true size: the gaps draw the grid, which
      // is gameplay information — it shows where the floor will separate
      m.scale.set(b.hx * 0.97, b.hy, b.hz * 0.97);

      if (drops) {
        const t = bi - NUM_PLAYERS; // tile index (bi - 4 was a 4-player-era fossil: glow lit the wrong tiles)
        const until = drops[t] > 0 && game.phase === 0 ? drops[t] - game.roundTick : Infinity;
        if (b.y < -1.2) {
          materials[bi].color.copy(FALLING);
        } else if (until > 0 && until <= 90) {
          // the warm wavefront: steady amber ramp + faint slow shimmer
          const k = (1 - until / 90) * (0.85 + 0.15 * Math.sin(game.roundTick * 0.15));
          materials[bi].color.copy(SLATE).lerp(AMBER, k);
        } else {
          materials[bi].color.copy(SLATE);
        }
      }
    }
    seg("tiles");

    const nCrates = Math.min(bodies.length, NPC_BASE);
    for (let bi = OBS_BASE; bi < nCrates; bi++) {
      const b = bodies[bi];
      const k = bi - OBS_BASE;
      if (b.y < -20) {
        inst.setMatrixAt(k, ZERO);
      } else {
        tmpQuat.set(b.qx, b.qy, b.qz, b.qs);
        tmpPos.set(b.x, b.y, b.z);
        tmpScale.set(b.hx, b.hy, b.hz);
        inst.setMatrixAt(k, tmpMat.compose(tmpPos, tmpQuat, tmpScale));
      }
    }
    if (inst) inst.instanceMatrix.needsUpdate = true;
    seg("crates");

    // zombies live in the SAME crowd, from instance NUM_PLAYERS up — their
    // height (2x a player's) rides in on b.hy, their yaw follows movement
    const nNpc = Math.min(bodies.length, NPC_BASE + MAX_NPC);
    for (let bi = NPC_BASE; bi < nNpc; bi++) {
      const b = bodies[bi];
      const i = NUM_PLAYERS + (bi - NPC_BASE);
      if (b.y < -20) {
        if (rig) driver.hide(i);
        if (standin && cm) cm.setMatrixAt(i, ZERO);
      } else {
        if (rig) driver.move(i, b.x, b.y, b.z, b.hy);
        if (standin && cm) {
          const s = b.hy / standinHalfH;
          tmpQuat.set(b.qx, b.qy, b.qz, b.qs);
          tmpPos.set(b.x, b.y, b.z);
          tmpScale.set(s, s, s);
          cm.setMatrixAt(i, tmpMat.compose(tmpPos, tmpQuat, tmpScale));
        }
      }
    }
    if (rig) driver.commit();
    if (cm) {
      cm.visible = !chars.live;
      if (standin) cm.instanceMatrix.needsUpdate = true;
    }
    seg("zombies");

    if (highlightSlot >= 0) {
      youMarkers(highlightSlot);
      const me = bodies[highlightSlot];
      const alive = me && me.y > -20;
      youRing.visible = youDiamond.visible = alive;
      if (alive) {
        markerT += 1 / 60;
        youRing.position.set(me.x, me.y - me.hy + 0.04, me.z);
        youDiamond.position.set(me.x, me.y + me.hy + 0.85 + 0.12 * Math.sin(markerT * 3), me.z);
        youDiamond.rotation.y = markerT * 1.5;
      }
    }

    ringsInUse = 0;
    for (const h of hits) {
      const m = ring();
      if (!m) break;
      const slot = h.a < 4 ? h.a : h.b < 4 ? h.b : -1;
      tmpColor.set(slot >= 0 ? `rgb(${PLAYER_COLORS[slot]})` : "rgb(255,210,150)");
      m.material.color.copy(tmpColor);
      m.material.opacity = 0.9 * (1 - h.age);
      m.position.set(h.x, h.y, h.z);
      m.quaternion.copy(camera.quaternion); // billboard
      const r = 0.3 + h.age * (0.8 + Math.min(2.2, h.speed * 0.18));
      m.scale.setScalar(r);
      m.visible = true;
    }
    for (let i = ringsInUse; i < ringPool.length; i++) ringPool[i].visible = false;

    updateBursts(dt);
    updateSwirls(dt, bodies, game);
    updateCamera(dt, highlightSlot >= 0 ? bodies[highlightSlot] : null);
    seg("fx"); // markers + rings + bursts + swirls + camera
    renderer.render(scene, camera);
    seg("draw"); // CPU-side scene walk + draw submission (GPU time not included)
  }

  /** Detonate a visual burst at a sim BOOM event. */
  render.boom = ({ x, y, z, player, power = 1 }) => {
    const b = burstPool.find(q => q.t < 0) ?? (burstPool.length < BURSTS ? makeBurst() : burstPool[0]);
    b.t = 0;
    const pos = b.points.geometry.attributes.position.array;
    const col = b.points.geometry.attributes.color.array;
    const slot = player < 4 ? PLAYER_COLORS[player] : [255, 200, 130];
    for (let i = 0; i < PARTS; i++) {
      pos[i * 3] = x; pos[i * 3 + 1] = y + 0.3; pos[i * 3 + 2] = z;
      // random direction, biased up; speed 3..15 — ground zero erupts
      const th = Math.random() * Math.PI * 2;
      const up = Math.random() * 0.9 + 0.25;
      const hr = Math.sqrt(Math.max(0, 1 - up * up));
      const sp = (3 + Math.random() * 12) * (0.55 + 0.9 * power);
      b.vel[i * 3] = Math.cos(th) * hr * sp;
      b.vel[i * 3 + 1] = up * sp;
      b.vel[i * 3 + 2] = Math.sin(th) * hr * sp;
      const roll = Math.random();
      if (roll < 0.4) { col[i * 3] = 1; col[i * 3 + 1] = 0.96; col[i * 3 + 2] = 0.82; }        // white-hot
      else if (roll < 0.75) { col[i * 3] = 1; col[i * 3 + 1] = 0.55; col[i * 3 + 2] = 0.15; }  // fire
      else { col[i * 3] = slot[0] / 255; col[i * 3 + 1] = slot[1] / 255; col[i * 3 + 2] = slot[2] / 255; }
    }
    b.points.geometry.attributes.position.needsUpdate = true;
    b.points.geometry.attributes.color.needsUpdate = true;
    b.points.visible = true;
    b.wave.position.set(x, 0.06, z);
    b.wave.scale.setScalar(0.6 + 0.5 * power);
    b.wave.material.color.setRGB(slot[0] / 255, slot[1] / 255, slot[2] / 255);
    b.wave.visible = true;
    b.light.position.set(x, y + 1.2, z);
  };

  // GPU-side stats for the perf overlay (calls/tris include the shadow pass)
  render.info = () => ({
    dpr: renderer.getPixelRatio(),
    calls: renderer.info.render.calls,
    tris: renderer.info.render.triangles,
    poses: chars.poses, // mixer scrubs last frame (0 while the pill standin shows)
  });
  /** Drain per-stage timing sums/maxes accumulated since the last call. */
  render.perfFlush = () => {
    const out = { sum: perfSum, max: perfMax };
    perfSum = {}; perfMax = {};
    perfZero();
    return out;
  };
  /** Stage times (ms) of the most recent frame — worst-frame attribution. */
  render.lastFrame = () => perfLast;
  // fullscreen: track the window and re-frame the arena
  render.resize = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    fit(followPos, followR);
  };
  return render;
}
