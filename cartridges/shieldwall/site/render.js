// SHIELDWALL renderer. Three.js (vendored in cartridges/common, MIT) on
// WebGL. Simplified graphics on purpose: one instanced ANIMATED character
// crowd for a thousand soldiers (the common crowd capability — the mml-io/
// 3d-web-experience instancing mechanism), no shadow pass, pooled FX. The
// old pill crowd remains as the standin while the rig loads. State decoders
// live in state.js (three-free, shared with the session worker) and are
// re-exported here.

import * as THREE from "../../common/three.module.js";
import { createCrowd, createCrowdDriver } from "../../common/crowd.js";
import { NUM_PLAYERS, TEAM_SIZE, teamOf, TEAM_CSS } from "./state.js";
export * from "./state.js";

// team palettes: crimson ranks and azure ranks, with per-soldier variation
// so the crowd reads as people, not paint
function soldierColor(i) {
  const t = teamOf(i);
  const k = (Math.imul(i + 7, 2654435761) >>> 24) / 255;
  const c = new THREE.Color();
  c.setHSL(t === 0 ? 0.995 + 0.03 * k : 0.58 + 0.04 * k, 0.55 + 0.2 * k, 0.5 + 0.12 * k);
  return c;
}

/** Create a renderer bound to a canvas. Returns render(bodies, game, slot, fx). */
export function createRenderer(canvas, opts = {}) {
  const W = canvas.clientWidth || canvas.width, H = canvas.clientHeight || canvas.height;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  const dprCap = opts.dpr ?? (Number(new URLSearchParams(location.search).get("dpr")) || 2);
  renderer.setPixelRatio(Math.min(devicePixelRatio ?? 1, dprCap));
  renderer.setSize(W, H, false);
  // no shadow pass at all: a thousand soldiers, simplified graphics

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0a0d10);
  // the whole-field camera sits ~260m out: fog starts beyond it so the wide
  // view reads clearly and only the void past the field edges fades
  scene.fog = new THREE.Fog(0x0a0d10, 280, 560);

  const camera = new THREE.PerspectiveCamera(38, W / H, 0.1, 500);
  camera.position.set(...(opts.camPos ?? [40, 55, 80]));
  const lookAt = new THREE.Vector3(0, -2, 0);
  const viewDir = camera.position.clone().sub(lookAt).normalize();
  const FIT_R = opts.fitRadius ?? 86;
  const FOLLOW_R = opts.followRadius ?? 14;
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
  // scroll wheel zooms: a multiplier on the fit radius, so it works both
  // following your soldier (get in their face) and on the whole-field view
  let zoom = 1;
  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    const d = e.deltaY * (e.deltaMode === 1 ? 33 : 1); // lines -> pixels
    zoom = Math.min(2.5, Math.max(0.25, zoom * Math.exp(d * 0.0012)));
  }, { passive: false });
  const followTarget = new THREE.Vector3();
  function updateCamera(dt, me) {
    const alive = me && me.y > -20;
    if (alive) followTarget.set(me.x, Math.max(-1, me.y) - 1, me.z);
    else followTarget.set(0, -2, 0);
    const k = 1 - Math.exp(-dt / 0.35);
    followPos.lerp(followTarget, k);
    followR += ((alive ? FOLLOW_R : FIT_R) * zoom - followR) * k;
    fit(followPos, followR);
  }

  scene.add(new THREE.AmbientLight(0x8ea0b8, 0.9));
  scene.add(new THREE.HemisphereLight(0x33414f, 0x0a0d10, 0.55));
  const sun = new THREE.DirectionalLight(0xfff2dd, 1.0);
  sun.position.set(30, 60, 20);
  scene.add(sun);

  // per-stage render timing (same contract the perf panel expects)
  const PERF_KEYS = ["players", "props", "fx", "draw"];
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

  // the armies: 1000 instanced ANIMATED characters — one merged low-poly
  // skinned mesh, one draw call, per-instance bone rows in a data texture
  // (common/crowd.js). Until the rig is live, the old pill crowd stands in.
  const chars = createCrowd(scene, NUM_PLAYERS);
  const driver = createCrowdDriver(chars, NUM_PLAYERS);
  const crowd = new THREE.InstancedMesh(
    new THREE.CapsuleGeometry(0.55, 2 * (0.9 - 0.55), 5, 12),
    new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.08 }),
    NUM_PLAYERS
  );
  crowd.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const baseColors = [];
  for (let i = 0; i < NUM_PLAYERS; i++) {
    baseColors.push(soldierColor(i));
    crowd.setColorAt(i, baseColors[i]);
  }
  crowd.instanceColor.needsUpdate = true;
  scene.add(crowd);
  const lastHp = new Array(NUM_PLAYERS).fill(-1);
  const tmpColor = new THREE.Color();

  let charColorsSeeded = false;

  // the field: drawn from the slab body, plus rank lines so movement reads
  let field = null;
  function fieldMesh(b) {
    if (field) return field;
    field = new THREE.Mesh(
      new THREE.BoxGeometry(2 * b.hx, 2 * b.hy, 2 * b.hz),
      new THREE.MeshStandardMaterial({ color: 0x2b333d, roughness: 0.9, metalness: 0.02 })
    );
    field.position.set(b.x, b.y, b.z);
    scene.add(field);
    const grid = new THREE.GridHelper(2 * b.hx, 28, 0x39434f, 0x232b34);
    grid.position.y = b.y + b.hy + 0.02;
    grid.scale.z = b.hz / b.hx;
    scene.add(grid);
    // the center line: where the walls meet
    const mid = new THREE.Mesh(
      new THREE.PlaneGeometry(2 * b.hx, 0.5),
      new THREE.MeshBasicMaterial({ color: 0x4a3f2a, transparent: true, opacity: 0.5 })
    );
    mid.rotation.x = -Math.PI / 2;
    mid.position.y = b.y + b.hy + 0.03;
    scene.add(mid);
    return field;
  }

  // the ziggurats: every crate is one instance of a unit box scaled by its
  // half-extents — one draw call whatever the room's obs config says
  let props = null;
  const propsMesh = count => {
    if (props) return props;
    props = new THREE.InstancedMesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.05 }),
      count
    );
    props.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const c = new THREE.Color();
    for (let k = 0; k < count; k++) {
      const h = (Math.imul(k + 40, 2654435761) >>> 24) / 255;
      props.setColorAt(k, c.setHSL(0.07 + 0.04 * h, 0.28, 0.30 + 0.14 * h));
    }
    props.instanceColor.needsUpdate = true;
    scene.add(props);
    return props;
  };

  // sword streaks: pooled additive slashes, oriented by the swing direction
  const STREAKS = 64, STREAK_LIFE = 8; // ticks
  const streakPool = [];
  const streakGeo = new THREE.PlaneGeometry(1.9, 0.55);
  for (let i = 0; i < STREAKS; i++) {
    const m = new THREE.Mesh(streakGeo, new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    m.rotation.x = -Math.PI / 2;
    m.visible = false;
    scene.add(m);
    streakPool.push(m);
  }

  // hit rings: camera-facing, expanding, fading (pooled, hard-capped)
  const RING_MAX = 28;
  const ringGeo = new THREE.RingGeometry(0.85, 1, 32);
  const ringPool = [];
  let ringsInUse = 0;
  const ring = () => {
    if (ringsInUse < ringPool.length) return ringPool[ringsInUse++];
    if (ringPool.length >= RING_MAX) return null;
    const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, depthWrite: false }));
    scene.add(m);
    ringPool.push(m);
    ringsInUse++;
    return m;
  };

  // "you are here": ring + bobbing diamond in your team color
  let youRing = null, youDiamond = null;
  function youMarkers(slot) {
    if (youRing) return;
    const color = new THREE.Color(TEAM_CSS[teamOf(slot)]);
    youRing = new THREE.Mesh(
      new THREE.RingGeometry(1.15, 1.45, 48),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide })
    );
    youRing.rotation.x = -Math.PI / 2;
    scene.add(youRing);
    youDiamond = new THREE.Mesh(new THREE.OctahedronGeometry(0.32), new THREE.MeshBasicMaterial({ color }));
    scene.add(youDiamond);
  }
  let markerT = 0;

  const tmpMat = new THREE.Matrix4();
  const tmpQuat = new THREE.Quaternion();
  const tmpPos = new THREE.Vector3();
  const tmpScale = new THREE.Vector3(1, 1, 1);
  const tmpScaleP = new THREE.Vector3(); // per-crate half-extent scaling
  const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
  let lastT = performance.now();


  /** fx: {swings:[{x,z,fx,fz,team,age}], hits:[{x,y,z,victim,age}]} with age 0..1 */
  function render(bodies, game, highlightSlot = -1, fx = { swings: [], hits: [] }) {
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0, (now - lastT) / 1000));
    lastT = now;
    segT = performance.now();

    const n = Math.min(bodies.length, NUM_PLAYERS);
    const rig = chars.ready;           // characters being driven (may still warm up)
    const standin = !chars.live;       // capsules still on screen
    if (rig && !charColorsSeeded) { charColorsSeeded = true; lastHp.fill(-1); }
    if (rig) driver.begin(dt, camera.position);
    for (let i = 0; i < n; i++) {
      const b = bodies[i];
      if (b.y < -20) {
        if (rig) driver.hide(i);
        if (standin) crowd.setMatrixAt(i, ZERO);
      } else {
        if (rig) {
          // sim facing (forward = cos f, sin f over x,z) → model yaw (forward +z)
          const f = game ? game.facing[i] : 0;
          driver.move(i, b.x, b.y, b.z, b.hy, Math.atan2(Math.cos(f), Math.sin(f)));
        }
        if (standin) {
          tmpQuat.set(b.qx, b.qy, b.qz, b.qs);
          tmpPos.set(b.x, b.y, b.z);
          crowd.setMatrixAt(i, tmpMat.compose(tmpPos, tmpQuat, tmpScale));
        }
      }
      const hp = game ? game.hp[i] : 3;
      if (hp !== lastHp[i]) {
        lastHp[i] = hp;
        tmpColor.copy(baseColors[i]).multiplyScalar(hp >= 3 ? 1 : hp === 2 ? 0.72 : 0.45);
        if (rig) driver.setColor(i, tmpColor);
        if (standin) { crowd.setColorAt(i, tmpColor); crowd.instanceColor.needsUpdate = true; }
      }
    }
    if (rig) driver.commit();
    crowd.visible = !chars.live;
    if (standin) crowd.instanceMatrix.needsUpdate = true;
    seg("players");

    if (bodies.length > NUM_PLAYERS) fieldMesh(bodies[bodies.length - 1]);
    const crateCount = Math.max(0, bodies.length - NUM_PLAYERS - 1);
    if (crateCount > 0) {
      const pm = propsMesh(crateCount);
      for (let k = 0; k < crateCount; k++) {
        const b = bodies[NUM_PLAYERS + k];
        if (b.y < -12) {
          pm.setMatrixAt(k, ZERO);
        } else {
          tmpQuat.set(b.qx, b.qy, b.qz, b.qs);
          tmpPos.set(b.x, b.y, b.z);
          tmpScaleP.set(b.hx, b.hy, b.hz);
          pm.setMatrixAt(k, tmpMat.compose(tmpPos, tmpQuat, tmpScaleP));
        }
      }
      pm.instanceMatrix.needsUpdate = true;
    }
    seg("props");

    // sword streaks
    let sUsed = 0;
    for (const s of fx.swings) {
      if (sUsed >= STREAKS) break;
      const m = streakPool[sUsed++];
      m.visible = true;
      m.material.opacity = 0.75 * (1 - s.age);
      m.material.color.set(s.team === 0 ? 0xffb0a6 : 0xa6c8ff);
      m.position.set(s.x + s.fx * (0.9 + s.age * 1.1), 1.05, s.z + s.fz * (0.9 + s.age * 1.1));
      m.rotation.z = -Math.atan2(s.fz, s.fx);
    }
    for (let i = sUsed; i < STREAKS; i++) streakPool[i].visible = false;

    // hit rings
    ringsInUse = 0;
    for (const h of fx.hits) {
      const m = ring();
      if (!m) break;
      m.material.color.set(TEAM_CSS[teamOf(h.victim)]);
      m.material.opacity = 0.85 * (1 - h.age);
      m.position.set(h.x, h.y, h.z);
      m.quaternion.copy(camera.quaternion);
      m.scale.setScalar(0.4 + h.age * 1.6);
      m.visible = true;
    }
    for (let i = ringsInUse; i < ringPool.length; i++) ringPool[i].visible = false;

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
    updateCamera(dt, highlightSlot >= 0 ? bodies[highlightSlot] : null);
    seg("fx");

    renderer.render(scene, camera);
    seg("draw");
  }

  render.info = () => ({
    dpr: renderer.getPixelRatio(),
    calls: renderer.info.render.calls,
    tris: renderer.info.render.triangles,
    poses: chars.poses, // mixer scrubs last frame (0 while the pill standin shows)
  });
  render.perfFlush = () => {
    const out = { sum: perfSum, max: perfMax };
    perfSum = {}; perfMax = {};
    perfZero();
    return out;
  };
  render.lastFrame = () => perfLast;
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
