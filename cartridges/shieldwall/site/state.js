// SHIELDWALL state decoders + scale — three.js-free so the session worker
// (js/session-worker.js) can import them too. This file owns the shieldwall
// state layout (see cartridge.c); render.js re-exports everything here.

// scale is ROOM CONFIG, not a compile-time constant: the welcome's player
// count (the cartridge's post-config input_len) drives everything. Call
// setScale(n) before createRenderer. Defaults mirror the cartridge maximum.
export let NUM_PLAYERS = 2000;
export let TEAM_SIZE = NUM_PLAYERS / 2;
export function setScale(players) {
  NUM_PLAYERS = players;
  TEAM_SIZE = players / 2;
  SLOT_NAMES = makeNames();
}
// body layout beyond the soldiers is DERIVED from the state, not mirrored:
// bodies = [0..playerCount) soldiers, [playerCount..n-1) crates, n-1 field
// (crate count is room config — obs=N — so no constant can be trusted)

export const EVENT_HIT = 1;
export const EVENT_DEATH = 2;
export const EVENT_ROUND_END = 3;
export const EVENT_SWING = 5;

export const TEAM_NAMES = ["RED", "BLUE"];
export const TEAM_CSS = ["#ff6b5e", "#6ba8ff"];
export const teamOf = i => (i < TEAM_SIZE ? 0 : 1);
const makeNames = () => Array.from({ length: NUM_PLAYERS }, (_, i) =>
  i < TEAM_SIZE ? `R${i + 1}` : `B${i - TEAM_SIZE + 1}`);
export let SLOT_NAMES = makeNames();

/** Bodies: u32 tick, u32 n, then 10 f32 per body. POOLED — consume in-frame.
 *  `replica` is anything with stateView() returning a DataView. */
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

/** Game block: 28-byte header + 4 bytes per soldier. POOLED. */
const gamePool = { phase: 0, roundTick: 0, round: 0, lastWinner: 0xff,
                   kills: [0, 0], playerCount: 0, alive: [], present: [], hp: [], facing: [] };
export function parseGame(replica) {
  const dv = replica.stateView();
  const g = 8 + dv.getUint32(4, true) * 40;
  const gp = gamePool;
  gp.phase = dv.getUint32(g, true);
  gp.roundTick = dv.getUint32(g + 4, true);
  gp.round = dv.getUint32(g + 8, true);
  gp.lastWinner = dv.getUint32(g + 12, true);
  gp.kills[0] = dv.getUint32(g + 16, true);
  gp.kills[1] = dv.getUint32(g + 20, true);
  const n = dv.getUint32(g + 24, true);
  gp.playerCount = n;
  for (const k of ["alive", "present", "hp", "facing"]) gp[k].length = n;
  for (let i = 0; i < n; i++) {
    const q = g + 28 + i * 4;
    gp.alive[i] = dv.getUint8(q);
    gp.present[i] = dv.getUint8(q + 1);
    gp.hp[i] = dv.getUint8(q + 2);
    gp.facing[i] = dv.getUint8(q + 3) * (Math.PI * 2 / 256);
  }
  return gp;
}

/** Divergence filter for PredictedSession: dead/vacant soldiers can't matter. */
export function fillAliveMask(replica, mask) {
  const dv = replica.stateView();
  const g = 8 + dv.getUint32(4, true) * 40;
  const n = dv.getUint32(g + 24, true);
  for (let i = 0; i < n && i < mask.length; i++) {
    const q = g + 28 + i * 4;
    mask[i] = dv.getUint8(q) & dv.getUint8(q + 1);
  }
}

/** Decode a tick's event list (array of Uint8Array). */
export function parseEvents(events) {
  const out = [];
  for (const ev of events) {
    const dv = new DataView(ev.buffer, ev.byteOffset, ev.byteLength);
    if (ev[0] === EVENT_HIT) {
      out.push({ kind: "hit", victim: dv.getUint16(2, true),
                 x: dv.getFloat32(4, true), y: dv.getFloat32(8, true), z: dv.getFloat32(12, true) });
    } else if (ev[0] === EVENT_DEATH) {
      out.push({ kind: "death", victim: dv.getUint16(2, true), attacker: dv.getUint16(4, true) });
    } else if (ev[0] === EVENT_ROUND_END) {
      out.push({ kind: "roundEnd", winner: ev[1], kills: [dv.getUint32(4, true), dv.getUint32(8, true)] });
    } else if (ev[0] === EVENT_SWING) {
      out.push({ kind: "swing", team: ev[1], attacker: dv.getUint16(2, true),
                 x: dv.getFloat32(4, true), z: dv.getFloat32(8, true),
                 fx: dv.getFloat32(12, true), fz: dv.getFloat32(16, true) });
    }
  }
  return out;
}
