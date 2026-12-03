// SHIELDWALL cartridge tests. Run from the repo root:
//   node cartridges/shieldwall/test.mjs

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Replica, hex } from "../../js/console.js";

const module = await WebAssembly.compile(readFileSync("cartridges/shieldwall/site/shieldwall.wasm"));

const NP = 2000;
const NUM_OBS = 600;
const BODIES = NP + NUM_OBS + 1;

// deterministic warriors: each soldier marches in a re-rolled pseudo-random
// direction with a forward bias toward the enemy, swinging often
function frameAt(t) {
  const arr = new Uint8Array(NP);
  for (let p = 0; p < NP; p++) {
    let x = (Math.imul((t >> 5) + 1, 2654435761) + Math.imul(p + 1, 0x9e3779b9)) | 0;
    x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b); x ^= x >>> 16;
    const toward = p < NP / 2 ? 0x10 : 0x02; // RED marches +z, BLUE -z
    arr[p] = ((x & 0x300) === 0 ? (x & 0x1e) : toward) | ((x & 7) === 0 ? 1 : 0);
  }
  return arr;
}

function game(sim) {
  const dv = sim.stateView();
  const g = 8 + dv.getUint32(4, true) * 40;
  const out = {
    phase: dv.getUint32(g, true),
    roundTick: dv.getUint32(g + 4, true),
    round: dv.getUint32(g + 8, true),
    lastWinner: dv.getUint32(g + 12, true),
    kills: [dv.getUint32(g + 16, true), dv.getUint32(g + 20, true)],
    playerCount: dv.getUint32(g + 24, true),
    alive: [], present: [], hp: [],
  };
  for (let i = 0; i < out.playerCount; i++) {
    const q = g + 28 + i * 4;
    out.alive.push(dv.getUint8(q));
    out.present.push(dv.getUint8(q + 1));
    out.hp.push(dv.getUint8(q + 2));
  }
  return out;
}

const a = await Replica.create(module);
const b = await Replica.create(module);
a.init(42);
b.init(42);
assert.equal(a.inputLen, NP, "input frame is one byte per soldier");
assert.equal(a.stateLen, 8 + BODIES * 40 + 28 + NP * 4, "state layout");
assert.equal(game(a).playerCount, NP);
assert.equal(a.stateHash(), b.stateHash(), "identical after init");

let deaths = 0, swings = 0, roundEnds = 0;
let snapshot = null, snapshotHash = null;
const snapshotTick = 1500;
const TICKS = 9000;

for (let t = 0; t < TICKS; t++) {
  const frame = frameAt(t);
  const na = a.step(frame);
  const nb = b.step(frame);
  assert.equal(a.stateHash(), b.stateHash(), `replicas diverged at tick ${t}`);
  assert.equal(na, nb, `event counts diverged at tick ${t}`);
  for (const ev of a.events(na)) {
    if (ev[0] === 2) deaths++;
    if (ev[0] === 3) roundEnds++;
    if (ev[0] === 5) swings++;
  }
  if (t === snapshotTick) {
    snapshot = a.snapshot();
    snapshotHash = a.stateHash();
  }
}

const fin = game(a);
const finalHash = a.stateHash();
console.log(`ticks=${TICKS} deaths=${deaths} swings=${swings} roundEnds=${roundEnds} rounds=${fin.round}`);
console.log(`kills red=${fin.kills[0]} blue=${fin.kills[1]} state=${hex(finalHash)}`);
assert.ok(deaths >= 200, "a thousand-soldier battle should be carnage");
assert.ok(swings >= 1000, "swords should swing");
assert.ok(roundEnds >= 1, "rounds should end");

// snapshot/restore converges bit-exactly
const d = await Replica.create(module);
d.init(42);
d.restore(snapshot);
assert.equal(d.stateHash(), snapshotHash, "snapshot restores bit-exact");
for (let t = snapshotTick + 1; t < TICKS; t++) d.step(frameAt(t));
assert.equal(d.stateHash(), finalHash, "re-simulation from snapshot converges");
console.log("snapshot         OK  restore + deterministic re-simulation");

// sparse room: 2v2 in a 1000-slot world — vacant soldiers stay parked
{
  const s = await Replica.create(module);
  s.init(42);
  const frame = t => {
    const f = new Uint8Array(NP).fill(0x80);
    const src = frameAt(t);
    f[0] = src[0]; f[1] = src[1]; f[500] = src[500]; f[501] = src[501];
    return f;
  };
  for (let t = 0; t < 1200; t++) s.step(frame(t));
  const gs = game(s);
  assert.equal(gs.present.reduce((x, y) => x + y, 0), 4, "4 present");
  for (let p = 2; p < 500; p++) assert.equal(gs.alive[p], 0, `vacant RED ${p} must not be alive`);
  console.log("vacant slots     OK  2v2 in a 1000-slot field");
}

// room initialization data: a slots=8 room is a REAL 4v4 world — smaller
// input frame, smaller state, and two replicas with the same config agree
{
  const s = await Replica.create(module);
  const s2 = await Replica.create(module);
  s.init(42, "slots=8");
  s2.init(42, "slots=8");
  assert.equal(s.inputLen, 8, "configured input_len");
  assert.equal(s.stateLen, 8 + (8 + NUM_OBS + 1) * 40 + 28 + 8 * 4, "configured state layout");
  assert.equal(game(s).playerCount, 8);
  const f = t => frameAt(t).slice(0, 4).length && (() => {
    const arr = new Uint8Array(8);
    const src = frameAt(t);
    for (let p = 0; p < 4; p++) { arr[p] = src[p]; arr[4 + p] = src[NP / 2 + p]; }
    return arr;
  })();
  let d8 = 0;
  for (let t = 0; t < 4000; t++) {
    const frame = f(t);
    const n = s.step(frame);
    s2.step(frame);
    assert.equal(s.stateHash(), s2.stateHash(), `configured replicas diverged at tick ${t}`);
    for (const ev of s.events(n)) if (ev[0] === 2) d8++;
  }
  assert.ok(d8 >= 1, "a 4v4 should draw blood");
  console.log(`room config      OK  slots=8 -> 4v4 world (${d8} deaths)`);
}

// an empty room idles
{
  const s = await Replica.create(module);
  s.init(42);
  const f = new Uint8Array(NP).fill(0x80);
  for (let t = 0; t < 600; t++) s.step(f);
  const ge = game(s);
  assert.equal(ge.roundTick, 0, "empty room round clock frozen");
  assert.equal(ge.round, 0, "no round churn");
  console.log("empty room       OK  world idles");
}

console.log("shieldwall cartridge tests passed");
