<img src="../web/logo-512.svg" align="right" width="88" alt="">

# cartridge — framework guide

cartridge turns a **pure WASM module** into a deterministic, replicable,
rollback-capable simulation, with hosts for native (Rust/wasmtime), Node, and
the browser, plus a networked arcade.

The core contract: the cartridge has **zero imports** and keeps **all mutable
state in linear memory**. From those two properties everything follows:

| property | consequence |
|---|---|
| zero imports | determinism by construction — no clock, threads, filesystem, or randomness can leak in |
| state = linear memory | snapshot/rollback/replication/late-join are raw byte copies |
| WASM spec semantics | the same module bytes produce bit-identical memory in wasmtime, V8, SpiderMonkey, on x86 and ARM |

```
replicated state machine:  step(state, inputs[tick]) -> (state', events)
truth = (module hash, seed, input log)      everything else is derived
```

## Components

```
crates/cartridge-console/       Rust crate — Replica, SnapshotRing, deterministic_engine, fnv32
crates/cartridge-arcade/  Rust binary — networked tick authority (deadline | lockstep)
js/console.js              browser+Node — Replica, PredictedSession (prediction+rollback)
js/client.js               browser+Node — ArcadeClient (WebSocket transport)
cartridges/           example cartridges (Rust minimal; two C/C++ physics engines)
web/                       demo pages;  js/box3d-render.js — canvas 3D viewer
```

## The cartridge ABI (v1)

A cartridge exports (and imports **nothing**):

| export | signature | meaning |
|---|---|---|
| `memory` | — | the whole world; hosts snapshot/restore/hash it as bytes |
| `init` | `(seed: u32)` | reset deterministically; memory must reach its final size here |
| `step` | `() -> u32` | advance one tick; returns event count |
| `input_ptr` | `() -> *mut u8` | host writes the tick's input frame here before `step` |
| `state_ptr` / `state_len` | `() -> *u8 / u32` | compact state region: render + per-tick hashing |
| `events_ptr` | `() -> *u8` *(optional)* | the tick's events: `step()`-count length-prefixed byte records |
| `input_len` | `() -> u32` *(optional)* | input frame size in bytes (default 4) |
| `_initialize` | `()` *(optional)* | WASI-reactor static ctors; hosts call it once automatically |

### Events

