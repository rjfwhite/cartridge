//! Demo binary: the three cartridge demos against a physics cartridge
//! (default: cartridges/box3d/site/box3d.wasm — Erin Catto's Box3D).
//!
//!   1. replication      — two replicas, same input log, hash-identical
//!   2. desync detection — one flipped input bit caught at the exact tick
//!   3. rollback         — delayed-input client converges bit-identically
//!
//! The hashes printed by demo 1 must match `node js/test.mjs` (V8) and the
//! browser page — same module bytes, different WASM engines.

use anyhow::Result;
use cartridge_console::wasmtime::Module;
use cartridge_console::{deterministic_engine, fnv32, Replica, SnapshotRing};

const SEED: u32 = 42;
const TICKS: usize = 600;

fn scripted_input(tick: u32, player: u32) -> u8 {
    let mut x = (tick >> 3)
        .wrapping_mul(2654435761)
        .wrapping_add(player.wrapping_mul(0x9e3779b9))
        .wrapping_add(12345);
    x ^= x >> 16;
    x = x.wrapping_mul(0x45d9f3b);
    x ^= x >> 16;
    (x & 0xf) as u8
}

fn true_inputs(tick: u32, n: usize) -> Vec<u8> {
    (0..n as u32).map(|p| scripted_input(tick, p)).collect()
}

fn main() -> Result<()> {
    let engine = deterministic_engine()?;
    let wasm_path = std::env::args().nth(1).unwrap_or_else(|| "cartridges/box3d/site/box3d.wasm".into());
    let module = Module::from_file(&engine, &wasm_path)?;
    println!("module: {wasm_path}");
    println!("module hash: {:08x}\n", fnv32(&std::fs::read(&wasm_path)?));

    // -- demo 1: replication --------------------------------------------------
    println!("== demo 1: replication ({TICKS} ticks) ==");
    let mut a = Replica::new(&engine, &module)?;
    let mut b = Replica::new(&engine, &module)?;
    let n = a.input_len();
    a.init(SEED);
    b.init(SEED);
    println!("   memory size: {} bytes", a.memory_size());
    let mut total_events = 0u32;
    let mut event_log: Vec<u8> = Vec::new();
    for t in 0..TICKS {
        let inputs = true_inputs(t as u32, n);
        let n = a.step(&inputs)?;
        b.step(&inputs)?;
        assert_eq!(a.state_hash(), b.state_hash(), "replicas diverged at tick {t}");
        for payload in a.events(n)? {
            event_log.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            event_log.extend_from_slice(payload);
            total_events += 1;
        }
    }
    println!("   state hash      : {:08x}  (A == B every tick)", a.state_hash());
    println!("   full memory hash: {:08x}", a.full_memory_hash());
    println!("   events          : {total_events}, hash {:08x}", fnv32(&event_log));
    println!("   -> V8/browser must print the same values\n");

    // -- demo 2: desync detection ---------------------------------------------
    println!("== demo 2: desync detection (one input bit flipped at tick 300) ==");
    let mut c = Replica::new(&engine, &module)?;
    let mut d = Replica::new(&engine, &module)?;
    c.init(SEED);
    d.init(SEED);
    let mut first_divergence = None;
    for t in 0..TICKS {
        let inputs = true_inputs(t as u32, n);
        let mut corrupted = inputs.clone();
        if t == 300 {
            corrupted[2] ^= 0b0100;
        }
        c.step(&inputs)?;
        d.step(&corrupted)?;
        if first_divergence.is_none() && c.state_hash() != d.state_hash() {
            first_divergence = Some(t);
        }
    }
    println!("   first hash mismatch at tick: {:?}\n", first_divergence.unwrap());

    // -- demo 3: prediction + rollback (snapshot-ring architecture) ------------
    const DELAY: usize = 5;
    println!("== demo 3: prediction + rollback (remote inputs {DELAY} ticks late) ==");
    let mut server = Replica::new(&engine, &module)?;
    let mut client = Replica::new(&engine, &module)?;
    server.init(SEED);
    client.init(SEED);

    let mut ring = SnapshotRing::new(DELAY + 2);
    let n = client.input_len();
    let mut used: Vec<Vec<u8>> = Vec::new();
    let mut last_known = vec![0u8; n];
    let (mut rollbacks, mut resimmed) = (0u32, 0u32);

    for t in 0..TICKS {
        server.step(&true_inputs(t as u32, n))?;

        if t >= DELAY {
            let a = t - DELAY;
            let auth = true_inputs(a as u32, n);
            if used[a][1..] != auth[1..] {
                rollbacks += 1;
                ring.restore(a as u64, &mut client)?;
                for t2 in a..t {
                    ring.save(t2 as u64, &client);
                    let inp = if t2 == a {
                        auth.clone()
                    } else {
                        let mut v = auth.clone();
                        v[0] = scripted_input(t2 as u32, 0);
                        v
                    };
                    used[t2] = inp.clone();
                    client.step(&inp)?;
                    resimmed += 1;
                }
            }
            last_known = auth.clone();
        }

        ring.save(t as u64, &client);
        let mut inp = last_known.clone();
        inp[0] = scripted_input(t as u32, 0);
        used.push(inp.clone());
        client.step(&inp)?;
    }

    // end of session: reconcile the final DELAY ticks
    for a in (TICKS - DELAY)..TICKS {
        let auth = true_inputs(a as u32, n);
        if used[a][1..] != auth[1..] {
            rollbacks += 1;
            ring.restore(a as u64, &mut client)?;
            for t2 in a..TICKS {
                ring.save(t2 as u64, &client);
                let inp = true_inputs(t2 as u32, n);
                used[t2] = inp.clone();
                client.step(&inp)?;
                resimmed += 1;
            }
            break;
        }
    }

    println!("   rollbacks          : {rollbacks}");
    println!("   ticks re-simulated : {resimmed}");
    assert_eq!(server.state_hash(), client.state_hash());
    assert_eq!(server.full_memory_hash(), client.full_memory_hash());
    println!("   server == client   : state {:08x}, full memory {:08x}", server.state_hash(), server.full_memory_hash());
    println!("   -> bit-identical convergence after {rollbacks} rollbacks\n");

    println!("all demos passed");
    Ok(())
}
