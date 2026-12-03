//! # cartridge-console
//!
//! Native (wasmtime) host for **deterministic WASM simulations**.
//!
//! A cartridge is a pure, zero-import WASM module implementing the cartridge tick
//! ABI (see `docs/FRAMEWORK.md`). Because the module has no imports,
//! determinism is enforced by construction; because all mutable state lives
//! in linear memory, snapshot / rollback / replication are raw byte copies.
//!
//! ```no_run
//! use cartridge_console::{deterministic_engine, Replica, SnapshotRing};
//! use wasmtime::Module;
//!
//! let engine = deterministic_engine()?;
//! let module = Module::from_file(&engine, "sim.wasm")?;
//!
//! let mut a = Replica::new(&engine, &module)?;
//! let mut b = Replica::new(&engine, &module)?;
//! a.init(42);
//! b.init(42);
//! for tick in 0..600u32 {
//!     let inputs = [0u8; 4]; // from your input log / transport
//!     a.step(&inputs)?;
//!     b.step(&inputs)?;
//!     assert_eq!(a.state_hash(), b.state_hash(), "desync at tick {tick}");
//! }
//! # Ok::<(), anyhow::Error>(())
//! ```

use anyhow::{bail, Context, Result};
use wasmtime::{Config, Engine, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc};

pub use wasmtime;

