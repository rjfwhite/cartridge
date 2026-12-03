//! cartridge-tape — the `.tape` tape file format (see docs/TAPE.md).
//!
//! A tape is a byte-faithful log of the sim's inputs: per tick, the ordered
//! list of opaque byte-array events it consumed. The container is a sequence
//! of standard zstd frames — data frames hold the varint tick-group stream,
//! skippable frames hold metadata (header, checkpoints, snapshots, end) — so
//! `zstd -dc tape.tape` emits the raw tick-group stream with stock tooling.
//!
//! Mirrored byte-for-byte by js/tape.js; `make test-tape` cross-checks.
//!
//! ```no_run
//! use cartridge_tape::{Header, Tape, Writer};
//!
//! let header = Header { module_hash: 0, seed: 42, hz: 60, start_tick: 0 };
//! let mut w = Writer::new(Vec::new(), &header)?;
//! w.push_tick(0, &[b"hello"])?;
//! w.push_tick(7, &[b"a", b"b"])?; // ticks 1..=6 were silent: zero bytes
//! w.checkpoint(7, 0x1234_5678)?;
//! let bytes = w.finish(8)?;
//!
//! let tape = Tape::parse(&bytes)?;
//! assert_eq!(tape.ticks.len(), 2);
//! # anyhow::Ok(())
//! ```

use anyhow::{bail, Context, Result};

pub const VERSION: u16 = 1;

const SKIPPABLE_MAGIC: u32 = 0x184D_2A50;
const SKIPPABLE_MASK: u32 = 0xFFFF_FFF0;
const ZSTD_MAGIC: u32 = 0xFD2F_B528;
const TAG: &[u8; 3] = b"TAP";

const K_HEADER: u8 = 0;
const K_CHECKPOINT: u8 = 1;
const K_SNAP_KEY: u8 = 2;
const K_SNAP_DELTA: u8 = 3;
const K_END: u8 = 4;
const K_DATA: u8 = 5;

/// Unsigned LEB128, at most 10 bytes for a u64.
pub fn put_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

pub fn get_varint(buf: &[u8], pos: &mut usize) -> Result<u64> {
    let mut v: u64 = 0;
    for shift in (0..64).step_by(7) {
        let b = *buf.get(*pos).context("varint ran off the end")?;
        *pos += 1;
        v |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Ok(v);
        }
    }
    bail!("varint longer than 10 bytes")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    /// fnv32 of the cartridge module (0 if unknown).
    pub module_hash: u32,
    pub seed: u32,
    pub hz: u32,
    pub start_tick: u64,
}

/// Streaming `.tape` writer over any `io::Write`.
///
/// `push_tick` buffers tick-groups; `flush` seals them into a zstd data
/// frame (call it periodically — a crash loses only the unflushed tail).
/// `checkpoint` and `snapshot` flush first so records land in tick order.
pub struct Writer<W: std::io::Write> {
    out: W,
    level: i32,
    key_interval: u32,
    pending: Vec<u8>,
    cursor: u64,
    snap_count: u32,
    prev_snap: Option<Vec<u8>>,
}

impl<W: std::io::Write> Writer<W> {
    pub fn new(out: W, header: &Header) -> Result<Self> {
        let mut w = Writer {
            out,
            level: 3,
            key_interval: 16,
            pending: Vec::new(),
            cursor: header.start_tick,
            snap_count: 0,
            prev_snap: None,
        };
        let mut body = Vec::with_capacity(24);
        body.extend_from_slice(&VERSION.to_le_bytes());
        body.extend_from_slice(&0u16.to_le_bytes()); // flags
        body.extend_from_slice(&header.module_hash.to_le_bytes());
        body.extend_from_slice(&header.seed.to_le_bytes());
        body.extend_from_slice(&header.hz.to_le_bytes());
        body.extend_from_slice(&header.start_tick.to_le_bytes());
        w.skippable(K_HEADER, &body)?;
        Ok(w)
    }

    /// Snapshots at least every n-th are full keyframes (default 16).
    pub fn key_interval(mut self, n: u32) -> Self {
        self.key_interval = n.max(1);
        self
    }

    fn skippable(&mut self, kind: u8, body: &[u8]) -> Result<()> {
        let size = (TAG.len() + 1 + body.len()) as u32;
        self.out.write_all(&SKIPPABLE_MAGIC.to_le_bytes())?;
        self.out.write_all(&size.to_le_bytes())?;
        self.out.write_all(TAG)?;
        self.out.write_all(&[kind])?;
        self.out.write_all(body)?;
        Ok(())
    }

