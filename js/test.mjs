// cartridge JS host tests. Run from the repo root:
//   node js/test.mjs [path/to/cartridge.wasm]
//
// Exercises the same scenarios as the native demo binaries so hashes can be
// compared across runtimes (V8 here, wasmtime there).

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Replica, PredictedSession, fnv32, hex } from "./console.js";

// mirrors crates/cartridge-console/examples/box3d.rs
function scriptedInput(tick, player) {
  let x = (Math.imul(tick >>> 3, 2654435761) + Math.imul(player, 0x9e3779b9) + 12345) | 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x45d9f3b);
  x ^= x >>> 16;
  return x & 0xf;
}
const botInput = (t, p) => scriptedInput(t >>> 2, p);

const wasmPath = process.argv[2] ?? "cartridges/box3d/site/box3d.wasm";
const bytes = readFileSync(wasmPath);
const module = await WebAssembly.compile(bytes);

// --- fnv32 reference values (must match cartridge-console's tests) -------------
assert.equal(fnv32(new Uint8Array(0)), 0x811c9dc5);
assert.equal(fnv32(new TextEncoder().encode("a")), 0xe40c292c);
assert.equal(fnv32(new TextEncoder().encode("foobar")), 0xbf9cf968);

// --- 1. replication: two instances, same input log, hash-identical --------
// Events are part of the deterministic output: both replicas must emit
// byte-identical event lists, and the accumulated log's hash is comparable
// with the native host's "events hash" line.
{
  const a = await Replica.create(module);
  const b = await Replica.create(module);
  a.init(42);
  b.init(42);
  const eventLog = [];
  let totalEvents = 0;
  for (let t = 0; t < 600; t++) {
    const frame = Array.from({ length: a.inputLen }, (_, p) => scriptedInput(t, p));
    const na = a.step(frame);
    const nb = b.step(frame);
    assert.equal(a.stateHash(), b.stateHash(), `replicas diverged at tick ${t}`);
    assert.equal(na, nb, `event counts diverged at tick ${t}`);
    const evA = a.events(na), evB = b.events(nb);
    for (let i = 0; i < na; i++) {
      assert.deepEqual(evA[i], evB[i], `event ${i} diverged at tick ${t}`);
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, evA[i].length, true);
      eventLog.push(...len, ...evA[i]);
      totalEvents++;
    }
  }
  console.log(`replication      OK  module=${hex(fnv32(bytes))} state=${hex(a.stateHash())} memory=${hex(a.fullHash())}`);
  console.log(`                     events=${totalEvents} eventsHash=${hex(fnv32(new Uint8Array(eventLog)))}`);
  console.log(`                     ^ compare with: cargo run -p cartridge-console --release --example box3d`);
}

// --- 2. desync detection: flipped input bits are caught -------------------
// every slot's byte is corrupted for one tick: whatever the game's rules
// (dead players ignored, airborne players ballistic), SOME slot's flip must
// perturb the state, and the per-tick hash must catch it promptly
{
  const a = await Replica.create(module);
  const b = await Replica.create(module);
  a.init(42);
  b.init(42);
  let firstDivergence = -1;
  for (let t = 0; t < 400; t++) {
    const frame = Array.from({ length: a.inputLen }, (_, p) => scriptedInput(t, p));
    const corrupted = frame.slice();
    if (t === 300) for (let p = 0; p < corrupted.length; p++) corrupted[p] ^= 0b0100;
    a.step(frame);
    b.step(corrupted);
    if (firstDivergence < 0 && a.stateHash() !== b.stateHash()) firstDivergence = t;
  }
  assert.ok(firstDivergence >= 300 && firstDivergence < 360,
    `divergence must be caught promptly (got ${firstDivergence})`);
  console.log(`desync detection OK  corrupted tick 300 caught at tick ${firstDivergence}`);
}

// --- 3. PredictedSession: rollback under changing latency ------------------
{
  const server = await Replica.create(module);
  server.init(42);
  const serverEvents = [];   // flat log of every event the server emitted
  const confirmedEvents = []; // what onConfirmedEvents delivered, in order
  const session = await PredictedSession.create(module, {
    seed: 42,
    localSlot: 0,
    onConfirmedEvents: (tick, events) => {
      for (const ev of events) confirmedEvents.push({ tick, bytes: Uint8Array.from(ev) });
    },
  });

  let DELAY = 20;
  const authQueue = [];
  const N = 900;
  for (let t = 0; t < N; t++) {
    if (t === 300) DELAY = 45;
    if (t === 600) DELAY = 5;
    const local = scriptedInput(t, 0) & 0x1f;
    const frame = Array.from({ length: server.inputLen }, (_, p) => p === 0 ? local : botInput(t, p));
    const n = server.step(frame);
    for (const ev of server.events(n)) serverEvents.push({ tick: t, bytes: Uint8Array.from(ev) });
    authQueue.push({ tick: t, frame, hash: server.stateHash() });
    while (authQueue.length && authQueue[0].tick <= t - DELAY) {
      const a = authQueue.shift();
      session.pushAuthoritative(a.tick, a.frame, a.hash);
    }
    session.advance(local);
  }
  // deliver the tail; session must converge bit-for-bit with the server
  for (const a of authQueue) session.pushAuthoritative(a.tick, a.frame, a.hash);
  session.predicted.copyFrom(session.confirmed);

  assert.equal(session.stats.mismatches, 0, "confirmed sim diverged from server");
  assert.equal(session.stats.verified, N);
  assert.equal(session.confirmed.stateHash(), server.stateHash());
  assert.equal(session.confirmed.fullHash(), server.fullHash());
  assert.ok(session.stats.rollbacks > 0, "scenario should force rollbacks");
  // confirmed events fire exactly once per tick, in order, byte-identical to
  // the server's — no re-fires from any of the rollbacks above
  assert.deepEqual(confirmedEvents, serverEvents, "confirmed events must match the server's exactly");
  console.log(`prediction       OK  rollbacks=${session.stats.rollbacks} resimmed=${session.stats.resimmedTicks} verified=${session.stats.verified}/${N} mismatches=0 confirmedEvents=${confirmedEvents.length}`);
}

// --- 4. snapshot/restore round trip ----------------------------------------
{
  const a = await Replica.create(module);
  a.init(7);
  for (let t = 0; t < 100; t++) a.step([1, 2, 3, 4]);
  const snap = a.snapshot();
  const hashAt100 = a.fullHash();
  for (let t = 0; t < 50; t++) a.step([4, 3, 2, 1]);
  a.restore(snap);
  assert.equal(a.fullHash(), hashAt100);
  for (let t = 0; t < 50; t++) a.step([4, 3, 2, 1]);
  const replayed = a.fullHash();
  a.restore(snap);
  for (let t = 0; t < 50; t++) a.step([4, 3, 2, 1]);
  assert.equal(a.fullHash(), replayed, "re-simulation from snapshot must be deterministic");
  console.log("snapshot         OK  restore + deterministic re-simulation");
}

console.log("\nall cartridge js tests passed");
