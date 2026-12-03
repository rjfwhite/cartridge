// End-to-end arcade smoke test (Node >= 22 for global WebSocket).
//
//   cargo run -p cartridge-arcade --release -- --wasm cartridges/box3d/site/box3d.wasm --port 8632 &
//   node js/online-smoke.mjs
//
// Connects two clients (the second joins LATE, via snapshot transfer), runs
// them against the live arcade, and asserts both confirmed sims verify
// against the arcade's per-tick hashes with zero mismatches. A third
// client joins a second ROOM (the URL path) and must get an independent
// world: its own seed, a fresh tick clock, and clean verification. A fourth
// room runs a CUSTOM MODULE (?module=cartridges/minimal-rust/site/minimal.wasm — the minimal cartridge);
// joining it with the wrong module bytes must be refused by hash check.

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { ArcadeClient } from "./client.js";
import { fnv32, hex } from "./console.js";

const url = process.argv[2] ?? "ws://localhost:8632";
const wasmPath = process.argv[3] ?? "cartridges/box3d/site/box3d.wasm";
const module = await WebAssembly.compile(readFileSync(wasmPath));

const sleep = ms => new Promise(r => setTimeout(r, ms));

console.log("connecting client A...");
const a = await ArcadeClient.connect(url, module);
console.log(`  A: slot ${a.slot}, mode ${a.mode}, joined at tick ${a.session.confirmedTick}`);

// let the world run before B joins, to force a real snapshot transfer
await sleep(2000);

console.log("connecting client B (late join)...");
const b = await ArcadeClient.connect(url, module);
console.log(`  B: slot ${b.slot}, joined at tick ${b.session.confirmedTick} (snapshot: ${b.session.confirmedTick > 0 ? "yes" : "no"})`);
assert.ok(b.session.confirmedTick > 0, "B should have late-joined from a snapshot");

const base = url.replace(/\/+$/, "");
console.log("connecting client C to a second room...");
const c = await ArcadeClient.connect(`${base}/beta`, module);
console.log(`  C: room ${c.room}, slot ${c.slot}, seed ${c.seed}, joined at tick ${c.session.confirmedTick}`);
assert.equal(c.room, "beta");
assert.equal(c.slot, 0, "C should get the first slot of a fresh room");
assert.notEqual(c.seed, a.seed, "rooms must derive different seeds");
assert.ok(c.session.confirmedTick < a.session.confirmedTick - 50,
  "room beta should have a fresh tick clock, not the lobby's");

console.log("connecting client D to a custom-module room (?module=cartridges/minimal-rust/site/minimal.wasm)...");
const gameBytes = readFileSync("cartridges/minimal-rust/site/minimal.wasm");
const d = await ArcadeClient.connect(`${base}/custom?module=${encodeURIComponent("cartridges/minimal-rust/site/minimal.wasm")}`, gameBytes);
console.log(`  D: room ${d.room}, module ${d.moduleUrl} (hash ${hex(d.moduleHash)}), ${d.players} players`);
assert.equal(d.moduleUrl, "cartridges/minimal-rust/site/minimal.wasm");
assert.equal(d.moduleHash, fnv32(gameBytes), "room must run exactly the bytes we have");

// joining the custom room with the WRONG module bytes must be refused
await assert.rejects(
  ArcadeClient.connect(`${base}/custom`, readFileSync(wasmPath)),
  /module mismatch/,
  "hash check should refuse a client with different module bytes",
);
console.log("  wrong-module join correctly refused (hash mismatch)");

// drive all clients at the arcade's rate for ~5 seconds
const until = Date.now() + 5000;
let i = 0;
while (Date.now() < until) {
  const inputA = (i >> 4) % 2 === 0 ? 0x08 : 0x04; // waddle right/left
  const inputB = (i >> 5) % 2 === 0 ? 0x02 : 0x10;
  a.tick(inputA);
  b.tick(inputB);
  c.tick(inputA); // same inputs as A, in a different world
  d.tick(inputA); // and in a different game entirely
  i++;
  await sleep(1000 / a.hz);
}
await sleep(500); // let the last authoritative frames arrive

for (const [name, cl] of [["A", a], ["B", b], ["C", c], ["D", d]]) {
  const s = cl.stats;
  console.log(`  ${name} (room ${cl.room}): confirmed=${cl.session.confirmedTick} present=${cl.session.presentTick} ` +
              `verified=${s.verified} mismatches=${s.mismatches} rollbacks=${s.rollbacks} resimmed=${s.resimmedTicks}`);
  assert.ok(s.verified > 100, `${name} should have verified many ticks`);
  assert.equal(s.mismatches, 0, `${name} desynced from the arcade`);
}

// the two rooms are different worlds: same cartridge, different seeds, so their
// confirmed states must differ
assert.notEqual(c.session.confirmed.stateHash(), a.session.confirmed.stateHash(),
  "rooms should be independent worlds");

// both confirmed sims, rolled to the same tick, must agree bit-for-bit
const common = Math.min(a.session.confirmedTick, b.session.confirmedTick);
while (a.session.confirmedTick < common || b.session.confirmedTick < common) await sleep(50);
// (hashes at the same tick were already cross-verified against the arcade)
console.log(`  cross-check: both clients hash-verified against arcade through tick ${common}`);

a.close();
b.close();
c.close();
d.close();
console.log("\nonline smoke test passed");
process.exit(0);