    /// Record one tick's events. Ticks must be monotonically increasing;
    /// silent ticks are skipped implicitly (an empty `events` is a no-op).
    pub fn push_tick(&mut self, tick: u64, events: &[&[u8]]) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        if tick < self.cursor {
            bail!("tick {tick} is not after the last written tick {}", self.cursor);
        }
        put_varint(&mut self.pending, tick - self.cursor);
        put_varint(&mut self.pending, events.len() as u64);
        for e in events {
            put_varint(&mut self.pending, e.len() as u64);
            self.pending.extend_from_slice(e);
        }
        self.cursor = tick + 1;
        Ok(())
    }

    /// Seal pending tick-groups into a zstd data frame.
    pub fn flush(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let frame = zstd::stream::encode_all(&self.pending[..], self.level)?;
        self.pending.clear();
        self.skippable(K_DATA, &(frame.len() as u32).to_le_bytes())?;
        self.out.write_all(&frame)?;
        Ok(())
    }

    pub fn checkpoint(&mut self, tick: u64, state_hash: u32) -> Result<()> {
        self.flush()?;
        let mut body = Vec::with_capacity(12);
        body.extend_from_slice(&tick.to_le_bytes());
        body.extend_from_slice(&state_hash.to_le_bytes());
        self.skippable(K_CHECKPOINT, &body)
    }

    /// Record a snapshot of cartridge linear memory. Stored as a keyframe (full
    /// memory) or an XOR delta against the previous snapshot — successive
    /// snapshots are nearly identical, so deltas compress to almost nothing.
    pub fn snapshot(&mut self, tick: u64, memory: &[u8]) -> Result<()> {
        self.flush()?;
        let key = match &self.prev_snap {
            None => true,
            Some(p) if p.len() != memory.len() => true,
            _ => self.snap_count % self.key_interval == 0,
        };
        let mut body = Vec::with_capacity(16 + memory.len() / 16);
        body.extend_from_slice(&tick.to_le_bytes());
        if key {
            body.extend_from_slice(&zstd::stream::encode_all(memory, self.level)?);
            self.skippable(K_SNAP_KEY, &body)?;
        } else {
            let prev = self.prev_snap.as_ref().unwrap();
            let xored: Vec<u8> = memory.iter().zip(prev).map(|(a, b)| a ^ b).collect();
            body.extend_from_slice(&zstd::stream::encode_all(&xored[..], self.level)?);
            self.skippable(K_SNAP_DELTA, &body)?;
        }
        self.prev_snap = Some(memory.to_vec());
        self.snap_count += 1;
        Ok(())
    }

    /// Flush, write the end record (tape covers `[start_tick, end_tick)`),
    /// and return the underlying writer.
    pub fn finish(mut self, end_tick: u64) -> Result<W> {
        self.flush()?;
        self.skippable(K_END, &end_tick.to_le_bytes())?;
        self.out.flush()?;
        Ok(self.out)
    }
}

/// One stored snapshot; reconstruct the memory with [`Tape::snapshot`].
pub struct Snapshot {
    pub tick: u64,
    key: bool,
    comp: Vec<u8>,
}

pub struct Tape {
    pub header: Header,
    /// `(tick, events)` for every tick that had events, in order.
    pub ticks: Vec<(u64, Vec<Vec<u8>>)>,
    pub checkpoints: Vec<(u64, u32)>,
    pub snapshots: Vec<Snapshot>,
    /// `None` means no end record: the file was not closed cleanly.
    pub end_tick: Option<u64>,
    /// True if the file ends mid-frame (crash tail); everything before the
    /// truncation point is still returned.
    pub truncated: bool,
}

