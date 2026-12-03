//! cartridge arcade — the one non-replicated role in the system.
//!
//! A multi-room tick authority: each room owns its own deterministic world
//! (a wasmtime Replica), tick clock, and player slots. The room is chosen by
//! the WebSocket URL path (`ws://host:8632/myroom`; `/` means "lobby") and is
//! created on first join. Every room derives its seed from the base seed and
//! its name, so different rooms are different worlds. Rooms that sit empty
//! for `--idle-secs` are reaped; their worlds are recomputable from
//! (module, seed, input log) anyway.
//!
//! Rooms can run **custom cartridges**: the creator's join URL may carry
//! `?module=<url>` and the arcade fetches, compiles, and caches that
//! module for the room (http/https, or a repo-relative path for local
//! testing). Safety comes from the cartridge contract itself — instantiation
//! with zero imports is the purity check, so a fetched module has no
//! syscalls, no clock, no filesystem — plus a per-room linear-memory cap
//! (`--max-cartridge-mb`). The room's player count is the cartridge's own
//! `input_len`. Known limit: a hostile `step()` that never returns wedges
//! that room's thread (epoch interruption is the production answer).
//!
//! Per room the arcade owns the tick clock, orders player inputs into
//! sealed frames, steps the authoritative sim, and broadcasts
//! `{tick, frame, hash}` to that room's clients. Late joiners get the current
//! memory snapshot (snapshot = linear memory).
//!
//! Networking modes (global, all rooms):
//!   deadline  (default) — fixed tick rate; a player's input for tick T is
//!               whatever the arcade last heard by the deadline (hold-last).
//!               Nobody waits; laggy players bear their own lag. Pair with
//!               client-side prediction + rollback (js PredictedSession).
//!   lockstep  — tick T seals only when every occupied slot has submitted an
//!               input tagged for T. Zero misprediction, classic RTS feel,
//!               stalls on the slowest player. Pair with input delay.
//!
//! Run:
//!   cargo run -p cartridge-arcade --release -- \
//!     --wasm cartridges/box3d/site/box3d.wasm --port 8632 --hz 60 --seed 42 --mode deadline \
//!     --max-rooms 16 --idle-secs 30 --max-cartridge-mb 64
//!
//! Protocol (WebSocket; the URL path is the room, `?module=` a custom cartridge):
//!   -> {"type":"welcome","room":"lobby","slot":0,"seed":42,"tick":123,
//!       "mode":"deadline","hz":60,"players":4,"module":null,"module_hash":755184208,
//!       "snapshot_bytes":27155168,"snapshot_deflate_bytes":812345}
//!   -> <binary> * N                 raw-deflate snapshot of memory at `tick`,
//!                                   chunked; done when snapshot_deflate_bytes
//!                                   have arrived (fields and chunks omitted
//!                                   entirely at tick -1: fresh world). The
//!                                   snapshot is served from a per-room cache
//!                                   (may be up to SNAPSHOT_MAX_AGE ticks old);
//!                                   the sealed frames since it are replayed
//!                                   right after the chunks.
//!   <- {"type":"input","tick":124,"input":5}
//!
//! Unoccupied slots are sealed as 0x80 (bit7 = the "vacant" convention):
//! cartridges may park vacant players; box3d-style cartridges that only read
//! low bits are unaffected.
//!   -> {"type":"frame","tick":124,"frame":[5,0,3,0],"hash":1234567890}
//!   -> {"type":"error","error":"..."}   join refused (bad room/module, room limit)
//!
//! A plain HTTP GET (no websocket upgrade) on the same port answers with a
//! JSON listing of active rooms — the room-browser endpoint:
//!   {"rooms":[{"room":"lobby","tick":123,"players":2,"slots":4,
//!              "module":null,"module_hash":755184208}], "hz":60,"mode":"deadline"}

use anyhow::Result;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{Request, Response};
use tungstenite::{accept_hdr, Message};
use cartridge_console::wasmtime::{Engine, Module};
use cartridge_console::{deterministic_engine, fnv32, Replica};

const MAX_MODULE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PLAYERS: usize = 2048; // SHIELDWALL at 1000v1000: two thousand slots per room

