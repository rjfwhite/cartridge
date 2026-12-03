// The whole netcode engine, off the main thread. This worker owns the
// ArcadeClient — WebSocket, prediction session, rollback restores and
// resims (the confirmed replica nests in its own worker below this one) —
// and posts the predicted STATE REGION to the page every tick. The render
// thread never pays for a rollback again: at scale, each one costs a
// tens-of-MB memory restore plus a resim burst, and on the main thread
// that is a visible hitch no tuning can hide.
//
// Protocol:
//   in : {type:"connect", bases, path, wasm, maskUrl}
//   in : {type:"input", bits}
//   out: {type:"progress", p}
//   out: {type:"welcome", slot, room, players, hz, seed, config}
//   out: {type:"error", message}
//   out: {type:"tick", state, tick, present, confirmed, rolledBack, corr,
//         stalled, events}                     (state + events transferred)
//   out: {type:"confirmed", tick, events}      (exactly-once event stream)
//   out: {type:"stats", stats, perf, corrMax, present, confirmed}  (1/s)

import { ArcadeClient } from "./client.js";

let client = null;
let inputBits = 0;
let corrMax = 0;

onmessage = async e => {
  const m = e.data;
  if (m.type === "input") {
    inputBits = m.bits;
    return;
  }
  if (m.type !== "connect") return;
  try {
    // the game's state decoders (three-free) provide the divergence mask
    const { fillAliveMask } = await import(m.maskUrl);
    let lastErr = null;
    for (const base of m.bases) {
      postMessage({ type: "progress", p: { stage: "joining", base } });
      try {
        client = await ArcadeClient.connect(`${base}${m.path}`, m.wasm, {
          onProgress: p => postMessage({ type: "progress", p }),
          relevantInputs: fillAliveMask,
          // pathology guard only: snap the present back if the window truly
          // blows out (tab hidden, transport outage). Everyday window size is
          // steered by dilation below — a tight cap here acts as a ratchet
          // ceiling that turns every delivery ripple into a freeze.
          snapWindow: 45,
          onConfirmedEvents: (tick, events) => {
            const copies = events.map(ev => ev.slice());
            postMessage({ type: "confirmed", tick, events: copies.map(c => c.buffer) },
                        copies.map(c => c.buffer));
          },
        });
        break;
      } catch (err) {
        lastErr = err;
        client = null;
      }
    }
    if (!client) throw lastErr ?? new Error("no arcade reachable");
    postMessage({
      type: "welcome", slot: client.slot, room: client.room, players: client.players,
      hz: client.hz, seed: client.seed, config: client.config ?? null,
    });
    startLoop();
  } catch (err) {
    postMessage({ type: "error", message: String(err?.message ?? err) });
  }
};

function postTick(r, stalled, corr) {
  const state = client.session.predicted.state().slice();
  const events = r.events.map(ev => ev.slice());
  postMessage({
    type: "tick", state: state.buffer, tick: r.tick,
    present: client.session.presentTick, confirmed: client.session.confirmedTick,
    rolledBack: r.rolledBack, corr, stalled,
    events: events.map(ev => ev.buffer),
  }, [state.buffer, ...events.map(ev => ev.buffer)]);
}

function startLoop() {
  const tickMs = 1000 / client.hz;
  let acc = 0, last = performance.now();
  setInterval(() => {
    const now = performance.now();
    acc = Math.min(acc + (now - last), 150);
    last = now;
    for (;;) {
      // clock dilation. The input-echo lag is the true signal (it prices in
      // the real RTT); window terms are a GENTLE drift for when there's no
      // echo. Never fight the network's natural window with hard tiers —
      // the slack below the pause cap is the shock absorber that turns
      // delivery ripple into invisible rollbacks instead of freezes.
      const lag = client.session.stats.inputLag ?? 0;
      const win0 = client.session.presentTick - client.session.confirmedTick;
      const stepMs = lag > 6 && win0 < 30 ? tickMs * 0.90
                   : lag > 0.5 && win0 < 30 ? tickMs * 0.97
                   : lag < -8 && win0 > 4 ? tickMs * 1.10
                   : lag < -1.5 && win0 > 2 ? tickMs * 1.03
                   : win0 > 30 ? tickMs * 1.10
                   : win0 > 12 ? tickMs * 1.02
                   : tickMs;
      if (acc < stepMs) break;
      // hard pause only at true pathology (transport outage, hidden tab)
      if (win0 > 40) {
        acc = Math.min(acc, stepMs);
        break;
      }
      acc -= stepMs;
      const slot = Math.max(0, client.slot);
      const dv = client.session.predicted.stateView();
      const px = dv.getFloat32(8 + slot * 40, true), pz = dv.getFloat32(16 + slot * 40, true);
      const r = client.tick(inputBits);
      if (r.stalled) {
        acc = 0;
        postTick(r, true, 0);
        break;
      }
      let corr = 0;
      if (r.rolledBack) {
        const dv2 = client.session.predicted.stateView();
        corr = Math.hypot(dv2.getFloat32(8 + slot * 40, true) - px,
                          dv2.getFloat32(16 + slot * 40, true) - pz);
        if (corr > corrMax) corrMax = corr;
      }
      postTick(r, false, corr);
    }
  }, 4);

  setInterval(() => {
    postMessage({
      type: "stats", stats: { ...client.stats }, perf: client.session.perfFlush(),
      corrMax, present: client.session.presentTick, confirmed: client.session.confirmedTick,
    });
    corrMax = 0;
  }, 1000);
}
