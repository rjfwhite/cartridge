// A fleet of lightweight bots for arcade load testing. Each bot is a bare
// WebSocket client: it joins a room, ignores the snapshot, and sends input
// changes on a human-ish cadence. No simulation, no verification — bots
// exist to fill slots and generate input traffic; run a real client
// alongside to measure the actual experience.
//
//   node scripts/fleet.mjs <wsBase> <room> <count> [durationSec]
//   node scripts/fleet.mjs wss://pilldriver.153.92.221.49.nip.io/seq century 99 120

const [base, room, countArg, durArg] = process.argv.slice(2);
const COUNT = Number(countArg ?? 50);
const DURATION = Number(durArg ?? 90) * 1000;
if (!base || !room) {
  console.error("usage: node scripts/fleet.mjs <wsBase> <room> <count> [durationSec]");
  process.exit(1);
}

let connected = 0, slotted = 0, observers = 0, closed = 0, errors = 0;
const bots = [];

function spawnBot(i) {
  const ws = new WebSocket(`${base}/${encodeURIComponent(room)}`);
  ws.binaryType = "arraybuffer";
  const bot = { ws, slot: -2, timer: null };
  bots.push(bot);
  ws.onopen = () => connected++;
  ws.onmessage = ev => {
    if (typeof ev.data !== "string") return; // snapshot chunks: ignored
    const msg = JSON.parse(ev.data);
    if (msg.type === "welcome") {
      bot.slot = msg.slot;
      if (msg.slot >= 0) slotted++;
      else observers++;
      // human-ish play: change direction every 300-700ms, occasional
      // vortex holds (bit0 held for a stretch, then released)
      let held = 0;
      bot.timer = setInterval(() => {
        let input = Math.floor(Math.random() * 31) & 0x1e;
        if (held > 0) { input |= 1; held--; }
        else if (Math.random() < 0.04) held = 2 + Math.floor(Math.random() * 6);
        ws.send(JSON.stringify({ type: "input", tick: 0, input }));
      }, 300 + Math.random() * 400);
    }
  };
  ws.onclose = () => { closed++; if (bot.timer) clearInterval(bot.timer); };
  ws.onerror = () => errors++;
}

console.log(`fleet: ${COUNT} bots -> ${base}/${room} for ${DURATION / 1000}s`);
for (let i = 0; i < COUNT; i++) setTimeout(() => spawnBot(i), i * 120); // staggered joins

const report = setInterval(() => {
  console.log(`connected=${connected} slotted=${slotted} observers=${observers} closed=${closed} errors=${errors}`);
}, 5000);

setTimeout(() => {
  clearInterval(report);
  for (const b of bots) { if (b.timer) clearInterval(b.timer); b.ws.close(); }
  console.log(`fleet done: slotted=${slotted} observers=${observers} errors=${errors}`);
  setTimeout(() => process.exit(0), 1000);
}, DURATION);