/// The input byte sealed for a slot with no client connected. Bit7 is the
/// framework's "vacant" convention: cartridges that care (sumo parks vacant
/// players) read it; cartridges that don't (box3d uses bits 0..4) never see
/// it. Slots flip to 0 the moment a client occupies them.
const VACANT_INPUT: u8 = 0x80;

/// Late-join snapshots are served from a per-room cache: deflating a big
/// world once per join melts the CPU under a join storm (the 100-player
/// experiment: 99 joins x 40MB deflate = the tick loop starved for ~20s).
/// A cached snapshot up to SNAPSHOT_MAX_AGE ticks old is reused, topped up
/// with the sealed frames after it from the room's recent-frame ring.
const SNAPSHOT_MAX_AGE: i64 = 300;
const RECENT_FRAMES: usize = 1200;

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Deadline,
    Lockstep,
}

#[derive(Clone)]
struct Config {
    seed: u32,
    hz: u64,
    mode: Mode,
    mode_name: &'static str,
    idle_secs: u64,
    max_rooms: usize,
    max_cartridge_bytes: usize,
}

/// A compiled, validated cartridge a room can run.
struct RoomModule {
    spec: Option<String>, // None = the --wasm default; Some(url-or-path) otherwise
    hash: u32,            // fnv32 of the module bytes — clients verify against this
    players: usize,       // the cartridge's input_len: one input byte per player
    module: Module,
}

struct SlotState {
    occupied: bool,
    last_input: u8,
    submitted_for: i64, // highest tick this slot has submitted (lockstep)
}

struct ClientHandle {
    id: u64,
    tx: mpsc::Sender<Message>,
}

/// Everything shared between a room's tick thread and its clients' threads —
/// exactly the state `main` owned when the arcade was single-room.
struct Room {
    name: String,
    seed: u32,
    module: Arc<RoomModule>,
    // room initialization data, set at creation (?config=...): an opaque
    // `key=value&...` string written into the cartridge's config region
    // before init by EVERY replica (arcade and clients alike, via the
    // welcome). Part of room identity, like the seed.
    config: Option<String>,
    players: usize, // slot count AFTER config (may differ from module.players)
    tick: AtomicI64, // published by the tick loop for the rooms listing
    slots: Mutex<Vec<SlotState>>,
    clients: Mutex<Vec<ClientHandle>>,
    snapshot_req: Mutex<Vec<mpsc::Sender<(i64, Vec<u8>)>>>,
    // the deflated late-join snapshot, shared across a join burst. The lock
    // is held across refresh on purpose: concurrent joiners wait for the
    // first one's compression instead of each doing their own.
    snap_cache: Mutex<Option<SnapCache>>,
    // sealed frames after the cached snapshot, replayed to late joiners
    recent: Mutex<VecDeque<(i64, Message)>>,
}

#[derive(Clone)]
struct SnapCache {
    tick: i64,
    raw_len: usize,
    deflated: Arc<Vec<u8>>,
}

type Registry = Mutex<HashMap<String, Arc<Room>>>;
type ModuleCache = Mutex<HashMap<String, Arc<RoomModule>>>;

struct Shared {
    registry: Registry,
    modules: ModuleCache, // custom modules by spec, so N rooms fetch/compile once
    default_module: Arc<RoomModule>,
    engine: Engine,
    cfg: Config,
}

fn arg(name: &str, default: &str) -> String {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
        .unwrap_or_else(|| default.to_string())
}

