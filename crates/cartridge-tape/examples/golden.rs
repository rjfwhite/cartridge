//! Cross-implementation golden test for the .tape format.
//!
//!   cargo run -p cartridge-tape --example golden -- write <path>
//!   cargo run -p cartridge-tape --example golden -- check <path>
//!
//! `write` emits a tape generated from a fixed deterministic scenario;
//! `check` parses a file and verifies it decodes to exactly that scenario.
//! js/test-tape.mjs implements the identical scenario, so each side can
//! check files the other wrote (`make test-tape`).

use anyhow::{ensure, Context, Result};
use cartridge_tape::{Header, Tape, Writer};

struct Lcg(u32);

impl Lcg {
    fn next(&mut self) -> u32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        self.0
    }
}

const HEADER: Header = Header { module_hash: 0xdead_beef, seed: 42, hz: 60, start_tick: 100 };
const END_TICK: u64 = 500;
const MEM_LEN: usize = 4096;

struct Expected {
    ticks: Vec<(u64, Vec<Vec<u8>>)>,
    checkpoints: Vec<(u64, u32)>,
    snapshots: Vec<(u64, Vec<u8>)>,
}

/// The scenario, mirrored verbatim in js/test-tape.mjs. The order of RNG
/// draws is part of the contract — do not reorder.
fn scenario() -> Expected {
    let mut rng = Lcg(0x1234_5678);
    let mut mem: Vec<u8> = (0..MEM_LEN).map(|i| i as u8).collect();
    let mut exp = Expected { ticks: Vec::new(), checkpoints: Vec::new(), snapshots: Vec::new() };
    for t in HEADER.start_tick..END_TICK {
        let n = rng.next() % 4;
        let mut events = Vec::new();
        for _ in 0..n {
            let len = rng.next() % 9;
            events.push((0..len).map(|_| rng.next() as u8).collect::<Vec<u8>>());
        }
        if !events.is_empty() {
            exp.ticks.push((t, events));
        }
        let rel = t - HEADER.start_tick;
        if rel % 100 == 99 {
            exp.checkpoints.push((t, rng.next()));
        }
        if rel % 80 == 40 {
            for _ in 0..64 {
                let pos = rng.next() as usize % MEM_LEN;
                mem[pos] = rng.next() as u8;
            }
            exp.snapshots.push((t, mem.clone()));
        }
    }
    exp
}

fn write(path: &str) -> Result<()> {
    let exp = scenario();
    let mut w = Writer::new(Vec::new(), &HEADER)?.key_interval(2);
    let mut ti = exp.ticks.iter().peekable();
    let mut ci = exp.checkpoints.iter().peekable();
    let mut si = exp.snapshots.iter().peekable();
    for t in HEADER.start_tick..END_TICK {
        if let Some((tick, events)) = ti.peek() {
            if *tick == t {
                let refs: Vec<&[u8]> = events.iter().map(|e| e.as_slice()).collect();
                w.push_tick(t, &refs)?;
                ti.next();
            }
        }
        if let Some((tick, hash)) = ci.peek() {
            if *tick == t {
                w.checkpoint(t, *hash)?;
                ci.next();
            }
        }
        if let Some((tick, mem)) = si.peek() {
            if *tick == t {
                w.snapshot(t, mem)?;
                si.next();
            }
        }
    }
    let bytes = w.finish(END_TICK)?;
    std::fs::write(path, &bytes)?;
    println!("golden: wrote {} bytes to {path}", bytes.len());
    Ok(())
}

fn check(path: &str) -> Result<()> {
    let exp = scenario();
    let bytes = std::fs::read(path)?;
    let r = Tape::parse(&bytes)?;
    ensure!(r.header == HEADER, "header mismatch: {:?}", r.header);
    ensure!(!r.truncated, "file reports truncated");
    ensure!(r.end_tick == Some(END_TICK), "end_tick {:?}", r.end_tick);
    ensure!(r.ticks == exp.ticks, "tick events mismatch");
    ensure!(r.checkpoints == exp.checkpoints, "checkpoints mismatch");
    ensure!(r.snapshots.len() == exp.snapshots.len(), "snapshot count {}", r.snapshots.len());
    for (i, (tick, mem)) in exp.snapshots.iter().enumerate() {
        let (rt, rmem) = r.snapshot(i)?;
        ensure!(rt == *tick && rmem == *mem, "snapshot {i} mismatch");
    }
    println!("golden: {path} ok ({} event ticks, {} snapshots)", r.ticks.len(), r.snapshots.len());
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let (cmd, path) = (
        args.get(1).map(String::as_str).context("usage: golden write|check <path>")?,
        args.get(2).context("usage: golden write|check <path>")?,
    );
    match cmd {
        "write" => write(path),
        "check" => check(path),
        _ => anyhow::bail!("unknown command {cmd}"),
    }
}
