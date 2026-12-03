// Software-projected 3D box renderer for the Box3D cartridge's state layout —
// shared by the local demo (web/box3d.html) and the online demo
// (web/box3d-online.html). Self-contained: canvas 2D, painter-sorted,
// flat-shaded, no libraries.
//
// Cartridge state layout: u32 tick, u32 nBodies, then per body 10 f32:
// pos.xyz, quat.xyzs, half-extents.xyz
//
// Cartridge HIT event payload (kind 1, 21 bytes): u8 kind, u16 bodyA, u16 bodyB,
// f32 point.xyz, f32 approachSpeed.

export const EVENT_HIT = 1;

/** Decode a tick's event list (Uint8Array[]) into hit records. */
export function parseHitEvents(events) {
  const hits = [];
  for (const ev of events) {
    if (ev[0] !== EVENT_HIT) continue;
    const dv = new DataView(ev.buffer, ev.byteOffset, ev.byteLength);
    hits.push({
      a: dv.getUint16(1, true), b: dv.getUint16(3, true),
      x: dv.getFloat32(5, true), y: dv.getFloat32(9, true), z: dv.getFloat32(13, true),
      speed: dv.getFloat32(17, true),
    });
  }
  return hits;
}

export function parseBodies(replica) {
  const dv = replica.stateView();
  const n = dv.getUint32(4, true);
  const bodies = [];
  for (let i = 0; i < n; i++) {
    const o = 8 + i * 40;
    bodies.push({
      x: dv.getFloat32(o, true),     y: dv.getFloat32(o + 4, true),  z: dv.getFloat32(o + 8, true),
      qx: dv.getFloat32(o + 12, true), qy: dv.getFloat32(o + 16, true),
      qz: dv.getFloat32(o + 20, true), qs: dv.getFloat32(o + 24, true),
      hx: dv.getFloat32(o + 28, true), hy: dv.getFloat32(o + 32, true), hz: dv.getFloat32(o + 36, true),
    });
  }
  return bodies;
}

const PLAYER_COLORS = [[111, 209, 138], [142, 199, 255], [216, 167, 255], [255, 215, 111]];

const CUBE_CORNERS = [];
for (let ix = -1; ix <= 1; ix += 2)
  for (let iy = -1; iy <= 1; iy += 2)
    for (let iz = -1; iz <= 1; iz += 2)
      CUBE_CORNERS.push([ix, iy, iz]);
const FACES = [
  { idx: [0, 1, 3, 2], n: [-1, 0, 0] }, { idx: [4, 6, 7, 5], n: [1, 0, 0] },
  { idx: [0, 4, 5, 1], n: [0, -1, 0] }, { idx: [2, 3, 7, 6], n: [0, 1, 0] },
  { idx: [0, 2, 6, 4], n: [0, 0, -1] }, { idx: [1, 5, 7, 3], n: [0, 0, 1] },
];

function normalize(v) {
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
}

function quatMat(qx, qy, qz, qs) {
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, yy = qy * y2, zz = qz * z2;
  const xy = qx * y2, xz = qx * z2, yz = qy * z2;
  const sx = qs * x2, sy = qs * y2, sz = qs * z2;
  return [1 - (yy + zz), xy - sz, xz + sy, xy + sz, 1 - (xx + zz), yz - sx, xz - sy, yz + sx, 1 - (xx + yy)];
}

/**
 * Create a renderer bound to a canvas.
 * opts: camPos, lookAt, focal, light, hiddenBodies (indices not drawn, e.g.
 * camera-side walls), staticRange [from, to) drawn as background layer.
 */