fn main() -> Result<()> {
    let wasm_path = arg("--wasm", "cartridges/box3d/site/box3d.wasm");
    let port: u16 = arg("--port", "8632").parse()?;
    let mode = match arg("--mode", "deadline").as_str() {
        "lockstep" => Mode::Lockstep,
        _ => Mode::Deadline,
    };
    let cfg = Config {
        seed: arg("--seed", "42").parse()?,
        hz: arg("--hz", "60").parse()?,
        mode,
        mode_name: if mode == Mode::Lockstep { "lockstep" } else { "deadline" },
        idle_secs: arg("--idle-secs", "30").parse()?,
        max_rooms: arg("--max-rooms", "16").parse()?,
        max_cartridge_bytes: arg("--max-cartridge-mb", "64").parse::<usize>()? * 1024 * 1024,
    };

    let engine = deterministic_engine()?;
    let default_bytes = std::fs::read(&wasm_path)?;
    let default_module = validate_module(None, &default_bytes, &engine, &cfg)
        .map_err(|e| anyhow::anyhow!("default module {wasm_path}: {e}"))?;

    let shared = Arc::new(Shared {
        registry: Mutex::new(HashMap::new()),
        modules: Mutex::new(HashMap::new()),
        default_module,
        engine,
        cfg: cfg.clone(),
    });

    let listener = TcpListener::bind(("0.0.0.0", port))?;
    println!(
        "arcade: ws://localhost:{port}/<room>[?module=<url>]  mode={} hz={} seed={}",
        cfg.mode_name, cfg.hz, cfg.seed
    );
    println!(
        "default module: {wasm_path} (hash {:08x}, {} players); rooms: up to {}, cartridge memory <= {} MB, reaped after {}s idle",
        shared.default_module.hash,
        shared.default_module.players,
        cfg.max_rooms,
        cfg.max_cartridge_bytes / (1024 * 1024),
        cfg.idle_secs
    );

    let mut next_id = 0u64;
    for stream in listener.incoming().flatten() {
        next_id += 1;
        let id = next_id;
        let shared = Arc::clone(&shared);
        std::thread::spawn(move || {
            let _ = client_thread(id, stream, shared);
        });
    }
    Ok(())
}

/// `/` -> "lobby"; otherwise the path must be one short, safe segment.
fn room_name_from_path(path: &str) -> Result<String, String> {
    let name = path.trim_matches('/');
    if name.is_empty() {
        return Ok("lobby".to_string());
    }
    let valid = name.len() <= 32
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if valid {
        Ok(name.to_string())
    } else {
        Err(format!("invalid room name {name:?} (want [a-zA-Z0-9_-], max 32 chars)"))
    }
}

/// Minimal percent-decoding for the `module=` query value.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn module_spec_from_query(query: Option<&str>) -> Option<String> {
    query?
        .split('&')
        .find_map(|kv| kv.strip_prefix("module="))
        .map(percent_decode)
        .filter(|s| !s.is_empty())
}

/// Fetch the module bytes for a spec: http(s) URL, or a repo-relative path
/// (a local-testing convenience; no absolute paths, no parent traversal).
fn fetch_module_bytes(spec: &str) -> Result<Vec<u8>, String> {
    if spec.starts_with("http://") || spec.starts_with("https://") {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .build();
        let resp = agent.get(spec).call().map_err(|e| format!("fetch {spec}: {e}"))?;
        let mut bytes = Vec::new();
        resp.into_reader()
            .take(MAX_MODULE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("read {spec}: {e}"))?;
        if bytes.len() as u64 > MAX_MODULE_BYTES {
            return Err(format!("module at {spec} exceeds {} MB", MAX_MODULE_BYTES / (1024 * 1024)));
        }
        Ok(bytes)
    } else if spec.starts_with('/') || spec.contains("..") {
        Err(format!("module spec {spec:?} must be an http(s) URL or a repo-relative path"))
    } else {
        std::fs::read(spec).map_err(|e| format!("read {spec}: {e}"))
    }
}

/// Compile and validate cartridge bytes: pure (zero imports), inits under the
/// memory cap, and has a sane player count. Returns the room-ready module.
fn validate_module(
    spec: Option<String>,
    bytes: &[u8],
    engine: &Engine,
    cfg: &Config,
) -> Result<Arc<RoomModule>, String> {
    let hash = fnv32(bytes);
    let module = Module::new(engine, bytes).map_err(|e| format!("compile failed: {e}"))?;
    // the probe IS the security check: instantiation fails unless the module
    // has zero imports, and init must fit inside the memory cap
    let mut probe = Replica::with_memory_limit(engine, &module, Some(cfg.max_cartridge_bytes))
        .map_err(|e| format!("rejected: {e}"))?;
    probe.try_init(cfg.seed).map_err(|e| format!("init failed: {e}"))?;
    let players = probe.input_len();
    if players == 0 || players > MAX_PLAYERS {
        return Err(format!("cartridge input_len {players} out of range (1..={MAX_PLAYERS})"));
    }
    Ok(Arc::new(RoomModule { spec, hash, players, module }))
}

