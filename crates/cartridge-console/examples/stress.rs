//! Worst-case tick-cost benchmark for a cartridge: walks a player into the
//! debris field, holds a full vortex charge, releases, and reports per-phase
//! step times. Run on the deployment host to size the arcade's headroom:
//!
//!   cargo run -p cartridge-console --release --example stress [cartridge.wasm]

use cartridge_console::{deterministic_engine, Replica};

fn main() -> anyhow::Result<()> {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "cartridges/sumo/site/sumo.wasm".into());
    let engine = deterministic_engine()?;
    let module = wasmtime::Module::from_file(&engine, &path)?;
    let mut sim = Replica::new(&engine, &module)?;
    sim.init(42);
    let players = sim.input_len();

    // player 0 drives; the rest of the room idles (worst-case contact chaos
    // comes from the debris field, not from the other slots)
    let mut phase = |label: &str, n: usize, p0: u8| {
        let mut frame = vec![0u8; players];
        frame[0] = p0;
        let mut worst = 0.0f64;
        let t0 = std::time::Instant::now();
        for _ in 0..n {
            let t1 = std::time::Instant::now();
            sim.step(&frame).unwrap();
            let ms = t1.elapsed().as_secs_f64() * 1000.0;
            if ms > worst {
                worst = ms;
            }
        }
        let avg = t0.elapsed().as_secs_f64() * 1000.0 / n as f64;
        println!("{label:<20} avg {avg:6.2}ms  worst {worst:6.1}ms");
    };

    phase("settle", 150, 0);
    phase("walk to pyramids", 60, 0x18);
    phase("charging (pull)", 180, 0x01);
    phase("collapse 0-2s", 120, 0);
    phase("collapse 2-5s", 180, 0);
    phase("settled", 120, 0);
    Ok(())
}
