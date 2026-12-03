<p align="center">
  <a href="https://rjfwhite.github.io/cartridge/"><img src="web/banner.svg" alt="CARTRIDGE — deterministic WASM simulations" width="100%"></a>
</p>

<p align="center">
  <img src="web/badges/determinism.svg" alt="determinism: by construction">
  <img src="web/badges/imports.svg" alt="imports: zero">
  <img src="web/badges/snapshot.svg" alt="snapshot: memcpy">
  <img src="web/badges/hosts.svg" alt="hosts: wasmtime, node, v8">
</p>

<p align="center">
  <a href="https://rjfwhite.github.io/cartridge/"><b>live demos</b></a> ·
  <a href="docs/FRAMEWORK.md"><b>the guide</b></a> ·
  <a href="docs/TAPE.md"><b>tape format</b></a> ·
  <a href="#quickstart"><b>quickstart</b></a>
</p>

**A framework for deterministic WASM simulations** — games, matching engines,
any replicated state machine. A pure (zero-import) `.wasm` module is the
entire logic; hosts for **Rust/wasmtime**, **Node**, and the **browser** drive
it with a tick-based input log. Determinism is enforced by construction, and
because all state lives in linear memory, snapshot / rollback / replication /
late-join are raw byte copies. The guide covers the ABI spec, host APIs, the
arcade protocol, cartridge-sealing recipes, and a patterns cookbook.

[![two deterministic Box3D worlds with prediction + rollback](docs/img/local-demo.png)](https://rjfwhite.github.io/cartridge/cartridges/box3d/site/local.html)

*Above: the local demo — authoritative world (left) and a client predicting
through 333ms of simulated latency (right), meteor incoming. Below: the
networked demo late-joining a live arcade's world via snapshot transfer.*

[![networked client late-joined into an arcade world](docs/img/online-demo.png)](http://153.92.221.49/cartridges/box3d/site/)

```
step(state, inputs[tick]) -> (state', events)
truth = (module hash, seed, input log) — everything else is derived
```

## The games

Every game below is a sealed cartridge — the whole sim is one pure `.wasm`
module, and every browser tab runs it in full, verifying the arcade's hashes.

The games are networked, so they play on the live arcade server
(`153.92.221.49`, plain http for now); the [demo gallery](https://rjfwhite.github.io/cartridge/)
on GitHub Pages hosts the offline demos and links out to the games.

| [![SHIELDWALL](web/thumbs/shieldwall.jpg)](http://shieldwall.153.92.221.49.nip.io/?room=thefield) | [![PILLDRIVER](web/thumbs/pilldriver.jpg)](http://pilldriver.153.92.221.49.nip.io/?room=botmatch) | [![ORBS](web/thumbs/orbs.jpg)](http://153.92.221.49/cartridges/lua/site/) |
|:--:|:--:|:--:|
| **SHIELDWALL** — 1000v1000 on one field | **PILLDRIVER** — capsule sumo, falling floor | **ORBS** — the whole game is Lua 5.4 |

## Layout

```
crates/cartridge-console/    Rust crate: Replica, SnapshotRing, deterministic_engine
crates/cartridge-arcade/     networked tick authority (deadline | lockstep modes)
crates/cartridge-tape/       .tape replay format (input log + snapshots)
js/                          npm-shaped JS package: Replica, PredictedSession, ArcadeClient
cartridges/<name>/           each game: sim source + site/ (its own website —
                             index.html, PWA manifest, renderer, built .wasm)
crates/cartridge-console/examples native demo binaries (replication / desync / rollback)
web/                         the gallery: fetches each game site's manifest
docs/                        FRAMEWORK.md, TAPE.md — the full guides
```

## Quickstart

```sh
# fetch the WASI SDK toolchain (one-time, ~335MB), then build the physics cartridge
./scripts/fetch-toolchain.sh
./cartridges/box3d/build.sh

# native demos: replication, desync detection, rollback — prints hashes
cargo run -p cartridge-console --release --example box3d

# same scenarios in V8 — hashes MUST match the native output
node js/test.mjs cartridges/box3d/site/box3d.wasm

# local browser demo (two side-by-side worlds, latency slider, rollback)
python3 -m http.server 8631        # from the repo root
# open http://localhost:8631/cartridges/box3d/site/local.html

# networked demo: arcade + as many browser tabs as you like
cargo run -p cartridge-arcade --release -- --wasm cartridges/box3d/site/box3d.wasm
# open http://localhost:8631/cartridges/box3d/site/ in multiple tabs
node js/online-smoke.mjs           # or: automated 2-client end-to-end test
```

## Verified cross-engine determinism

Same module bytes, same 600-tick scripted scenario, different WASM engines —
214 rigid bodies of floating-point 3D physics (broadphase, constraint solver,
quaternion integration):

| | wasmtime (Cranelift) | V8 (Node 25 / Chrome) |
|---|---|---|
| state hash | `8265a4bd` | `8265a4bd` |
| full 27MB memory hash | `f07f2b66` | `f07f2b66` |

Every byte of linear memory identical — C heap, allocator free lists, and
all. The native rollback demo converges bit-identically after 75 rollbacks;
the two-client networked smoke test late-joins from a snapshot and verifies
every tick against the arcade's hashes.

## What the demos show

- `cartridges/sumo/site/` — **PILLDRIVER**, the first real game: 4-player
  capsule sumo on a floor that falls away, with rounds, scores, and a kill
  feed. The site hosts its own 650KB wasm and creates arcade rooms with
  `?module=<its own URL>` — a complete game as one URL.
- `cartridges/box3d/site/local.html` — authoritative world and predicted world side by side;
  drag latency to 1s and watch rollback corrections rearrange the debris
  field while your own cube stays responsive. Collisions emit cartridge events
  (hit point + approach speed), drawn as expanding impact rings.
- `cartridges/box3d/site/index.html` — the same thing over a real network: the
  arcade (Rust) seals input frames and ships per-tick hashes; each browser
  tab claims a player slot and late-joins via snapshot transfer.
- `cartridges/minimal-rust/site/` — the original minimal 2D Rust-cartridge demo.
- `web/index.html` — the gallery: each game is its own site with a PWA
  manifest carrying a `"cartridge"` member; the gallery is just a list of
  URLs that fetches and renders them.
- `cargo run -p cartridge-console --release --example box3d` — replication (two replicas,
  hash-identical every tick), desync detection (one flipped input bit caught
  at the exact tick), rollback (bit-identical convergence, C heap and all).

## Vendored code & licenses

- `vendor/box3d-catto` — [erincatto/box3d](https://github.com/erincatto/box3d),
  tracked at upstream main, unmodified; sealed for pure-WASM via two shim
  files in `cartridges/box3d/`.
- `vendor/box3d.js` — [isaac-mason/box3d.js](https://github.com/isaac-mason/box3d.js),
  reference only.
- `vendor/wasi-sdk-*` — the WASI SDK toolchain used to build C/C++ cartridges.