/// Resolve a module spec to a compiled module, through the cache. Runs
/// outside every lock except the cache's — fetching/compiling must not
/// stall joins to existing rooms.
fn resolve_module(spec: &str, shared: &Arc<Shared>) -> Result<Arc<RoomModule>, String> {
    if let Some(m) = shared.modules.lock().unwrap().get(spec) {
        return Ok(Arc::clone(m));
    }
    let bytes = fetch_module_bytes(spec)?;
    let module = validate_module(Some(spec.to_string()), &bytes, &shared.engine, &shared.cfg)?;
    println!(
        "module {spec}: fetched and validated (hash {:08x}, {} players)",
        module.hash, module.players
    );
    shared
        .modules
        .lock()
        .unwrap()
        .entry(spec.to_string())
        .or_insert_with(|| Arc::clone(&module));
    Ok(module)
}

/// Look up or create the room AND register the client in it, all under the
/// registry lock. The reaper takes the same lock before killing a room, so a
/// client can never register into a room that is being torn down.
/// `module` is used only if this join creates the room.
fn join_room(
    shared: &Arc<Shared>,
    name: &str,
    client_id: u64,
    module: Arc<RoomModule>,
    quiet: bool,
    config: Option<String>,
) -> Result<(Arc<Room>, i64, mpsc::Receiver<Message>), String> {
    let mut rooms = shared.registry.lock().unwrap();
    let room = match rooms.get(name) {
        Some(r) => Arc::clone(r),
        None => {
            if rooms.len() >= shared.cfg.max_rooms {
                return Err(format!("room limit reached ({} rooms)", shared.cfg.max_rooms));
            }
            let seed = shared.cfg.seed ^ fnv32(name.as_bytes());
            // with room config the slot count can differ from the module
            // default: probe a configured replica for the real input_len
            let players = match &config {
                Some(c) => {
                    let mut probe = Replica::with_memory_limit(
                        &shared.engine,
                        &module.module,
                        Some(shared.cfg.max_cartridge_bytes),
                    )
                    .map_err(|e| format!("{e:#}"))?;
                    probe.set_config(c.as_bytes()).map_err(|e| format!("room config rejected: {e:#}"))?;
                    probe.try_init(seed).map_err(|e| format!("configured init failed: {e:#}"))?;
                    let p = probe.input_len();
                    if p < 1 || p > MAX_PLAYERS {
                        return Err(format!("configured input_len {p} out of range (1..={MAX_PLAYERS})"));
                    }
                    p
                }
                None => module.players,
            };
            let room = Arc::new(Room {
                name: name.to_string(),
                seed,
                config,
                players,
                tick: AtomicI64::new(0),
                slots: Mutex::new(
                    (0..players)
                        .map(|_| SlotState { occupied: false, last_input: VACANT_INPUT, submitted_for: -1 })
                        .collect(),
                ),
                module,
                clients: Mutex::new(Vec::new()),
                snapshot_req: Mutex::new(Vec::new()),
                snap_cache: Mutex::new(None),
                recent: Mutex::new(VecDeque::new()),
            });
            rooms.insert(name.to_string(), Arc::clone(&room));
            {
                let room = Arc::clone(&room);
                let shared = Arc::clone(shared);
                std::thread::spawn(move || room_thread(room, shared));
            }
            room
        }
    };

    // claim a player slot (observers get slot -1) and register for broadcasts
    // BEFORE the snapshot is taken so no frame is missed; the client drops
    // frames <= the snapshot tick
    let slot: i64 = {
        let mut slots = room.slots.lock().unwrap();
        match slots.iter_mut().enumerate().find(|(_, s)| !s.occupied) {
            Some((i, s)) => {
                s.occupied = true;
                s.last_input = 0;
                s.submitted_for = -1;
                i as i64
            }
            None => -1,
        }
    };
    let (tx, rx) = mpsc::channel::<Message>();
    // ?quiet=1 clients (sim-less bot swarms) send inputs but never subscribe
    // to frame broadcasts: at 2000 bots the fan-out alone is ~140MB/s of
    // loopback, and the bots throw every frame away. Deadline rooms latch
    // inputs regardless, so an unsubscribed sender still plays.
    if !quiet {
        room.clients.lock().unwrap().push(ClientHandle { id: client_id, tx });
    }
    Ok((room, slot, rx))
}