Each tick can emit a list of events — arbitrary byte arrays, `byte[][]` per
tick, just as the state is a `byte[]`. `step()` returns the count; the buffer
at `events_ptr` holds that many records, each a **u32 LE payload length
followed by the payload bytes** (payloads may differ in size and meaning —
the encoding is the app's business). Hosts parse this into a list of byte
slices, valid until the next call into the cartridge.

Events are *derived* output, like the state: every replica reproduces them
from the same inputs, so they cost nothing on the wire, they replay for free,
and they re-fire during rollback re-simulation — which is exactly why the JS
session distinguishes predicted events (speculative, from `advance()`) from
confirmed events (exactly-once, via `onConfirmedEvents`).

Rules the cartridge must follow:

1. **No imports.** Time, randomness, IDs — everything arrives through the
   input frame or the seed.
2. **Fixed memory size after `init`.** If the cartridge allocates, pre-grow the
   arena once in `init` (`malloc` a peak-sized slab and free it, with a
   `volatile` touch so the compiler can't elide it). Snapshots then stay
   constant-size and replicas stay byte-comparable.
3. **Floats are fine** — WASM float ops are fully specified — but enable NaN
   canonicalization host-side (`deterministic_engine()` does) and never let
   NaN payload bits reach observable state. No relaxed SIMD, no threads.
   Plain `-msimd128` SIMD is deterministic and ~2x faster for physics.
4. **Snapshots only between calls** (automatic in JS; native hosts already
   only touch memory between calls).

### Building cartridges

- **Rust**: `no_std` cdylib, `--target wasm32-unknown-unknown`. See `cartridges/minimal-rust/`.
- **C/C++**: wasi-sdk with `-mexec-model=reactor -DNDEBUG`, then *seal* it:
  exclude/stub OS-facing files (timers, threads) and define the seven
  `__imported_wasi_snapshot_preview1_*` syscalls locally so libc's stdio
  bottoms out in no-ops instead of imports. Working recipes:
  `cartridges/box3d/` (Erin Catto's Box3D — real 3D physics, sealed with one stub
  file) and `cartridges/box2d-port/` (classic Box2D 2.3.1). Instantiation
  with zero imports doubles as the purity check — hosts refuse impure modules.

## Native host (Rust)

```rust
use cartridge_console::{deterministic_engine, Replica, SnapshotRing};
use cartridge_console::wasmtime::Module;

let engine = deterministic_engine()?;
let module = Module::from_file(&engine, "sim.wasm")?;
let mut sim = Replica::new(&engine, &module)?;   // fails if module has imports
sim.init(42);
let n = sim.step(&[0, 0, 0, 0])?;
for event in sim.events(n)? {}                   // the tick's events, one &[u8] each

sim.state_hash();          // per-tick desync detector (FNV-1a 32, matches JS)
sim.full_memory_hash();    // strongest equality claim
let snap = sim.snapshot(); // rollback = sim.restore(&snap)

let mut ring = SnapshotRing::new(8);             // rollback window
ring.save(tick, &sim);
ring.restore(tick, &mut sim)?;
```

Demo binaries (`crates/cartridge-console/examples/`): `cargo run -p cartridge-console --release --example box3d` runs
replication, desync-detection, and rollback demos against any cartridge
(path as first arg).

## JS host (browser + Node)

```js
import { Replica, PredictedSession, fnv32, hex } from "./js/console.js";

const sim = await Replica.create(wasmBytesOrModule);
sim.init(42);
const n = sim.step([0, 0, 0, 0]);
sim.events(n);    // the tick's events: Uint8Array[], one per event
sim.stateHash();  sim.fullHash();  sim.snapshot();  sim.restore(snap);
```

`PredictedSession` is the client-side netcode: **confirmed + predicted twin
instances** (GGPO-style). The confirmed sim steps only on authoritative
frames; the predicted sim runs at the present with predicted remote inputs;
rollback = one memcpy of confirmed over predicted + re-simulate.

```js
const session = await PredictedSession.create(module, {
  seed: 42,
  localSlot: 0,                        // byte index of the local input
  predict: lastKnown => lastKnown.slice(),  // hold-last (default); plug your model here
  reconcileInterval: w => Math.max(3, w >> 3), // batch rollbacks (see below)
  resume: { snapshot, tick },          // late join from a snapshot
  onConfirmedEvents: (tick, events) => {}, // exactly-once events (see below)
});
session.pushAuthoritative(tick, frame, expectedHash); // from your transport, any order
const { rolledBack, events } = session.advance(localInputByte); // once per tick
session.predicted   // render this
session.stats       // { rollbacks, resimmedTicks, verified, mismatches, fastForwards }
```

Design notes baked into the session:

- **Batched reconciles.** At high latency with busy remotes, nearly every
  confirmed tick is a misprediction; reconciling per-tick would re-simulate
  the whole prediction window every tick (a latency×N sim bill). The session
  rolls back at most every `reconcileInterval(window)` ticks and free-runs on
  predictions in between.
- **Fast-forward.** If the authority outpaces the local loop (slow machine,
  hidden tab), the predicted world hard-syncs forward instead of stepping
  stale ticks.
- **Verification.** Pass the authority's per-tick state hash as
  `expectedHash` and the confirmed sim self-checks every tick
  (`stats.mismatches` should stay 0 forever — if it doesn't, you have the
  exact divergent tick).
- The prediction function is pluggable — a better input model (even the one
  inside your input *compressor*: compression ≡ prediction) directly reduces
  rollback frequency.
- **Two event streams.** `advance()` returns the *predicted* tick's events —
  low-latency but speculative (they can re-fire or vanish on rollback); use
  them for cosmetic feedback. `onConfirmedEvents(tick, events)` fires as the
  confirmed sim steps — exactly once per tick, in tick order, immune to
  rollback; gate irreversible side effects (network sends, persistence,
  achievements) there.

## Arcade (networked tick authority)

The one non-replicated role: owns the tick clock, orders inputs into sealed
frames, steps the authoritative sim, broadcasts `{tick, frame, hash}`, and
serves memory snapshots to late joiners.

```sh
cargo run -p cartridge-arcade --release -- \
  --wasm web/box3d.wasm --port 8632 --hz 60 --seed 42 --mode deadline \
  --max-rooms 16 --idle-secs 30 --max-cartridge-mb 64
```

It is multi-room: the WebSocket URL **path** selects the room
(`ws://host:8632/myroom`; `/` means `lobby`). Rooms are created on first
join — each gets its own world (a wasmtime Replica on its own tick thread),
its own slot table, and its own seed (`--seed` XOR fnv32 of the room name),
so different rooms are different deterministic universes with zero shared
state. Per-room cost is one thread plus one cartridge memory (27&nbsp;MB for the
Box3D cartridge — size `--max-rooms` accordingly). Rooms empty for
`--idle-secs` are reaped; nothing is lost, since a world is always
recomputable from `(module, seed, input log)`.

**Custom modules per room.** The join that creates a room may carry
`?module=<url>` — the arcade fetches the cartridge from that http(s) URL
(or a repo-relative path, for local testing), compiles it once (cached by
spec), and the room runs it. The room's player count is the cartridge's own
`input_len`. `welcome` advertises `module` (the URL) and `module_hash`
(fnv32 of the bytes): a client that passes bytes to `connect()` is verified
against the hash and refused on mismatch; a client that passes nothing
fetches the advertised URL itself. Trust comes from the cartridge contract —
instantiation with zero imports *is* the sandbox check (no syscalls, clock,
or filesystem exist to abuse), plus a per-room linear-memory cap
(`--max-cartridge-mb`). Known limit: a hostile `step()` that never returns
wedges that room's tick thread — wasmtime epoch interruption is the
production answer if you accept modules from strangers.

Modes:

- `deadline` *(default)* — fixed tick rate; a slot's input for tick T is
  whatever arrived last by the deadline (hold-last). Nobody waits; laggy
  players bear their own lag. Pair with `PredictedSession` on clients.
  The action-game mode.
- `lockstep` — tick T seals only when every occupied slot submitted an input
  tagged for T. Zero misprediction, stalls on the slowest player. Pair with
  client-side input delay. The classic RTS mode (for RTS-style sparse
  commands, also consider deadline + `predict: () => emptyFrame`).

Client side:

```js
import { ArcadeClient } from "./js/client.js";
const client = await ArcadeClient.connect("ws://host:8632/myroom", wasmBytes);
// or create a room running a custom cartridge, and let the client fetch the
// module the room advertises (verified against the room's module hash):
const c2 = await ArcadeClient.connect(
  "ws://host:8632/myroom2?module=" + encodeURIComponent("https://example.com/game.wasm"));
// welcome gives you: room, slot (or -1 = observer), seed, module + hash, hz,
// mode, and — if the world is already running — a snapshot to late-join
// from. All handled internally (the room's seed feeds the session).
setInterval(() => client.tick(currentInput()), 1000 / client.hz);
// render from client.session.predicted; watch client.stats
```

Protocol (WebSocket, JSON + one binary snapshot; the URL path is the room,
`?module=` picks a custom cartridge at room creation):
`welcome {room, slot, seed, tick, mode, hz, players, module, module_hash}` →
`<binary snapshot>` → `frame {tick, frame, hash}` ⇄ `input {tick, input}`.
A refused join (bad room name or module, room limit) gets `error {error}`
and a close.

## Testing / verification

```sh
./cartridges/box3d/build.sh                          # build the Box3D cartridge
cargo run -p cartridge-console --release --example box3d         # native: 3 demos + hashes
node js/test.mjs web/box3d.wasm                 # V8: same scenarios — hashes MUST match
cargo run -p cartridge-arcade --release -- --wasm web/box3d.wasm &
node js/online-smoke.mjs                        # end-to-end: 2 clients, late join, 0 mismatches
```

The cross-runtime hash equality (wasmtime vs V8, same module bytes, same
inputs, identical state *and* full-memory hashes) is the foundation
everything rests on — run it whenever the cartridge changes.

## Patterns cookbook

- **Fighting/action game**: deadline arcade + PredictedSession as-is.
- **RTS**: sparse command-list inputs (widen the frame via `input_len`),
  deadline mode, `predict: silence`; rollbacks become rare and shallow.
  Or lockstep mode + scheduled commands for the classic feel.
- **Lag compensation (shooters)**: keep a short pose-history ring *inside
  cartridge state*; the fire input carries aim + view-delay k; hits resolve
  against poses from k ticks ago — mixed-time by construction, deterministic,
  rolls back correctly, auditable.
- **Matching engine / event-sourced service**: the arcade is your
  arcade, the input log is the order journal, replicas are HA standbys
  (`stats.mismatches === 0` is your continuous audit), snapshot+log is
  recovery, and scratch-instance forks are risk checks.
- **Replays**: store `(module hash, seed, input log)` — kilobytes. Re-run
  through any host. **Late join / recovery**: snapshot + log tail.
- **Time-travel debugging**: `restore(snapshot)` + single-step; memory diffs
  name the divergent bytes.

## Known limits (by design)

- Events re-fire during re-simulation — gate irreversible side effects on
  *confirmed* ticks (`onConfirmedEvents` does this for you in the JS session).
- A memory image is bound to the module version that wrote it — logic
  upgrades need an explicit in-band migration (old exports serialize, new
  imports), not raw memory swaps.
- Lockstep replication puts full state on every client — fog-of-war privacy
  needs a server-authoritative deployment (same cartridge, different host).
- The arcade is a single point of authority — replicate it with the same
  input-log machinery if you need HA (it's just another deterministic
  consumer).

## Roadmap ideas

- Merkle tree over memory pages: log-time desync localization, delta
  late-join/repair, inclusion proofs against signed per-tick roots.
- WebRTC DataChannel transport (unordered/unreliable input delivery with the
  gap-tolerant session buffer).
- Input-stream compression (context model doubles as the rollback predictor).
- Worker-thread JS host so heavy resims never touch the frame budget.
