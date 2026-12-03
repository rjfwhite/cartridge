// The confirmed replica, off the main thread. PredictedSession (console.js)
// forwards sealed authoritative frames here; this worker steps the confirmed
// sim, fires confirmed events back, and verifies the arcade's state hash on
// a throttled cadence (hashing is pure desync detection — a missed tick is
// caught by the next verified one, just later). Rollback support: on request,
// posts a transferable copy of the sim's linear memory plus the tick it
// represents; the main thread restores it into the predicted sim and resims.
//
// Protocol (all messages ordered):
//   in : {type:"init", module, seed, snapshot?, tick, verifyInterval}
//   in : {type:"frames", frames:[{tick, frame, expectedHash?}]}
//   in : {type:"snapshot"}
//   out: {type:"tick", tick, events?, verified, mismatched}   (only when non-empty)
//   out: {type:"perf", ms, ticks}                             (per frames batch)
//   out: {type:"snapshot", tick, buffer}                      (transferred)

import { Replica } from "./console.js";

let sim = null;
let tick = -1;          // last tick stepped
let verifyInterval = 1; // check the arcade's hash every N sealed ticks
let sinceVerify = 0;

let ready;
const readyP = new Promise(r => { ready = r; });

onmessage = async e => {
  const m = e.data;
  if (m.type === "init") {
    sim = await Replica.create(m.module);
    sim.init(m.seed, m.config ?? undefined);
    if (m.snapshot) sim.restore(new Uint8Array(m.snapshot));
    tick = m.tick;
    verifyInterval = Math.max(1, m.verifyInterval ?? 1);
    ready();
    return;
  }
  await readyP; // frames can race the async init; handlers resume in arrival order

  if (m.type === "frames") {
    const t0 = performance.now();
    for (const f of m.frames) {
      const count = sim.step(f.frame);
      tick = f.tick;
      // events are views into wasm memory: copy, then transfer the copies
      const events = count ? sim.events(count).map(ev => ev.slice()) : null;
      let verified = 0, mismatched = 0;
      if (f.expectedHash !== undefined && ++sinceVerify >= verifyInterval) {
        sinceVerify = 0;
        if (sim.stateHash() === f.expectedHash) verified = 1;
        else mismatched = 1;
      }
      if (events || verified || mismatched) {
        postMessage({ type: "tick", tick, events, verified, mismatched },
                    events ? events.map(ev => ev.buffer) : []);
      }
    }
    postMessage({ type: "perf", ms: performance.now() - t0, ticks: m.frames.length });
  } else if (m.type === "snapshot") {
    const buffer = sim.mem.buffer.slice(0);
    postMessage({ type: "snapshot", tick, buffer }, [buffer]);
  }
};
