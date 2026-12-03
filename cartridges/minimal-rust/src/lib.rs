//! Deterministic game simulation compiled to pure WASM (no imports, no WASI).
//!
//! The entire mutable world is in linear memory, so the host can snapshot,
//! restore, hash, and replicate it as raw bytes. Integer/fixed-point math
//! only — bit-identical across wasmtime, V8, SpiderMonkey, etc.
//!
//! ABI (all offsets are stable for the lifetime of the instance):
//!   init(seed)          reset state from a seed
//!   input_ptr() -> *mut u8    4 bytes, one input byte per player
//!   step() -> u32       advance one tick, returns number of events emitted
//!   events_ptr() -> *const u8 the tick's events: length-prefixed records
//!                             (u32 LE payload length, then the payload)
//!   state_ptr() / state_len() the State struct, for rendering & hashing
//!
//! Input byte: bit0=up bit1=down bit2=left bit3=right.
//!
//! Events emitted (payloads are little-endian):
//!   PELLET_EATEN   (8 bytes)  kind u8, player u8, pellet u16, score u32
//!   PELLET_SPAWNED (11 bytes) kind u8, pellet u16, x i32, y i32

#![no_std]

use core::panic::PanicInfo;
use core::ptr::{addr_of, addr_of_mut};

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const FP: i32 = 16; // 16.16 fixed point
const GRID: i32 = 64; // 64x64 cell torus (power of two so wrap is a mask)
const WRAP: i32 = (GRID << FP) - 1;
const SPEED: i32 = 1 << (FP - 2); // quarter cell per tick
const NUM_PLAYERS: usize = 4;
const NUM_PELLETS: usize = 16;
const EVENTS_CAP: usize = 1024;

pub const EVENT_PELLET_EATEN: u8 = 1;
pub const EVENT_PELLET_SPAWNED: u8 = 2;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Player {
    x: i32,
    y: i32,
    score: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Pellet {
    x: i32,
    y: i32,
}

#[repr(C)]
pub struct State {
    tick: u32,
    rng: u32,
    players: [Player; NUM_PLAYERS],
    pellets: [Pellet; NUM_PELLETS],
}

static mut STATE: State = State {
    tick: 0,
    rng: 1,
    players: [Player { x: 0, y: 0, score: 0 }; NUM_PLAYERS],
    pellets: [Pellet { x: 0, y: 0 }; NUM_PELLETS],
};
static mut INPUTS: [u8; NUM_PLAYERS] = [0; NUM_PLAYERS];
// The tick's events as length-prefixed records: u32 LE payload length, then
// the payload bytes. Rewritten from the start every step; stale tail bytes
// from a longer previous tick are never parsed (the count bounds reads) and
// full-memory hashes stay comparable because identical call histories imply
// identical event streams.
static mut EVENTS: [u8; EVENTS_CAP] = [0; EVENTS_CAP];

struct EventWriter {
    len: usize,
    count: u32,
}

impl EventWriter {
    fn emit(&mut self, payload: &[u8]) {
        let buf = unsafe { &mut *addr_of_mut!(EVENTS) };
        if self.len + 4 + payload.len() > EVENTS_CAP {
            return; // full: drop the event rather than corrupt the stream
        }
        buf[self.len..self.len + 4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
        self.len += 4;
        buf[self.len..self.len + payload.len()].copy_from_slice(payload);
        self.len += payload.len();
        self.count += 1;
    }
}

fn rng_next(s: &mut State) -> u32 {
    let mut x = s.rng;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    s.rng = x;
    x
}

fn spawn_pellet(s: &mut State, i: usize) {
    let rx = rng_next(s);
    let ry = rng_next(s);
    s.pellets[i].x = ((rx & (GRID as u32 - 1)) as i32) << FP;
    s.pellets[i].y = ((ry & (GRID as u32 - 1)) as i32) << FP;
}

#[no_mangle]
pub extern "C" fn init(seed: u32) {
    let s = unsafe { &mut *addr_of_mut!(STATE) };
    s.tick = 0;
    s.rng = seed | 1; // xorshift must not start at 0
    for i in 0..NUM_PLAYERS {
        s.players[i] = Player {
            x: ((i as i32 % 2) * 32 + 16) << FP,
            y: ((i as i32 / 2) * 32 + 16) << FP,
            score: 0,
        };
    }
    for i in 0..NUM_PELLETS {
        spawn_pellet(s, i);
    }
    unsafe {
        *addr_of_mut!(INPUTS) = [0; NUM_PLAYERS];
    }
}

#[no_mangle]
pub extern "C" fn step() -> u32 {
    let s = unsafe { &mut *addr_of_mut!(STATE) };
    let inputs = unsafe { &*addr_of!(INPUTS) };
    let mut events = EventWriter { len: 0, count: 0 };

    for i in 0..NUM_PLAYERS {
        let inp = inputs[i];
        let dy = ((inp >> 1) & 1) as i32 - (inp & 1) as i32;
        let dx = ((inp >> 3) & 1) as i32 - ((inp >> 2) & 1) as i32;
        s.players[i].x = (s.players[i].x + dx * SPEED) & WRAP;
        s.players[i].y = (s.players[i].y + dy * SPEED) & WRAP;

        let (cx, cy) = (s.players[i].x >> FP, s.players[i].y >> FP);
        for j in 0..NUM_PELLETS {
            if s.pellets[j].x >> FP == cx && s.pellets[j].y >> FP == cy {
                s.players[i].score += 1;

                let mut eaten = [0u8; 8];
                eaten[0] = EVENT_PELLET_EATEN;
                eaten[1] = i as u8;
                eaten[2..4].copy_from_slice(&(j as u16).to_le_bytes());
                eaten[4..8].copy_from_slice(&s.players[i].score.to_le_bytes());
                events.emit(&eaten);

                spawn_pellet(s, j);

                // a different payload size on purpose: events are byte
                // arrays, not fixed records
                let mut spawned = [0u8; 11];
                spawned[0] = EVENT_PELLET_SPAWNED;
                spawned[1..3].copy_from_slice(&(j as u16).to_le_bytes());
                spawned[3..7].copy_from_slice(&s.pellets[j].x.to_le_bytes());
                spawned[7..11].copy_from_slice(&s.pellets[j].y.to_le_bytes());
                events.emit(&spawned);
            }
        }
    }

    s.tick += 1;
    events.count
}

#[no_mangle]
pub extern "C" fn input_ptr() -> *mut u8 {
    addr_of_mut!(INPUTS) as *mut u8
}

#[no_mangle]
pub extern "C" fn events_ptr() -> *const u8 {
    addr_of!(EVENTS) as *const u8
}

#[no_mangle]
pub extern "C" fn state_ptr() -> *const u8 {
    addr_of!(STATE) as *const u8
}

#[no_mangle]
pub extern "C" fn state_len() -> u32 {
    core::mem::size_of::<State>() as u32
}