impl Tape {
    pub fn parse(bytes: &[u8]) -> Result<Tape> {
        let mut pos = 0usize;
        let mut header: Option<Header> = None;
        let mut stream = Vec::new(); // concatenated decompressed data frames
        let mut checkpoints = Vec::new();
        let mut snapshots = Vec::new();
        let mut end_tick = None;
        let mut truncated = false;

        while pos < bytes.len() {
            if bytes.len() - pos < 8 {
                truncated = true;
                break;
            }
            let magic = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap());
            if magic & SKIPPABLE_MASK != SKIPPABLE_MAGIC {
                if magic == ZSTD_MAGIC {
                    bail!("zstd data frame without a preceding data record at byte {pos}");
                }
                bail!("unrecognized frame magic {magic:#010x} at byte {pos}");
            }
            let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
            if bytes.len() - pos - 8 < size {
                truncated = true;
                break;
            }
            let payload = &bytes[pos + 8..pos + 8 + size];
            pos += 8 + size;
            if magic != SKIPPABLE_MAGIC || payload.len() < 4 || &payload[..3] != TAG {
                continue; // some other tool's skippable frame
            }
            let (kind, body) = (payload[3], &payload[4..]);
            match kind {
                K_HEADER => {
                    if body.len() < 24 {
                        bail!("header record too short");
                    }
                    let version = u16::from_le_bytes(body[0..2].try_into().unwrap());
                    if version != VERSION {
                        bail!("unsupported tape version {version}");
                    }
                    header = Some(Header {
                        module_hash: u32::from_le_bytes(body[4..8].try_into().unwrap()),
                        seed: u32::from_le_bytes(body[8..12].try_into().unwrap()),
                        hz: u32::from_le_bytes(body[12..16].try_into().unwrap()),
                        start_tick: u64::from_le_bytes(body[16..24].try_into().unwrap()),
                    });
                }
                K_CHECKPOINT => {
                    if body.len() < 12 {
                        bail!("checkpoint record too short");
                    }
                    checkpoints.push((
                        u64::from_le_bytes(body[0..8].try_into().unwrap()),
                        u32::from_le_bytes(body[8..12].try_into().unwrap()),
                    ));
                }
                K_SNAP_KEY | K_SNAP_DELTA => {
                    if body.len() < 8 {
                        bail!("snapshot record too short");
                    }
                    snapshots.push(Snapshot {
                        tick: u64::from_le_bytes(body[0..8].try_into().unwrap()),
                        key: kind == K_SNAP_KEY,
                        comp: body[8..].to_vec(),
                    });
                }
                K_END => {
                    if body.len() < 8 {
                        bail!("end record too short");
                    }
                    end_tick = Some(u64::from_le_bytes(body[0..8].try_into().unwrap()));
                }
                K_DATA => {
                    if body.len() < 4 {
                        bail!("data record too short");
                    }
                    let dlen = u32::from_le_bytes(body[0..4].try_into().unwrap()) as usize;
                    if bytes.len() - pos < dlen {
                        truncated = true;
                        break;
                    }
                    let frame = &bytes[pos..pos + dlen];
                    pos += dlen;
                    stream.extend_from_slice(&zstd::stream::decode_all(frame)?);
                }
                _ => bail!("unknown record kind {kind}"),
            }
        }

        let header = header.context("no header record — not a .tape file?")?;
        if end_tick.is_none() {
            truncated = true;
        }

        let mut ticks = Vec::new();
        let mut cursor = header.start_tick;
        let mut sp = 0usize;
        while sp < stream.len() {
            let skip = get_varint(&stream, &mut sp)?;
            let n = get_varint(&stream, &mut sp)?;
            if n == 0 {
                bail!("tick-group with zero events");
            }
            let tick = cursor + skip;
            let mut events = Vec::with_capacity(n as usize);
            for _ in 0..n {
                let len = get_varint(&stream, &mut sp)? as usize;
                if stream.len() - sp < len {
                    bail!("event payload ran off the end");
                }
                events.push(stream[sp..sp + len].to_vec());
                sp += len;
            }
            ticks.push((tick, events));
            cursor = tick + 1;
        }