/// One room's tick loop — owns that room's sim; no locks around stepping.
fn room_thread(room: Arc<Room>, shared: Arc<Shared>) {
    let cfg = &shared.cfg;
    let sim = Replica::with_memory_limit(&shared.engine, &room.module.module, Some(cfg.max_cartridge_bytes))
        .and_then(|mut sim| {
            if let Some(c) = &room.config {
                sim.set_config(c.as_bytes())?;
            }
            sim.try_init(room.seed).map(|_| sim)
        });
    let mut sim = match sim {
        Ok(sim) => sim,
        Err(e) => {
            // validated at resolve time, so this is exceptional (e.g. OOM)
            eprintln!("room {}: failed to start world: {e}", room.name);
            shared.registry.lock().unwrap().remove(&room.name);
            return;
        }
    };
    println!(
        "room {}: world started (seed {}, module hash {:08x})",
        room.name, room.seed, room.module.hash
    );

    let tick_len = Duration::from_micros(1_000_000 / cfg.hz);
    let mut next_tick_at = Instant::now() + tick_len;
    let mut tick: i64 = 0;
    let mut empty_since: Option<Instant> = None;

    let mut prev_frame: Option<Vec<u8>> = None; // last sealed frame, for delta broadcasts
    'ticks: loop {
        // reap: empty for idle_secs -> remove from the registry and exit.
        // The decision is re-checked under the registry lock, which join_room
        // also holds while registering, so joins and reaps cannot race.
        // idle = no broadcast subscribers AND no occupied slots: quiet
        // clients (bot swarms) never subscribe, but they hold slots — a room
        // full of fighting bots is not idle
        let is_idle = || {
            room.clients.lock().unwrap().is_empty()
                && room.slots.lock().unwrap().iter().all(|s| !s.occupied)
        };
        if is_idle() {
            let t0 = *empty_since.get_or_insert_with(Instant::now);
            if t0.elapsed() >= Duration::from_secs(cfg.idle_secs) {
                let mut rooms = shared.registry.lock().unwrap();
                if is_idle() {
                    rooms.remove(&room.name);
                    println!("room {}: idle {}s, reaped at tick {tick}", room.name, cfg.idle_secs);
                    return;
                }
                empty_since = None; // someone joined while we were deciding
            }
        } else {
            empty_since = None;
        }

        // serve snapshot requests (late join) at a consistent boundary
        for reply in room.snapshot_req.lock().unwrap().drain(..) {
            let _ = reply.send((tick - 1, sim.snapshot()));
        }

        // seal the frame for this tick
        let frame: Vec<u8> = match cfg.mode {
            Mode::Deadline => {
                std::thread::sleep(next_tick_at.saturating_duration_since(Instant::now()));
                next_tick_at += tick_len;
                room.slots.lock().unwrap().iter().map(|s| s.last_input).collect()
            }
            Mode::Lockstep => {
                // wait until every occupied slot has submitted for this tick;
                // with no occupied slots the world idles (does not tick) so
                // reaping and snapshots stay responsive
                loop {
                    {
                        let slots = room.slots.lock().unwrap();
                        let any = slots.iter().any(|s| s.occupied);
                        if !any {
                            drop(slots);
                            next_tick_at = Instant::now() + tick_len;
                            std::thread::sleep(Duration::from_millis(5));
                            continue 'ticks;
                        }
                        if slots.iter().filter(|s| s.occupied).all(|s| s.submitted_for >= tick) {
                            break;
                        }
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                std::thread::sleep(next_tick_at.saturating_duration_since(Instant::now()));
                next_tick_at += tick_len;
                room.slots.lock().unwrap().iter().map(|s| s.last_input).collect()
            }
        };

        if sim.step(&frame).is_err() {
            eprintln!("room {}: cartridge trapped at tick {tick}, tearing down", room.name);
            shared.registry.lock().unwrap().remove(&room.name);
            return;
        }
        let hash = sim.state_hash();

        // the live broadcast is DELTA-ONLY: the slots whose byte changed since
        // the previous sealed frame ("d":[[slot,byte],...]). Clients latch and
        // reconstruct; the per-tick state hash verifies the reconstruction.
        // The recent ring (late-join catch-up) keeps FULL frames: every
        // subscriber is anchored with one at join, and deltas apply from there.
        // There is deliberately NO periodic keyframe: determinism needs the
        // COMPLETE sealed history, so a client that truly loses a frame can
        // never be healed by a later full frame — the only recovery is a
        // rejoin (fresh snapshot). Redundancy here would be dead weight.
        let full = Message::Text(
            json!({ "type": "frame", "tick": tick, "frame": frame, "hash": hash }).to_string(),
        );
        let live = match &prev_frame {
            Some(prev) if prev.len() == frame.len() => {
                let d: Vec<(usize, u8)> = frame
                    .iter()
                    .enumerate()
                    .filter(|(i, v)| prev[*i] != **v)
                    .map(|(i, v)| (i, *v))
                    .collect();
                Message::Text(
                    json!({ "type": "frame", "tick": tick, "hash": hash, "d": d }).to_string(),
                )
            }
            _ => full.clone(),
        };
        prev_frame = Some(frame);
        room.clients.lock().unwrap().retain(|c| c.tx.send(live.clone()).is_ok());
        {
            let mut recent = room.recent.lock().unwrap();
            recent.push_back((tick, full));
            if recent.len() > RECENT_FRAMES {
                recent.pop_front();
            }
        }
        tick += 1;
        room.tick.store(tick, Ordering::Relaxed);
    }
}

/// The late-join snapshot, through the room's cache. A fresh-enough cached
/// snapshot (the recent-frame ring can top it up) is returned as-is; else
/// the tick thread is asked for a raw snapshot, deflated HERE (client
/// thread), and cached. The cache lock is held across the refresh so a join
/// storm compresses once, not once per joiner. Returns None for a
/// fresh world (tick -1): nothing to send, the client inits from the seed.
fn room_snapshot(room: &Arc<Room>) -> Result<Option<SnapCache>> {
    let mut cache = room.snap_cache.lock().unwrap();
    let now = room.tick.load(Ordering::Relaxed);
    if let Some(c) = &*cache {
        if now - c.tick <= SNAPSHOT_MAX_AGE {
            return Ok(Some(c.clone()));
        }
    }
    let (snap_tx, snap_rx) = mpsc::channel();
    room.snapshot_req.lock().unwrap().push(snap_tx);
    let (tick, raw) = snap_rx.recv()?;
    if tick < 0 {
        return Ok(None);
    }
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(&raw)?;
    let c = SnapCache { tick, raw_len: raw.len(), deflated: Arc::new(enc.finish()?) };
    *cache = Some(c.clone());
    Ok(Some(c))
}

/// Peek the request head without consuming it (so the websocket handshake
/// still sees every byte). Returns what arrived within ~500ms.
fn peek_head(stream: &TcpStream) -> Vec<u8> {
    let mut buf = [0u8; 4096];
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        match stream.peek(&mut buf) {
            Ok(0) => return Vec::new(), // closed before sending anything
            Ok(n) if buf[..n].windows(4).any(|w| w == b"\r\n\r\n") => return buf[..n].to_vec(),
            Ok(n) if Instant::now() >= deadline => return buf[..n].to_vec(),
            _ => {} // partial head or WouldBlock: keep waiting
        }
        if Instant::now() >= deadline {
            return Vec::new();
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn is_websocket_upgrade(head: &[u8]) -> bool {
    let s = String::from_utf8_lossy(head).to_ascii_lowercase();
    s.contains("upgrade:") && s.contains("websocket")
}

/// The room-browser endpoint: plain GETs get a JSON listing of active rooms.
fn serve_rooms_listing(mut stream: TcpStream, shared: &Arc<Shared>) {
    let rooms: Vec<Value> = shared
        .registry
        .lock()
        .unwrap()
        .values()
        .map(|room| {
            let occupied = room.slots.lock().unwrap().iter().filter(|s| s.occupied).count();
            json!({
                "room": room.name, "tick": room.tick.load(Ordering::Relaxed),
                "players": occupied, "slots": room.players,
                "module": room.module.spec, "module_hash": room.module.hash,
            })
        })
        .collect();
    let body =
        json!({ "rooms": rooms, "hz": shared.cfg.hz, "mode": shared.cfg.mode_name }).to_string();
    let resp = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\naccess-control-allow-origin: *\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
}

fn client_thread(id: u64, stream: TcpStream, shared: Arc<Shared>) -> Result<()> {
    // generous timeout THROUGH the handshake: with the tight input-loop
    // timeout set here instead, any upgrade whose bytes straddled a 2ms read
    // window was dropped — which silently bounced joins under load and would
    // bounce real WAN clients at random. The 2ms loop timeout is applied
    // AFTER the websocket is established.
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_nodelay(true)?;

    // plain HTTP (no websocket upgrade) is the room-browser listing
    if !is_websocket_upgrade(&peek_head(&stream)) {
        serve_rooms_listing(stream, &shared);
        return Ok(());
    }

    // the room is the URL path of the handshake; ?module= picks the cartridge
    // when this join creates the room (the callback must be 'static, hence
    // the shared cell)
    let uri_cell = Arc::new(Mutex::new((String::new(), None::<String>)));
    let uri_out = Arc::clone(&uri_cell);
    let mut ws = accept_hdr(stream, move |req: &Request, resp: Response| {
        *uri_out.lock().unwrap() = (
            req.uri().path().to_string(),
            req.uri().query().map(str::to_string),
        );
        Ok(resp)
    })?;
    // handshake done: now the tight timeout that keeps the input loop live
    ws.get_ref().set_read_timeout(Some(Duration::from_millis(2)))?;
    let (path, query) = uri_cell.lock().unwrap().clone();
    let has_flag = |flag: &str| {
        query
            .as_deref()
            .map_or(false, |q| q.split('&').any(|kv| kv == flag || kv == format!("{flag}=1")))
    };
    let quiet = has_flag("quiet");
    // room initialization data (only honored when this join CREATES the
    // room): short key=value string, conservative charset
    let config = query
        .as_deref()
        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("config=")))
        .map(percent_decode)
        .filter(|c| {
            !c.is_empty()
                && c.len() <= 200
                && c.chars().all(|ch| ch.is_ascii_alphanumeric() || "=&,._:-".contains(ch))
        });

    let joined = room_name_from_path(&path).and_then(|name| {
        // resolve the module BEFORE taking the registry lock — a slow fetch
        // must not stall other joins. Only needed if this join creates the
        // room; an existing room's module wins over the query param.
        let module = if shared.registry.lock().unwrap().contains_key(&name) {
            Arc::clone(&shared.default_module) // unused: room exists
        } else {
            match module_spec_from_query(query.as_deref()) {
                Some(spec) => resolve_module(&spec, &shared)?,
                None => Arc::clone(&shared.default_module),
            }
        };
        join_room(&shared, &name, id, module, quiet, config.clone())
    });
    let (room, slot, rx) = match joined {
        Ok(j) => j,
        Err(e) => {
            let _ = ws.send(Message::Text(json!({ "type": "error", "error": e }).to_string()));
            let _ = ws.close(None);
            return Ok(());
        }
    };
    // quiet clients receive no broadcasts, so their loop has nothing to relay:
    // a lazy read timeout instead of the 2ms relay poll. With 2000 bot threads
    // the 2ms wakeups alone (~1M/s) starved a 4-core box to 3 ticks/s.
    // Inbound inputs still process immediately — the timeout is a max wait.
    if quiet {
        ws.get_ref().set_read_timeout(Some(Duration::from_millis(250)))?;
    }

    // ?nosnap=1: skip the late-join snapshot entirely. For sim-less clients
    // (bot swarms, probes) that never run the cartridge — the snapshot is
    // multi-MB per joiner and was the bottleneck when a thousand bots join.
    // Real prediction clients must NOT use this: they'd have no world state.
    let nosnap = query
        .as_deref()
        .map_or(false, |q| q.split('&').any(|kv| kv == "nosnap" || kv == "nosnap=1"));
    let snap = if nosnap { None } else { room_snapshot(&room)? };
    let snap_tick = if nosnap {
        room.tick.load(Ordering::Relaxed) - 1
    } else {
        snap.as_ref().map_or(-1, |s| s.tick)
    };

    let mut welcome = json!({
        "type": "welcome", "room": room.name, "slot": slot, "seed": room.seed,
        "tick": snap_tick, "mode": shared.cfg.mode_name, "hz": shared.cfg.hz,
        "players": room.players, "config": room.config,
        "module": room.module.spec, "module_hash": room.module.hash
    });
    if let Some(s) = &snap {
        welcome["snapshot_bytes"] = json!(s.raw_len);
        welcome["snapshot_deflate_bytes"] = json!(s.deflated.len());
    }
    ws.send(Message::Text(welcome.to_string()))?;
    if let Some(s) = &snap {
        // raw deflate — browsers inflate it natively via DecompressionStream;
        // chunked so clients can show progress
        const SNAPSHOT_CHUNK: usize = 256 * 1024;
        for chunk in s.deflated.chunks(SNAPSHOT_CHUNK) {
            ws.send(Message::Binary(chunk.to_vec()))?;
        }
        // the snapshot may be cached (older than the broadcasts this client
        // registered for): replay the sealed frames in between from the ring.
        // Overlap with live broadcasts is fine — clients drop stale ticks.
        let tail: Vec<Message> = room
            .recent
            .lock()
            .unwrap()
            .iter()
            .filter(|(t, _)| *t > s.tick)
            .map(|(_, m)| m.clone())
            .collect();
        for m in tail {
            ws.send(m)?;
        }
    }
    // delta baseline: live broadcasts are delta-only, so EVERY subscriber
    // (snapshot joiners and nosnap probes alike) is anchored with the newest
    // FULL frame from the ring before deltas apply — the client skips any
    // queued delta at or before this tick. This is the only full frame a
    // client ever gets live; a broken chain past it means rejoin.
    if !quiet {
        let baseline = room.recent.lock().unwrap().back().map(|(_, m)| m.clone());
        if let Some(m) = baseline {
            ws.send(m)?;
        }
    }
    println!("client {id}: joined room {} as slot {slot} at tick {snap_tick}", room.name);

    let result: Result<()> = (|| {
        loop {
            // drain outbound frames
            while let Ok(msg) = rx.try_recv() {
                ws.send(msg)?;
            }
            // read inputs (2ms timeout keeps the loop responsive)
            match ws.read() {
                Ok(Message::Text(text)) => {
                    let v: Value = serde_json::from_str(&text)?;
                    if v["type"] == "input" && slot >= 0 {
                        let input = v["input"].as_u64().unwrap_or(0) as u8;
                        let tick = v["tick"].as_i64().unwrap_or(-1);
                        let mut slots = room.slots.lock().unwrap();
                        let s = &mut slots[slot as usize];
                        s.last_input = input;
                        if tick > s.submitted_for {
                            s.submitted_for = tick;
                        }
                    }
                }
                Ok(Message::Close(_)) => break,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    })();

    // cleanup: free the slot (stamping it vacant), deregister
    if slot >= 0 {
        let mut slots = room.slots.lock().unwrap();
        slots[slot as usize].occupied = false;
        slots[slot as usize].last_input = VACANT_INPUT;
    }
    room.clients.lock().unwrap().retain(|c| c.id != id);
    println!("client {id}: disconnected (room {}, slot {slot})", room.name);
    result
}