export function createRenderer(canvas, opts = {}) {
  const camPos = opts.camPos ?? [30, 25, 38];
  const lookAt = opts.lookAt ?? [0, 2.5, 0];
  const FOCAL = opts.focal ?? 520;
  const LIGHT = normalize(opts.light ?? [0.5, 0.8, 0.35]);
  const hidden = new Set(opts.hiddenBodies ?? [6, 8]);
  const [staticFrom, staticTo] = opts.staticRange ?? [4, 9];

  const fwd = normalize([lookAt[0] - camPos[0], lookAt[1] - camPos[1], lookAt[2] - camPos[2]]);
  const right = normalize([-fwd[2], 0, fwd[0]]);
  const up = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0],
  ];
  const ctx = canvas.getContext("2d");

  // hits: [{x, y, z, a, b, speed, age}] with age 0 (fresh) → 1 (gone);
  // drawn as expanding rings at the impact point, colored by the player
  // involved (warm white for object-object hits)
  return function render(bodies, highlightSlot = -1, hits = []) {
    ctx.fillStyle = "#0a0d10";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const cx = canvas.width / 2, cy = canvas.height / 2;
    // painter's algorithm fails on the huge ground face, so statics are a
    // background layer and only dynamics get depth-sorted
    const staticFaces = [], dynFaces = [];

    bodies.forEach((b, bi) => {
      if (hidden.has(bi)) return;
      const isStatic = bi >= staticFrom && bi < staticTo;
      const faces = isStatic ? staticFaces : dynFaces;
      const m = quatMat(b.qx, b.qy, b.qz, b.qs);
      const pts = CUBE_CORNERS.map(c => {
        const lx = c[0] * b.hx, ly = c[1] * b.hy, lz = c[2] * b.hz;
        return [
          b.x + m[0] * lx + m[1] * ly + m[2] * lz,
          b.y + m[3] * lx + m[4] * ly + m[5] * lz,
          b.z + m[6] * lx + m[7] * ly + m[8] * lz,
        ];
      });
      const proj = pts.map(p => {
        const dx = p[0] - camPos[0], dy = p[1] - camPos[1], dz = p[2] - camPos[2];
        const vx = dx * right[0] + dy * right[1] + dz * right[2];
        const vy = dx * up[0] + dy * up[1] + dz * up[2];
        const vz = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
        return [cx + FOCAL * vx / vz, cy - FOCAL * vy / vz, vz];
      });
      const isPlayer = bi < 4;
      const isMeteor = bi === bodies.length - 1;
      const base = isPlayer ? PLAYER_COLORS[bi]
                 : isStatic ? [56, 66, 78]
                 : isMeteor ? [214, 84, 72]
                 : [176, 148, 116];
      for (const f of FACES) {
        const nx = m[0] * f.n[0] + m[1] * f.n[1] + m[2] * f.n[2];
        const ny = m[3] * f.n[0] + m[4] * f.n[1] + m[5] * f.n[2];
        const nz = m[6] * f.n[0] + m[7] * f.n[1] + m[8] * f.n[2];
        const c0 = pts[f.idx[0]], c2 = pts[f.idx[2]];
        const toCam = [camPos[0] - (c0[0] + c2[0]) / 2, camPos[1] - (c0[1] + c2[1]) / 2, camPos[2] - (c0[2] + c2[2]) / 2];
        if (nx * toCam[0] + ny * toCam[1] + nz * toCam[2] <= 0) continue;
        const p = f.idx.map(i => proj[i]);
        if (p.some(q => q[2] < 0.5)) continue;
        const depth = (p[0][2] + p[1][2] + p[2][2] + p[3][2]) / 4;
        const lum = 0.45 + 0.55 * Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
        const glow = bi === highlightSlot ? 1.25 : 1;
        faces.push({
          depth, p,
          fill: `rgb(${Math.min(255, base[0] * lum * glow) | 0},${Math.min(255, base[1] * lum * glow) | 0},${Math.min(255, base[2] * lum * glow) | 0})`,
        });
      }
    });

    for (const layer of [staticFaces, dynFaces]) {
      layer.sort((a, b) => b.depth - a.depth);
      for (const f of layer) {
        ctx.fillStyle = f.fill;
        ctx.beginPath();
        ctx.moveTo(f.p[0][0], f.p[0][1]);
        for (let i = 1; i < 4; i++) ctx.lineTo(f.p[i][0], f.p[i][1]);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = "rgba(10,13,16,0.35)";
        ctx.stroke();
      }
    }

    for (const h of hits) {
      const dx = h.x - camPos[0], dy = h.y - camPos[1], dz = h.z - camPos[2];
      const vx = dx * right[0] + dy * right[1] + dz * right[2];
      const vy = dx * up[0] + dy * up[1] + dz * up[2];
      const vz = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
      if (vz < 0.5) continue;
      // ring expands from ~0.3 world units, further with impact speed
      const worldR = 0.3 + h.age * (0.8 + Math.min(2.2, h.speed * 0.18));
      const slot = h.a < 4 ? h.a : h.b < 4 ? h.b : -1;
      const c = slot >= 0 ? PLAYER_COLORS[slot] : [255, 210, 150];
      ctx.strokeStyle = `rgba(${c[0]},${c[1]},${c[2]},${0.9 * (1 - h.age)})`;
      ctx.lineWidth = 1 + 2.5 * (1 - h.age);
      ctx.beginPath();
      ctx.arc(cx + FOCAL * vx / vz, cy - FOCAL * vy / vz, FOCAL * worldR / vz, 0, 2 * Math.PI);
      ctx.stroke();
    }
    ctx.lineWidth = 1;
  };
}
