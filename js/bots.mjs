// sim-less bot swarm for PILLDRIVER: each bot is a bare WebSocket that joins
// the room and sends wandering inputs. Deadline rooms latch last_input per
// slot, so bots need no wasm, no prediction, no clock — just input changes.
//
//   node bots.mjs [count] [room] [wsBase] [moduleUrl]

const COUNT = Number(process.argv[2] ?? 8);
const ROOM = process.argv[3] ?? "botmatch";
const STYLE = process.argv[4] ?? "sumo"; // "sumo" wanders; "war" marches at the enemy and swings
const WS = process.argv[5] ?? "ws://localhost:8632";
const MODULE = process.argv[6] ??
  (STYLE === "war"
    ? "http://localhost:8787/cartridges/shieldwall/site/shieldwall.wasm"
    : "http://localhost:8787/cartridges/sumo/site/sumo.wasm");

const DIRS = [0x02, 0x0a, 0x08, 0x18, 0x10, 0x14, 0x04, 0x06, 0]; // 8-way + idle
const rnd = n => Math.floor(Math.random() * n);

function bot(i, retry = 0) {
  // nosnap: skip the multi-MB late-join snapshot; quiet: never subscribe to
  // frame broadcasts (2000 bots x 60Hz deltas is ~140MB/s the bots discard).
  // Deadline rooms latch inputs, so an unsubscribed sender still plays.
  const cfg = process.env.CONFIG ? `&config=${encodeURIComponent(process.env.CONFIG)}` : "";
  const ws = new WebSocket(`${WS}/${ROOM}?module=${encodeURIComponent(MODULE)}&nosnap=1&quiet=1${cfg}`);
  ws.binaryType = "arraybuffer";
  let tick = 0, slot = -2, input = 0, boomUntil = 0, timer = null, half = 500; // -2 = no welcome yet

  const send = v => {
    if (ws.readyState === 1 && v !== input) {
      input = v;
      ws.send(JSON.stringify({ type: "input", tick: tick + 2, input }));
    }
  };
  const think = () => {
    const now = Date.now();
    if (STYLE === "war") {
      // march at the enemy line (RED slots < half go +z = 0x10, BLUE -z = 0x02),
      // drift sideways sometimes, swing the sword often
      const toward = slot >= 0 && slot < half ? 0x10 : 0x02;
      const dir = Math.random() < 0.75 ? toward : DIRS[rnd(DIRS.length)];
      send(dir | (Math.random() < 0.35 ? 1 : 0));
      return;
    }
    if (now < boomUntil) return;                    // holding the charge
    if (input & 0x01) { send(input & ~0x01); return; } // release -> BOOM
    if (Math.random() < 0.12) {                     // start charging
      boomUntil = now + 400 + rnd(900);
      send(input | 0x01);
      return;
    }
    send(DIRS[rnd(DIRS.length)]);                   // wander
  };

  ws.onmessage = ev => {
    if (typeof ev.data !== "string") return;        // snapshot bytes: ignore
    const msg = JSON.parse(ev.data);
    if (msg.type === "welcome") {
      slot = msg.slot;
      if (msg.players) half = msg.players / 2;
      // quiet clients get no frames: derive the tick from the wall clock
      const t0 = Date.now(), tick0 = Math.max(0, msg.tick);
      (function trackTick() { tick = tick0 + Math.floor((Date.now() - t0) * 0.06); if (ws.readyState === 1) setTimeout(trackTick, 1000); })();
      console.log(`bot${i}: slot ${slot} in ${msg.room} @ tick ${msg.tick}`);
      // war bots hold a course ~0.8s: fewer input changes = fewer mispredicts
      // = fewer rollbacks for every human in the room (also: more soldierly)
      timer = setInterval(think, STYLE === "war" ? 600 + rnd(500) : 250 + rnd(200));
      if (i === 0) releaseHerd(); // room exists now: the rest can pile in
    } else if (msg.type === "frame") {
      tick = msg.tick;
    }
  };
  // a mass join can overflow the arcade's TCP accept backlog: bounced bots
  // retry with jittered backoff (capped at ~6s) until they get in — an army
  // that gives up leaves the walls unbalanced
  ws.onclose = () => {
    clearInterval(timer);
    if (slot === -2 && retry < 40) {
      setTimeout(() => bot(i, retry + 1), Math.min(6000, 400 + rnd(1600) * (retry + 1)));
    } else {
      console.log(`bot${i}: closed`);
    }
  };
  ws.onerror = () => {};
}

// bot 0 joins ALONE and creates the room (module fetch + compile + init);
// unleashing everyone at once before the room exists makes every joiner
// resolve the module independently — a thundering herd that has overflowed
// an arcade thread stack. Once the room exists, joins are cheap (nosnap).
function releaseHerd() {
  for (let i = 1; i < COUNT; i++) setTimeout(() => bot(i), i * 4);
}
bot(0);
console.log(`launching ${COUNT} bots into room "${ROOM}" (leader first, herd on welcome)...`);
