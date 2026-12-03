//! A fleet of lightweight bots for arcade load testing — the Rust twin of
//! scripts/fleet.mjs, meant to run ON the deployment host so the bot
//! traffic (99 snapshot downloads + 99 frame streams) stays on loopback
//! instead of drowning whoever's uplink launched it.
//!
//!   cargo run -p cartridge-arcade --release --example fleet -- \
//!     ws://localhost:8632 century 99 100

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tungstenite::Message;

static SLOTTED: AtomicUsize = AtomicUsize::new(0);
static OBSERVERS: AtomicUsize = AtomicUsize::new(0);
static ERRORS: AtomicUsize = AtomicUsize::new(0);

fn bot(url: String, seed: u64, deadline: Instant) {
    let mut rng = seed | 1;
    let mut next = move || {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng
    };
    let (mut ws, _) = match tungstenite::connect(&url) {
        Ok(c) => c,
        Err(_) => {
            ERRORS.fetch_add(1, Ordering::Relaxed);
            return;
        }
    };
    // welcome arrives first; binary snapshot chunks and frames are drained
    let mut slot: i64 = -2;
    if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
        s.set_read_timeout(Some(Duration::from_millis(50))).ok();
    }
    let mut held = 0u32;
    let mut next_input_at = Instant::now();
    while Instant::now() < deadline {
        match ws.read() {
            Ok(Message::Text(t)) => {
                if slot == -2 {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                        if v["type"] == "welcome" {
                            slot = v["slot"].as_i64().unwrap_or(-1);
                            if slot >= 0 {
                                SLOTTED.fetch_add(1, Ordering::Relaxed);
                            } else {
                                OBSERVERS.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    }
                }
            }
            Ok(_) => {} // snapshot chunks / frames: ignored
            Err(tungstenite::Error::Io(e))
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => {
                ERRORS.fetch_add(1, Ordering::Relaxed);
                return;
            }
        }
        // human-ish play: change direction every 300-700ms, occasional
        // vortex holds (bit0 held for a stretch, then released)
        if slot >= 0 && Instant::now() >= next_input_at {
            let mut input = (next() as u8) & 0x1e;
            if held > 0 {
                input |= 1;
                held -= 1;
            } else if next() % 25 == 0 {
                held = 2 + (next() % 6) as u32;
            }
            let msg = format!("{{\"type\":\"input\",\"tick\":0,\"input\":{input}}}");
            if ws.send(Message::Text(msg)).is_err() {
                ERRORS.fetch_add(1, Ordering::Relaxed);
                return;
            }
            next_input_at = Instant::now() + Duration::from_millis(300 + (next() % 400) as u64);
        }
    }
    let _ = ws.close(None);
    // drain the close handshake briefly so the server sees a clean close
    let _ = ws.read();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let base = args.get(1).cloned().unwrap_or_else(|| "ws://localhost:8632".into());
    let room = args.get(2).cloned().unwrap_or_else(|| "lobby".into());
    let count: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(50);
    let dur: u64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(90);

    println!("fleet: {count} bots -> {base}/{room} for {dur}s");
    let deadline = Instant::now() + Duration::from_secs(dur);
    let mut handles = Vec::new();
    for i in 0..count {
        let url = format!("{base}/{room}");
        handles.push(std::thread::spawn(move || bot(url, 0x9e3779b9 * (i as u64 + 1), deadline)));
        std::thread::sleep(Duration::from_millis(120)); // staggered joins
    }
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_secs(5));
        println!(
            "slotted={} observers={} errors={}",
            SLOTTED.load(Ordering::Relaxed),
            OBSERVERS.load(Ordering::Relaxed),
            ERRORS.load(Ordering::Relaxed)
        );
    }
    for h in handles {
        let _ = h.join();
    }
    println!(
        "fleet done: slotted={} observers={} errors={}",
        SLOTTED.load(Ordering::Relaxed),
        OBSERVERS.load(Ordering::Relaxed),
        ERRORS.load(Ordering::Relaxed)
    );
}