        Ok(Tape { header, ticks, checkpoints, snapshots, end_tick, truncated })
    }

    /// Reconstruct snapshot `idx`: decompress back to the nearest keyframe,
    /// then apply XOR deltas forward. Returns `(tick, memory)`.
    pub fn snapshot(&self, idx: usize) -> Result<(u64, Vec<u8>)> {
        let snap = self.snapshots.get(idx).context("snapshot index out of range")?;
        let key = self.snapshots[..=idx]
            .iter()
            .rposition(|s| s.key)
            .context("delta snapshot with no preceding keyframe")?;
        let mut mem = zstd::stream::decode_all(&self.snapshots[key].comp[..])?;
        for s in &self.snapshots[key + 1..=idx] {
            let delta = zstd::stream::decode_all(&s.comp[..])?;
            if delta.len() != mem.len() {
                bail!("snapshot delta length {} != memory length {}", delta.len(), mem.len());
            }
            for (m, d) in mem.iter_mut().zip(&delta) {
                *m ^= d;
            }
        }
        Ok((snap.tick, mem))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header() -> Header {
        Header { module_hash: 0xdead_beef, seed: 42, hz: 60, start_tick: 100 }
    }

    #[test]
    fn varint_roundtrip() {
        for v in [0u64, 1, 127, 128, 300, 0xffff, u64::from(u32::MAX), u64::MAX] {
            let mut buf = Vec::new();
            put_varint(&mut buf, v);
            let mut pos = 0;
            assert_eq!(get_varint(&buf, &mut pos).unwrap(), v);
            assert_eq!(pos, buf.len());
        }
    }

    #[test]
    fn empty_tape() {
        let w = Writer::new(Vec::new(), &header()).unwrap();
        let bytes = w.finish(100).unwrap();
        let r = Tape::parse(&bytes).unwrap();
        assert_eq!(r.header, header());
        assert!(r.ticks.is_empty());
        assert_eq!(r.end_tick, Some(100));
        assert!(!r.truncated);
    }

    #[test]
    fn events_roundtrip_with_gaps() {
        let mut w = Writer::new(Vec::new(), &header()).unwrap();
        w.push_tick(100, &[b"a"]).unwrap();
        w.push_tick(101, &[b"", b"xy"]).unwrap(); // zero-length payload is legal
        w.push_tick(100, &[b"late"]).unwrap_err(); // non-monotonic rejected
        w.push_tick(105, &[]).unwrap(); // silent tick: no-op
        w.flush().unwrap(); // groups may span multiple data frames
        w.push_tick(500, &[&[7u8; 300]]).unwrap();
        let bytes = w.finish(501).unwrap();

        let r = Tape::parse(&bytes).unwrap();
        assert_eq!(
            r.ticks,
            vec![
                (100, vec![b"a".to_vec()]),
                (101, vec![vec![], b"xy".to_vec()]),
                (500, vec![vec![7u8; 300]]),
            ]
        );
        assert_eq!(r.end_tick, Some(501));
    }

    #[test]
    fn checkpoints_and_end() {
        let mut w = Writer::new(Vec::new(), &header()).unwrap();
        w.push_tick(100, &[b"x"]).unwrap();
        w.checkpoint(100, 0x1234_5678).unwrap();
        let bytes = w.finish(101).unwrap();
        let r = Tape::parse(&bytes).unwrap();
        assert_eq!(r.checkpoints, vec![(100, 0x1234_5678)]);
    }

    #[test]
    fn snapshot_key_delta_chain() {
        let mut w = Writer::new(Vec::new(), &header()).unwrap().key_interval(2);
        let mut mem = vec![0u8; 4096];
        let mut snaps = Vec::new();
        for i in 0..5u64 {
            mem[i as usize * 7 % 4096] = i as u8 + 1;
            w.snapshot(100 + i, &mem).unwrap();
            snaps.push((100 + i, mem.clone()));
        }
        let bytes = w.finish(105).unwrap();
        let r = Tape::parse(&bytes).unwrap();
        assert_eq!(r.snapshots.len(), 5);
        // key_interval(2): snapshots 0, 2, 4 are keyframes
        assert_eq!(r.snapshots.iter().map(|s| s.key).collect::<Vec<_>>(),
                   vec![true, false, true, false, true]);
        for (i, (tick, mem)) in snaps.iter().enumerate() {
            assert_eq!(r.snapshot(i).unwrap(), (*tick, mem.clone()));
        }
    }

    #[test]
    fn snapshot_length_change_forces_keyframe() {
        let mut w = Writer::new(Vec::new(), &header()).unwrap();
        w.snapshot(100, &[1u8; 64]).unwrap();
        w.snapshot(101, &[1u8; 128]).unwrap(); // memory grew
        let bytes = w.finish(102).unwrap();
        let r = Tape::parse(&bytes).unwrap();
        assert!(r.snapshots[1].key);
        assert_eq!(r.snapshot(1).unwrap().1, vec![1u8; 128]);
    }

    #[test]
    fn truncated_tail_recovers_flushed_frames() {
        let mut w = Writer::new(Vec::new(), &header()).unwrap();
        w.push_tick(100, &[b"kept"]).unwrap();
        w.flush().unwrap();
        w.push_tick(101, &[b"lost"]).unwrap();
        let bytes = w.finish(102).unwrap();

        // cut mid way through the second data frame
        let r = Tape::parse(&bytes[..bytes.len() - 30]).unwrap();
        assert!(r.truncated);
        assert_eq!(r.end_tick, None);
        assert_eq!(r.ticks, vec![(100, vec![b"kept".to_vec()])]);
    }

    #[test]
    fn foreign_skippable_frames_are_ignored() {
        let mut w = Writer::new(Vec::new(), &header()).unwrap();
        w.push_tick(100, &[b"x"]).unwrap();
        let mut bytes = w.finish(101).unwrap();
        // append a non-TAP skippable frame (e.g. zstd seekable seek table)
        bytes.extend_from_slice(&0x184D_2A5Eu32.to_le_bytes());
        bytes.extend_from_slice(&4u32.to_le_bytes());
        bytes.extend_from_slice(b"SEEK");
        let r = Tape::parse(&bytes).unwrap();
        assert_eq!(r.ticks.len(), 1);
        assert!(!r.truncated);
    }
}