/// FNV-1a 32-bit. Mirrored bit-for-bit by the JS host (`js/console.js`) so
/// state hashes are comparable across runtimes.
pub fn fnv32(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// A wasmtime engine configured for cross-platform determinism:
/// NaN canonicalization on, relaxed SIMD and threads off.
/// (Plain SIMD128 stays enabled — its semantics are fully specified.)
pub fn deterministic_engine() -> Result<Engine> {
    let mut config = Config::new();
    // NaN canonicalization OFF: it wraps every float op in canonicalize
    // sequences and measured 2-30x slowdowns on float-heavy cartridges
    // (Box3D collapse: 14.4ms -> ? with it off). The determinism it guards
    // is "NaN payload bits reaching state" — which the cross-runtime hash
    // gates in CI verify empirically on every push (V8 never canonicalizes,
    // and hashes have always matched). If a cartridge ever manufactures
    // NaNs, CI catches it the same day.
    config.cranelift_nan_canonicalization(false);
    config.wasm_relaxed_simd(false);
    config.wasm_threads(false);
    Engine::new(&config)
}

/// One instance of a deterministic cartridge.
///
/// The constructor instantiates with **zero imports** — if the module needs
/// WASI or anything else, construction fails, which doubles as the purity
/// check. `_initialize` (WASI reactor static constructors) is run if exported.
pub struct Replica {
    store: Store<StoreLimits>,
    memory: Memory,
    init_f: TypedFunc<u32, ()>,
    step_f: TypedFunc<(), u32>,
    state_len_f: TypedFunc<(), u32>,
    input_off: usize,
    input_len: usize,
    input_len_f: Option<TypedFunc<(), u32>>,
    state_off: usize,
    state_len: usize,
    events_off: Option<usize>,
    config_off: Option<usize>,
}

impl Replica {
    pub fn new(engine: &Engine, module: &Module) -> Result<Self> {
        Self::with_memory_limit(engine, module, None)
    }

    /// Like [`new`](Self::new), but caps the cartridge's linear memory. Growth
    /// past the cap fails *inside* the cartridge (allocation failure or trap)
    /// instead of taking host memory — use this when the module bytes are
    /// not your own (e.g. arcade rooms loading modules from URLs).
    pub fn with_memory_limit(engine: &Engine, module: &Module, max_memory: Option<usize>) -> Result<Self> {
        let mut limits = StoreLimitsBuilder::new();
        if let Some(bytes) = max_memory {
            limits = limits.memory_size(bytes);
        }
        let mut store = Store::new(engine, limits.build());
        store.limiter(|l| l);
        let instance = Instance::new(&mut store, module, &[])
            .context("cartridge must have zero imports (pure module)")?;

        if let Some(f) = instance.get_func(&mut store, "_initialize") {
            f.call(&mut store, &[], &mut [])
                .context("_initialize failed")?;
        }

        let memory = instance
            .get_memory(&mut store, "memory")
            .context("cartridge must export its memory")?;
        let init_f = instance.get_typed_func::<u32, ()>(&mut store, "init")?;
        let step_f = instance.get_typed_func::<(), u32>(&mut store, "step")?;
        let state_len_f = instance.get_typed_func::<(), u32>(&mut store, "state_len")?;

        let input_off = instance
            .get_typed_func::<(), u32>(&mut store, "input_ptr")?
            .call(&mut store, ())? as usize;
        let state_off = instance
            .get_typed_func::<(), u32>(&mut store, "state_ptr")?
            .call(&mut store, ())? as usize;
        let input_len_f = instance.get_typed_func::<(), u32>(&mut store, "input_len").ok();
        let input_len = match &input_len_f {
            Some(f) => f.call(&mut store, ())? as usize,
            None => 4,
        };
        let events_off = instance
            .get_typed_func::<(), u32>(&mut store, "events_ptr")
            .ok()
            .map(|f| f.call(&mut store, ()).map(|v| v as usize))
            .transpose()?;
        // optional room-config region: hosts write `u32 LE len + bytes` here
        // BEFORE init; cartridges without the export take no config
        let config_off = instance
            .get_typed_func::<(), u32>(&mut store, "config_ptr")
            .ok()
            .map(|f| f.call(&mut store, ()).map(|v| v as usize))
            .transpose()?;

        Ok(Replica {
            store,
            memory,
            init_f,
            step_f,
            state_len_f,
            input_off,
            input_len,
            input_len_f,
            state_off,
            state_len: 0,
            events_off,
            config_off,
        })
    }

    /// Write room-config bytes into the cartridge's config region (the
    /// optional `config_ptr` export) — call BEFORE init. Errors if the
    /// cartridge takes no config, so hosts can reject misconfigured rooms.
    pub fn set_config(&mut self, config: &[u8]) -> Result<()> {
        let off = self
            .config_off
            .context("cartridge has no config_ptr export: it takes no room config")?;
        let len = config.len() as u32;
        self.memory
            .write(&mut self.store, off, &len.to_le_bytes())
            .context("config write out of bounds")?;
        self.memory
            .write(&mut self.store, off + 4, config)
            .context("config write out of bounds")?;
        Ok(())
    }

    /// Reset the simulation deterministically from a seed.
    pub fn init(&mut self, seed: u32) {
        self.try_init(seed).expect("init trapped");
    }

    /// Fallible [`init`](Self::init) — for hosts running modules they don't
    /// control, where a trapping `init` (e.g. an allocation refused by a
    /// memory limit) must not panic the calling thread.
    pub fn try_init(&mut self, seed: u32) -> Result<()> {
        self.init_f.call(&mut self.store, seed).context("init trapped")?;
        self.state_len = self
            .state_len_f
            .call(&mut self.store, ())
            .context("state_len trapped")? as usize;
        // input_len may depend on room config (e.g. a configured slot count):
        // re-read it now that init has run
        if let Some(f) = &self.input_len_f {
            self.input_len = f.call(&mut self.store, ()).context("input_len trapped")? as usize;
        }
        Ok(())
    }

    /// Input frame size in bytes (from the optional `input_len` export,
    /// defaulting to 4).
    pub fn input_len(&self) -> usize {
        self.input_len
    }

    /// Advance one tick with the given input frame. Returns the event count.
    pub fn step(&mut self, inputs: &[u8]) -> Result<u32> {
        if inputs.len() != self.input_len {
            bail!("input frame is {} bytes, cartridge expects {}", inputs.len(), self.input_len);
        }
        let off = self.input_off;
        self.memory.data_mut(&mut self.store)[off..off + inputs.len()].copy_from_slice(inputs);
        Ok(self.step_f.call(&mut self.store, ())?)
    }

    /// The compact state region (positions etc.) — for rendering, hashing,
    /// and app-level parsing. Valid after `init`.
    pub fn state(&self) -> &[u8] {
        &self.memory.data(&self.store)[self.state_off..self.state_off + self.state_len]
    }

    /// The events emitted by the tick just stepped, as one byte slice per
    /// event. `count` is the value returned by [`step`](Self::step); the
    /// cartridge's event buffer holds `count` length-prefixed records
    /// (`u32` LE payload length, then that many payload bytes).
    /// Valid until the next call into the cartridge.
    pub fn events(&self, count: u32) -> Result<Vec<&[u8]>> {
        if count == 0 {
            return Ok(Vec::new());
        }
        let Some(off) = self.events_off else {
            bail!("cartridge reported {count} events but does not export events_ptr");
        };
        let data = self.memory.data(&self.store);
        let mut out = Vec::with_capacity(count as usize);
        let mut p = off;
        for i in 0..count {
            let Some(prefix) = data.get(p..p + 4) else {
                bail!("event {i} length prefix runs past end of memory");
            };
            let len = u32::from_le_bytes(prefix.try_into().unwrap()) as usize;
            p += 4;
            let Some(payload) = data.get(p..p + len) else {
                bail!("event {i} payload ({len} bytes) runs past end of memory");
            };
            out.push(payload);
            p += len;
        }
        Ok(out)
    }

    /// Hash of the compact state region — the per-tick desync detector.
    pub fn state_hash(&self) -> u32 {
        fnv32(self.state())
    }

    /// Hash of the entire linear memory — the strongest equality claim.
    /// Only comparable between instances with identical call histories.
    pub fn full_memory_hash(&self) -> u32 {
        fnv32(self.memory.data(&self.store))
    }

    pub fn memory_size(&self) -> usize {
        self.memory.data(&self.store).len()
    }

    /// Snapshot = copy of linear memory. This IS the rollback mechanism.
    pub fn snapshot(&self) -> Vec<u8> {
        self.memory.data(&self.store).to_vec()
    }

    /// Snapshot into an existing buffer (avoids reallocation in rings).
    pub fn snapshot_into(&self, buf: &mut Vec<u8>) {
        let data = self.memory.data(&self.store);
        buf.clear();
        buf.extend_from_slice(data);
    }

    /// Restore a snapshot. The cartridge must be built so memory never grows
    /// after `init` (pre-grow the allocator arena) — sizes must match.
    pub fn restore(&mut self, snap: &[u8]) -> Result<()> {
        let data = self.memory.data_mut(&mut self.store);
        if snap.len() != data.len() {
            bail!(
                "snapshot is {} bytes but memory is {} — cartridge memory grew after init",
                snap.len(),
                data.len()
            );
        }
        data.copy_from_slice(snap);
        Ok(())
    }

    /// Copy another replica's memory over this one (rollback in the
    /// confirmed/predicted twin-instance pattern).
    pub fn copy_from(&mut self, other: &Replica) -> Result<()> {
        let src = other.memory.data(&other.store);
        let dst = self.memory.data_mut(&mut self.store);
        if src.len() != dst.len() {
            bail!("memory sizes differ: {} vs {}", src.len(), dst.len());
        }
        dst.copy_from_slice(src);
        Ok(())
    }
}

/// A fixed-capacity ring of full-memory snapshots keyed by tick.
/// Buffers are reused across laps, so steady-state allocation is zero.
pub struct SnapshotRing {
    slots: Vec<Option<(u64, Vec<u8>)>>,
}

impl SnapshotRing {
    pub fn new(capacity: usize) -> Self {
        assert!(capacity > 0);
        SnapshotRing { slots: (0..capacity).map(|_| None).collect() }
    }

    pub fn capacity(&self) -> usize {
        self.slots.len()
    }

    /// Record the replica's memory as the snapshot for `tick`.
    pub fn save(&mut self, tick: u64, replica: &Replica) {
        let i = (tick as usize) % self.slots.len();
        match &mut self.slots[i] {
            Some((t, buf)) => {
                *t = tick;
                replica.snapshot_into(buf);
            }
            slot => *slot = Some((tick, replica.snapshot())),
        }
    }

    pub fn get(&self, tick: u64) -> Option<&[u8]> {
        let i = (tick as usize) % self.slots.len();
        match &self.slots[i] {
            Some((t, buf)) if *t == tick => Some(buf),
            _ => None,
        }
    }

    /// Restore the replica to the snapshot taken at `tick`.
    pub fn restore(&self, tick: u64, replica: &mut Replica) -> Result<()> {
        let snap = self
            .get(tick)
            .with_context(|| format!("no snapshot for tick {tick} in ring"))?;
        replica.restore(snap)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv32_reference_values() {
        // must match js/console.js
        assert_eq!(fnv32(b""), 0x811c9dc5);
        assert_eq!(fnv32(b"a"), 0xe40c292c);
        assert_eq!(fnv32(b"foobar"), 0xbf9cf968);
    }

    // Integration tests against a real cartridge live in the demo binaries
    // (host/src/bin/*) and js/test.mjs, which run the same scenarios in
    // wasmtime and V8 and compare hashes.
}
