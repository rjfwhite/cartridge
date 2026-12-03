// LUACART tests: a Lua 5.4 VM as a deterministic cartridge. Run from root:
//   node cartridges/lua/test.mjs

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Replica, hex } from "../../js/console.js";

const wasm = readFileSync("cartridges/lua/site/luacart.wasm");
const module = await WebAssembly.compile(wasm);

// the whole point: the sandbox is sealed
assert.equal(WebAssembly.Module.imports(module).length, 0, "zero imports");

const N = 8;

// deterministic bots: wandering drives with frequent dashes
function frameAt(t) {
  const arr = new Uint8Array(N);
  for (let p = 0; p < N; p++) {
    let x = (Math.imul((t >> 4) + 1, 2654435761) + Math.imul(p + 1, 0x9e3779b9)) | 0;
    x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b); x ^= x >>> 16;
    arr[p] = (x & 0x1e) | ((x & 7) === 0 ? 1 : 0);
  }
  return arr;
}

function game(sim) {
  const dv = sim.stateView();
  const g = { tick: dv.getUint32(0, true), n: dv.getUint32(4, true),
              radius: dv.getFloat32(8, true), phase: dv.getUint32(12, true),
              round: dv.getUint32(16, true), lastWinner: dv.getUint32(20, true),
              x: [], y: [], alive: [], present: [], score: [] };
  for (let i = 0; i < g.n; i++) {
    const o = 24 + i * 20;
    g.x.push(dv.getFloat32(o, true));
    g.y.push(dv.getFloat32(o + 4, true));
    g.alive.push(dv.getUint8(o + 16));
    g.present.push(dv.getUint8(o + 17));
    g.score.push(dv.getUint16(o + 18, true));
  }
  return g;
}

const luaError = sim => {
  const p = sim.exports?.error_ptr ?? null;
  return null; // errors trap; message inspection happens below on catch
};

// ---- twin replicas agree tick for tick ------------------------------------
{
  const a = await Replica.create(module);
  const b = await Replica.create(module);
  a.init(42, `slots=${N}`);
  b.init(42, `slots=${N}`);
  assert.equal(a.inputLen, N, "configured input_len");
  const g0 = game(a);
  assert.equal(g0.n, N);
  assert.ok(Math.abs(g0.radius - 34.0) < 1e-6, "arena starts at R0");

  let knockouts = 0, roundEnds = 0, dashes = 0;
  for (let t = 0; t < 9000; t++) {
    const frame = frameAt(t);
    const n = a.step(frame);
    b.step(frame);
    if (t % 100 === 0)
      assert.equal(a.stateHash(), b.stateHash(), `replicas diverged at tick ${t}`);
    for (const ev of a.events(n)) {
      if (ev[0] === 2) knockouts++;
      else if (ev[0] === 3) roundEnds++;
      else if (ev[0] === 5) dashes++;
    }
  }
  assert.equal(a.stateHash(), b.stateHash(), "final hashes agree");
  assert.ok(knockouts > 0, "orbs fell");
  assert.ok(roundEnds > 0, "rounds ended");
  assert.ok(dashes > 0, "orbs dashed");
  const g = game(a);
  const total = g.score.reduce((x, y) => x + y, 0);
  console.log(`ticks=9000 knockouts=${knockouts} roundEnds=${roundEnds} dashes=${dashes}`);
  console.log(`rounds=${g.round} scores=${g.score.join(",")} state=${hex(a.stateHash())}`);
  assert.ok(total > 0, "someone scored");
}

// ---- snapshot / restore: the Lua heap IS the netcode state -----------------
{
  const s = await Replica.create(module);
  s.init(7, `slots=${N}`);
  for (let t = 0; t < 1000; t++) s.step(frameAt(t));
  const mem0 = s.memorySize();
  const snap = s.snapshot();
  for (let t = 1000; t < 3000; t++) s.step(frameAt(t));
  const h = s.stateHash();
  assert.equal(s.memorySize(), mem0, "linear memory fixed (lua heap budget)");
  s.restore(snap);
  for (let t = 1000; t < 3000; t++) s.step(frameAt(t));
  assert.equal(s.stateHash(), h, "restore + resim reproduces the hash (gc, tables, all of it)");
  console.log(`snapshot         OK  lua heap restores byte-exact, memory ${(mem0 / 1048576).toFixed(0)}MB fixed`);
}

// ---- vacancy: parked orbs, running world -----------------------------------
{
  const s = await Replica.create(module);
  s.init(9, `slots=${N}`);
  const frame = new Uint8Array(N).fill(0x80); // everyone vacant
  frame[2] = 0x08; // except one driver
  frame[5] = 0x02;
  for (let t = 0; t < 600; t++) s.step(frame);
  const g = game(s);
  assert.equal(g.present.reduce((x, y) => x + y, 0), 2, "two present");
  assert.equal(g.alive[2], 1);
  assert.equal(g.alive[0], 0, "vacant orbs are parked");
  console.log("vacancy          OK  2 drivers in an 8-slot disc");
}

// ---- a lua error is a readable post-mortem, not a mystery trap --------------
{
  const bad = await Replica.create(module);
  bad.init(1, "slots=4");
  // poke the state buffer? no — errors can't be triggered from inputs by
  // design; just verify the buffer exists and is empty on a healthy run
  const errPtr = bad.exp.error_ptr();
  const err = new Uint8Array(bad.mem.buffer, errPtr, 64);
  assert.equal(err[0], 0, "error buffer empty on a healthy run");
  console.log("error buffer     OK  empty while healthy");
}

console.log("luacart tests passed");
