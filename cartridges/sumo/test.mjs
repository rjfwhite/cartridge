// PILLDRIVER cartridge tests (100-player era). Run from the repo root:
//   node cartridges/sumo/test.mjs
//
// Verifies the game the same way the framework verifies every cartridge:
// two replicas fed identical inputs must stay hash-identical, snapshots
// must restore bit-exactly, and the game must actually play at scale.

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Replica, hex } from "../../js/console.js";

const module = await WebAssembly.compile(readFileSync("cartridges/sumo/site/sumo.wasm"));

const NP = 1000;
const BODIES = NP + 1600 + 500 + 24;
const BLOCK = 28 + NP * 8;

// deterministic brawlers: shove in a per-player pseudo-random direction,
// re-rolled every ~half second, with occasional vortex taps
function frameAt(t) {
  const arr = new Uint8Array(NP);
  for (let p = 0; p < NP; p++) {
    let x = (Math.imul((t >> 5) + 1, 2654435761) + Math.imul(p + 1, 0x9e3779b9)) | 0;
    x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b); x ^= x >>> 16;
    arr[p] = x & 0x1e;
    if ((x & 0xf00) === 0) arr[p] |= 1;
  }
  return arr;
}

function game(sim) {
  const dv = sim.stateView();
  const g = 8 + dv.getUint32(4, true) * 40;
  const alive = [], present = [], scores = [];
  for (let i = 0; i < NP; i++) {
    scores.push(dv.getUint16(g + 28 + i * 8, true));
    alive.push(dv.getUint8(g + 28 + i * 8 + 2));
    present.push(dv.getUint8(g + 28 + i * 8 + 3));
  }
  return {
    round: dv.getUint32(g, true),
    phase: dv.getUint32(g + 4, true),
    roundTick: dv.getUint32(g + 8, true),
    npcAlive: dv.getUint32(g + 20, true),
    playerCount: dv.getUint32(g + 24, true),
    alive, present, scores,
  };
}

const a = await Replica.create(module);
const b = await Replica.create(module);
a.init(42);
b.init(42);
assert.equal(a.inputLen, NP, "input frame is one byte per player");
assert.equal(a.stateLen, 8 + BODIES * 40 + BLOCK, "state layout");
assert.equal(game(a).playerCount, NP);
assert.equal(a.stateHash(), b.stateHash(), "identical after init");

let knockouts = 0, roundEnds = 0;
let snapshot = null, snapshotHash = null;
const snapshotTick = 2000;

const TICKS = 9000; // 150s: multiple rounds of hundred-player carnage
for (let t = 0; t < TICKS; t++) {
  const frame = frameAt(t);
  const na = a.step(frame);
  const nb = b.step(frame);
  assert.equal(a.stateHash(), b.stateHash(), `replicas diverged at tick ${t}`);
  assert.equal(na, nb, `event counts diverged at tick ${t}`);
  for (const ev of a.events(na)) {
    if (ev[0] === 2) knockouts++;
    if (ev[0] === 3) roundEnds++;
  }
  if (t === snapshotTick) {
    snapshot = a.snapshot();
    snapshotHash = a.stateHash();
  }
}

const fin = game(a);
const finalHash = a.stateHash();
console.log(`ticks=${TICKS} knockouts=${knockouts} roundEnds=${roundEnds} rounds=${fin.round}`);
console.log(`max score=${Math.max(...fin.scores)} state=${hex(finalHash)}`);
assert.ok(knockouts >= 50, "hundred-player rounds should be carnage");
assert.ok(roundEnds >= 1, "rounds should end");

// zombies still spawn and hunt at this scale
{
  const c = await Replica.create(module);
  c.init(42);
  for (let t = 0; t < 1800; t++) c.step(new Uint8Array(NP));
  const gz = game(c);
  let horde = 0, m = gz.npcAlive;
  while (m) { horde += m & 1; m >>>= 1; }
  assert.ok(horde >= 3, `horde should ramp (got ${horde})`);
}

// snapshot/restore converges bit-exactly
const d = await Replica.create(module);
d.init(42);
d.restore(snapshot);
assert.equal(d.stateHash(), snapshotHash, "snapshot restores bit-exact");
for (let t = snapshotTick + 1; t < TICKS; t++) d.step(frameAt(t));
assert.equal(d.stateHash(), finalHash, "re-simulation from snapshot converges");

// ---- the vacant bit (input bit7, stamped by the arcade on empty slots) ----

// a sparse room: 3 humans in a 100-slot world. Vacant players must be
// parked (not alive, not zombie bait) and rounds must actually end.
{
  const s = await Replica.create(module);
  s.init(42);
  const frame = t => {
    const f = frameAt(t);
    for (let p = 3; p < NP; p++) f[p] = 0x80;
    return f;
  };
  let roundEnded = 0;
  for (let t = 0; t < 9000 && !roundEnded; t++) {
    const n = s.step(frame(t));
    for (const ev of s.events(n)) if (ev[0] === 3) roundEnded++;
  }
  const gs = game(s);
  assert.equal(gs.present.reduce((a, b) => a + b, 0), 3, "3 present");
  for (let p = 3; p < NP; p++) assert.equal(gs.alive[p], 0, `vacant P${p + 1} must not be alive`);
  assert.ok(roundEnded >= 1, "a 3-player round must end");
  console.log("vacant slots     OK  3-human room plays a real round");
}

// mid-round join: clearing bit7 drops the player in immediately
{
  const s = await Replica.create(module);
  s.init(42);
  const f = new Uint8Array(NP).fill(0x80);
  f[0] = 0; // one human holds the room open
  for (let t = 0; t < 600; t++) s.step(f);
  assert.equal(game(s).alive[7], 0, "slot 7 parked while vacant");
  f[7] = 0; // second human joins mid-round
  for (let t = 0; t < 60; t++) s.step(f);
  const gj = game(s);
  assert.equal(gj.present[7], 1, "slot 7 present after join");
  assert.equal(gj.alive[7], 1, "slot 7 dropped in alive mid-round");
  console.log("mid-round join   OK  vacant->present spawns immediately");
}

// an empty room idles: the round clock freezes, no zombies, no round churn
{
  const s = await Replica.create(module);
  s.init(42);
  const f = new Uint8Array(NP).fill(0x80);
  for (let t = 0; t < 1200; t++) s.step(f);
  const ge = game(s);
  assert.equal(ge.roundTick, 0, "empty room round clock frozen");
  assert.equal(ge.round, 0, "no round churn");
  assert.equal(ge.npcAlive, 0, "no zombies with nobody to hunt");
  console.log("empty room       OK  world idles, no churn");
}

console.log("sumo cartridge tests passed");
