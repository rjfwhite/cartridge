// cartridge tape format tests. Run from the repo root:
//   node js/test-tape.mjs                 self round-trip tests
//   node js/test-tape.mjs write <path>    write the cross-check golden file
//   node js/test-tape.mjs check <path>    verify a golden file (from either impl)
//
// The golden scenario is mirrored verbatim by
// crates/cartridge-tape/examples/golden.rs — the order of RNG draws is part
// of the contract; do not reorder.

import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { TapeWriter, parseTape } from "./tape.js";

// --- golden scenario (must match golden.rs) --------------------------------

const HEADER = { moduleHash: 0xdeadbeef, seed: 42, hz: 60, startTick: 100n };
const END_TICK = 500n;
const MEM_LEN = 4096;

function lcg(state) {
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function scenario() {
  const next = lcg(0x12345678);
  const mem = new Uint8Array(MEM_LEN);
  for (let i = 0; i < MEM_LEN; i++) mem[i] = i & 0xff;
  const ticks = [], checkpoints = [], snapshots = [];
  for (let t = HEADER.startTick; t < END_TICK; t++) {
    const n = next() % 4;
    const events = [];
    for (let i = 0; i < n; i++) {
      const len = next() % 9;
      const e = new Uint8Array(len);
      for (let j = 0; j < len; j++) e[j] = next() & 0xff;
      events.push(e);
    }
    if (events.length > 0) ticks.push({ tick: t, events });
    const rel = Number(t - HEADER.startTick);
    if (rel % 100 === 99) checkpoints.push({ tick: t, stateHash: next() });
    if (rel % 80 === 40) {
      for (let i = 0; i < 64; i++) {
        const pos = next() % MEM_LEN;
        mem[pos] = next() & 0xff;
      }
      snapshots.push({ tick: t, memory: mem.slice() });
    }
  }
  return { ticks, checkpoints, snapshots };
}

function writeGolden(path) {
  const exp = scenario();
  const w = new TapeWriter(HEADER, { keyInterval: 2 });
  let ti = 0, ci = 0, si = 0;
  for (let t = HEADER.startTick; t < END_TICK; t++) {
    if (ti < exp.ticks.length && exp.ticks[ti].tick === t) w.pushTick(t, exp.ticks[ti++].events);
    if (ci < exp.checkpoints.length && exp.checkpoints[ci].tick === t) {
      w.checkpoint(t, exp.checkpoints[ci++].stateHash);
    }
    if (si < exp.snapshots.length && exp.snapshots[si].tick === t) {
      w.snapshot(t, exp.snapshots[si++].memory);
    }
  }
  const bytes = w.finish(END_TICK);
  writeFileSync(path, bytes);
  console.log(`golden: wrote ${bytes.length} bytes to ${path}`);
}

function checkGolden(path) {
  const exp = scenario();
  const r = parseTape(new Uint8Array(readFileSync(path)));
  assert.deepEqual(r.header, {
    version: 1,
    moduleHash: HEADER.moduleHash,
    seed: HEADER.seed,
    hz: HEADER.hz,
    startTick: HEADER.startTick,
  });
  assert.equal(r.truncated, false);
  assert.equal(r.endTick, END_TICK);
  assert.deepEqual(r.ticks, exp.ticks);
  assert.deepEqual(r.checkpoints, exp.checkpoints);
  assert.equal(r.snapshots.length, exp.snapshots.length);
  for (let i = 0; i < exp.snapshots.length; i++) {
    const { tick, memory } = r.snapshot(i);
    assert.equal(tick, exp.snapshots[i].tick);
    assert.deepEqual(memory, exp.snapshots[i].memory);
  }
  console.log(`golden: ${path} ok (${r.ticks.length} event ticks, ${r.snapshots.length} snapshots)`);
}

// --- self tests -------------------------------------------------------------

function selfTests() {
  const enc = s => new TextEncoder().encode(s);

  // empty tape
  {
    const r = parseTape(new TapeWriter(HEADER).finish(100n));
    assert.deepEqual(r.ticks, []);
    assert.equal(r.endTick, 100n);
    assert.equal(r.truncated, false);
  }

  // events with gaps, zero-length payloads, multiple data frames
  {
    const w = new TapeWriter(HEADER);
    w.pushTick(100n, [enc("a")]);
    w.pushTick(101n, [new Uint8Array(0), enc("xy")]);
    assert.throws(() => w.pushTick(100n, [enc("late")])); // non-monotonic
    w.pushTick(105n, []); // silent tick: no-op
    w.flush();
    w.pushTick(500n, [new Uint8Array(300).fill(7)]);
    const r = parseTape(w.finish(501n));
    assert.deepEqual(r.ticks, [
      { tick: 100n, events: [enc("a")] },
      { tick: 101n, events: [new Uint8Array(0), enc("xy")] },
      { tick: 500n, events: [new Uint8Array(300).fill(7)] },
    ]);
    assert.equal(r.endTick, 501n);
  }

  // checkpoints
  {
    const w = new TapeWriter(HEADER);
    w.pushTick(100n, [enc("x")]);
    w.checkpoint(100n, 0x12345678);
    const r = parseTape(w.finish(101n));
    assert.deepEqual(r.checkpoints, [{ tick: 100n, stateHash: 0x12345678 }]);
  }

  // snapshot keyframe/delta chain reconstructs exactly
  {
    const w = new TapeWriter(HEADER, { keyInterval: 2 });
    const mem = new Uint8Array(4096);
    const expected = [];
    for (let i = 0; i < 5; i++) {
      mem[(i * 7) % 4096] = i + 1;
      w.snapshot(100n + BigInt(i), mem);
      expected.push(mem.slice());
    }
    const r = parseTape(w.finish(105n));
    assert.deepEqual(r.snapshots.map(s => s.key), [true, false, true, false, true]);
    for (let i = 0; i < 5; i++) {
      const { tick, memory } = r.snapshot(i);
      assert.equal(tick, 100n + BigInt(i));
      assert.deepEqual(memory, expected[i]);
    }
  }

  // memory growth forces a keyframe
  {
    const w = new TapeWriter(HEADER);
    w.snapshot(100n, new Uint8Array(64).fill(1));
    w.snapshot(101n, new Uint8Array(128).fill(1));
    const r = parseTape(w.finish(102n));
    assert.equal(r.snapshots[1].key, true);
    assert.deepEqual(r.snapshot(1).memory, new Uint8Array(128).fill(1));
  }

  // truncated tail recovers flushed frames
  {
    const w = new TapeWriter(HEADER);
    w.pushTick(100n, [enc("kept")]);
    w.flush();
    w.pushTick(101n, [enc("lost")]);
    const bytes = w.finish(102n);
    const r = parseTape(bytes.subarray(0, bytes.length - 30));
    assert.equal(r.truncated, true);
    assert.equal(r.endTick, null);
    assert.deepEqual(r.ticks, [{ tick: 100n, events: [enc("kept")] }]);
  }

  // foreign skippable frames are ignored
  {
    const w = new TapeWriter(HEADER);
    w.pushTick(100n, [enc("x")]);
    const inner = w.finish(101n);
    const bytes = new Uint8Array(inner.length + 12);
    bytes.set(inner);
    new DataView(bytes.buffer).setUint32(inner.length, 0x184d2a5e, true);
    new DataView(bytes.buffer).setUint32(inner.length + 4, 4, true);
    bytes.set(enc("SEEK"), inner.length + 8);
    const r = parseTape(bytes);
    assert.equal(r.ticks.length, 1);
    assert.equal(r.truncated, false);
  }

  // deltas earn their keep: mostly-identical snapshots compress far smaller
  // than keyframes of the same memory
  {
    const mem = new Uint8Array(256 * 1024);
    let x = 0x9e3779b9; // xorshift32: high-entropy fill so keyframes stay incompressible
    for (let i = 0; i < mem.length; i++) {
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x |= 0;
      mem[i] = x & 0xff;
    }
    const keys = new TapeWriter(HEADER, { keyInterval: 1 });
    const deltas = new TapeWriter(HEADER, { keyInterval: 1000 });
    for (let s = 0; s < 8; s++) {
      mem[s * 1000] ^= 0xff; // one byte changes between snapshots
      keys.snapshot(100n + BigInt(s), mem);
      deltas.snapshot(100n + BigInt(s), mem);
    }
    const keyBytes = keys.finish(108n).length;
    const deltaBytes = deltas.finish(108n).length;
    assert.ok(
      deltaBytes * 4 < keyBytes,
      `delta file (${deltaBytes}B) should be far smaller than keyframes (${keyBytes}B)`
    );
  }

  console.log("tape self tests ok");
}

const [cmd, path] = process.argv.slice(2);
if (cmd === "write") writeGolden(path);
else if (cmd === "check") checkGolden(path);
else selfTests();
