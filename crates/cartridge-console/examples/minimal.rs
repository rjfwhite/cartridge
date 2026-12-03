//! Demo binary for the minimal Rust cartridge (cartridges/minimal-rust/site/minimal.wasm): replication and
//! event reading through the cartridge-console API. The heavier demos (desync,
//! rollback) live in `--bin box3d` and work against any cartridge cartridge.

use anyhow::Result;
use cartridge_console::wasmtime::Module;
use cartridge_console::{deterministic_engine, fnv32, Replica};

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

fn main() -> Result<()> {
    let engine = deterministic_engine()?;
    let wasm_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "cartridges/minimal-rust/site/minimal.wasm".to_string());
    let module = Module::from_file(&engine, &wasm_path)?;
    println!("module: {wasm_path}");
    println!("module hash: {:08x}\n", fnv32(&std::fs::read(&wasm_path)?));

    let mut a = Replica::new(&engine, &module)?;
    let mut b = Replica::new(&engine, &module)?;
    a.init(42);
    b.init(42);

    // events are part of the deterministic output: log every record so the
    // JS host (node js/test.mjs cartridges/minimal-rust/site/minimal.wasm) can print the same hash
    let mut total_events = 0u32;
    let mut event_log: Vec<u8> = Vec::new();
    for t in 0..600u32 {
        let inputs: Vec<u8> = (0..4).map(|p| scripted_input(t, p)).collect();
        let n = a.step(&inputs)?;
        b.step(&inputs)?;
        assert_eq!(a.state_hash(), b.state_hash(), "diverged at tick {t}");
        for payload in a.events(n)? {
            match payload[0] {
                // kind u8, player u8, pellet u16, score u32
                1 => println!(
                    "tick {t}: P{} ate pellet {} (score {})",
                    payload[1],
                    u16::from_le_bytes(payload[2..4].try_into()?),
                    u32::from_le_bytes(payload[4..8].try_into()?)
                ),
                // kind u8, pellet u16, x i32, y i32
                2 => println!(
                    "tick {t}: pellet {} respawned at ({}, {})",
                    u16::from_le_bytes(payload[1..3].try_into()?),
                    i32::from_le_bytes(payload[3..7].try_into()?) >> 16,
                    i32::from_le_bytes(payload[7..11].try_into()?) >> 16
                ),
                k => println!("tick {t}: unknown event kind {k} ({} bytes)", payload.len()),
            }
            event_log.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            event_log.extend_from_slice(payload);
            total_events += 1;
        }
    }

    println!("\n600 ticks, {total_events} events, replicas hash-identical every tick");
    println!("state hash      : {:08x}", a.state_hash());
    println!("full memory hash: {:08x}", a.full_memory_hash());
    println!("events hash     : {:08x}", fnv32(&event_log));
    Ok(())
}
