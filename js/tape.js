// cartridge tape format (.tape) — see docs/TAPE.md.
//
// A tape is a byte-faithful log of the sim's inputs: per tick, the ordered
// list of opaque byte-array events it consumed. The container is a sequence
// of standard zstd frames — data frames hold the varint tick-group stream,
// skippable frames hold metadata (header, checkpoints, snapshots, end) — so
// `zstd -dc tape.tape` emits the raw tick-group stream with stock tooling.
//
// Mirrors crates/cartridge-tape byte-for-byte; `make test-tape` cross-checks.
//
//   import { TapeWriter, parseTape } from "./tape.js";
//
//   const w = new TapeWriter({ moduleHash: 0, seed: 42, hz: 60, startTick: 0n });
//   w.pushTick(0n, [new Uint8Array([1, 2])]);
//   w.checkpoint(0n, sim.stateHash());
//   const bytes = w.finish(1n);
//
//   const tape = parseTape(bytes);
//   for (const { tick, events } of tape.ticks) { ... }
//
// Ticks are BigInt (u64). zstd comes from node:zlib when available; in the
// browser pass { codec: { compress, decompress } } (e.g. a wasm zstd build).

export const VERSION = 1;

const SKIPPABLE_MAGIC = 0x184d2a50;
const SKIPPABLE_MASK = 0xfffffff0;
const ZSTD_MAGIC = 0xfd2fb528;
const TAG0 = 0x54, TAG1 = 0x41, TAG2 = 0x50; // "TAP"

const K_HEADER = 0;
const K_CHECKPOINT = 1;
const K_SNAP_KEY = 2;
const K_SNAP_DELTA = 3;
const K_END = 4;
const K_DATA = 5;

// zstd codec: node:zlib in Node; injectable everywhere else.
let nodeCodec = null;
if (typeof process !== "undefined" && process.versions?.node) {
  const zlib = await import("node:zlib");
  if (zlib.zstdCompressSync && zlib.zstdDecompressSync) {
    nodeCodec = {
      compress: bytes => new Uint8Array(zlib.zstdCompressSync(bytes)),
      decompress: bytes => new Uint8Array(zlib.zstdDecompressSync(bytes)),
    };
  }
}

function resolveCodec(opts) {
  const codec = opts?.codec ?? nodeCodec;
  if (!codec) {
    throw new Error(
      "no zstd codec: pass { codec: { compress, decompress } } " +
      "(Node >= 22.15 provides one automatically via node:zlib)"
    );
  }
  return codec;
}

/** Growable byte buffer. */
class Buf {
  constructor() {
    this.bytes = new Uint8Array(1024);
    this.len = 0;
  }
  reserve(n) {
    if (this.len + n <= this.bytes.length) return;
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.len + n));
    grown.set(this.bytes.subarray(0, this.len));
    this.bytes = grown;
  }
  u8(v) {
    this.reserve(1);
    this.bytes[this.len++] = v & 0xff;
  }
  u16(v) {
    this.reserve(2);
    this.bytes[this.len++] = v & 0xff;
    this.bytes[this.len++] = (v >>> 8) & 0xff;
  }
  u32(v) {
    this.reserve(4);
    for (let i = 0; i < 4; i++) this.bytes[this.len++] = (v >>> (8 * i)) & 0xff;
  }
  u64(v) {
    v = BigInt(v);
    this.reserve(8);
    for (let i = 0n; i < 8n; i++) this.bytes[this.len++] = Number((v >> (8n * i)) & 0xffn);
  }
  put(src) {
    this.reserve(src.length);
    this.bytes.set(src, this.len);
    this.len += src.length;
  }
  /** Unsigned LEB128 varint, BigInt or number. */
  varint(v) {
    v = BigInt(v);
    if (v < 0n) throw new Error("varint must be non-negative");
    for (;;) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if (v === 0n) {
        this.u8(b);
        return;
      }
      this.u8(b | 0x80);
    }
  }
  take() {
    return this.bytes.slice(0, this.len);
  }
  clear() {
    this.len = 0;
  }
}

/** Cursor over a Uint8Array. */
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  get remaining() {
    return this.bytes.length - this.pos;
  }
  u8() {
    if (this.remaining < 1) throw new Error("ran off the end");
    return this.bytes[this.pos++];
  }
  u16() {
    return this.u8() | (this.u8() << 8);
  }
  u32() {
    let v = 0;
    for (let i = 0; i < 4; i++) v |= this.u8() << (8 * i);
    return v >>> 0;
  }
  u64() {
    let v = 0n;
    for (let i = 0n; i < 8n; i++) v |= BigInt(this.u8()) << (8n * i);
    return v;
  }
  varint() {
    let v = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const b = this.u8();
      v |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return v;
    }
    throw new Error("varint longer than 10 bytes");
  }
  slice(n) {
    if (this.remaining < n) throw new Error("ran off the end");
    const s = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return s;
  }
}

/**
 * Streaming .tape writer into an in-memory buffer.
 *
 * `pushTick` buffers tick-groups; `flush` seals them into a zstd data frame
 * (call it periodically — a crash loses only the unflushed tail).
 * `checkpoint` and `snapshot` flush first so records land in tick order.
 *
 * @param {{moduleHash?: number, seed?: number, hz?: number, startTick?: bigint|number}} header
 * @param {{codec?: {compress: Function, decompress: Function}, keyInterval?: number}} [opts]
 */
export class TapeWriter {
  constructor(header, opts) {
    this.codec = resolveCodec(opts);
    this.keyInterval = Math.max(1, opts?.keyInterval ?? 16);
    this.out = new Buf();
    this.pending = new Buf();
    this.cursor = BigInt(header.startTick ?? 0);
    this.snapCount = 0;
    this.prevSnap = null;
    this.finished = false;

    const body = new Buf();
    body.u16(VERSION);
    body.u16(0); // flags
    body.u32(header.moduleHash ?? 0);
    body.u32(header.seed ?? 0);
    body.u32(header.hz ?? 0);
    body.u64(header.startTick ?? 0);
    this.#skippable(K_HEADER, body.take());
  }

  #skippable(kind, body) {
    this.out.u32(SKIPPABLE_MAGIC);
    this.out.u32(4 + body.length);
    this.out.u8(TAG0);
    this.out.u8(TAG1);
    this.out.u8(TAG2);
    this.out.u8(kind);
    this.out.put(body);
  }

  /**
   * Record one tick's events. Ticks must be monotonically increasing;
   * silent ticks are skipped implicitly (an empty `events` is a no-op).
   * @param {bigint|number} tick
   * @param {Uint8Array[]} events
   */
  pushTick(tick, events) {
    if (this.finished) throw new Error("writer already finished");
    if (events.length === 0) return;
    tick = BigInt(tick);
    if (tick < this.cursor) {
      throw new Error(`tick ${tick} is not after the last written tick ${this.cursor}`);
    }
    this.pending.varint(tick - this.cursor);
    this.pending.varint(events.length);
    for (const e of events) {
      this.pending.varint(e.length);
      this.pending.put(e);
    }
    this.cursor = tick + 1n;
  }

  /** Seal pending tick-groups into a zstd data frame. */
  flush() {
    if (this.pending.len === 0) return;
    const frame = this.codec.compress(this.pending.take());
    this.pending.clear();
    const body = new Buf();
    body.u32(frame.length);
    this.#skippable(K_DATA, body.take());
    this.out.put(frame);
  }

  /** @param {bigint|number} tick @param {number} stateHash u32 */
  checkpoint(tick, stateHash) {
    this.flush();
    const body = new Buf();
    body.u64(tick);
    body.u32(stateHash);
    this.#skippable(K_CHECKPOINT, body.take());
  }

  /**
   * Record a snapshot of cartridge linear memory. Stored as a keyframe (full
   * memory) or an XOR delta against the previous snapshot — successive
   * snapshots are nearly identical, so deltas compress to almost nothing.
   * @param {bigint|number} tick @param {Uint8Array} memory
   */
  snapshot(tick, memory) {
    this.flush();
    const key =
      this.prevSnap === null ||
      this.prevSnap.length !== memory.length ||
      this.snapCount % this.keyInterval === 0;
    const body = new Buf();
    body.u64(tick);
    if (key) {
      body.put(this.codec.compress(memory));
      this.#skippable(K_SNAP_KEY, body.take());
    } else {
      const xored = new Uint8Array(memory.length);
      for (let i = 0; i < memory.length; i++) xored[i] = memory[i] ^ this.prevSnap[i];
      body.put(this.codec.compress(xored));
      this.#skippable(K_SNAP_DELTA, body.take());
    }
    this.prevSnap = memory.slice();
    this.snapCount++;
  }

  /**
   * Flush, write the end record (tape covers `[startTick, endTick)`), and
   * return the file bytes.
   * @param {bigint|number} endTick
   * @returns {Uint8Array}
   */
  finish(endTick) {
    this.flush();
    const body = new Buf();
    body.u64(endTick);
    this.#skippable(K_END, body.take());
    this.finished = true;
    return this.out.take();
  }
}

/**
 * Parse a .tape file.
 *
 * Lenient about crash tails: everything up to the last complete frame is
 * returned and `truncated` is set. Snapshots decompress lazily via
 * `snapshot(i)`, which walks the keyframe/XOR-delta chain.
 *
 * @param {Uint8Array} bytes
 * @param {{codec?: {compress: Function, decompress: Function}}} [opts]
 * @returns {{
 *   header: {version: number, moduleHash: number, seed: number, hz: number, startTick: bigint},
 *   ticks: {tick: bigint, events: Uint8Array[]}[],
 *   checkpoints: {tick: bigint, stateHash: number}[],
 *   snapshots: {tick: bigint, key: boolean}[],
 *   snapshot: (i: number) => {tick: bigint, memory: Uint8Array},
 *   endTick: bigint | null,
 *   truncated: boolean,
 * }}
 */
export function parseTape(bytes, opts) {
  const codec = resolveCodec(opts);
  const r = new Reader(bytes);
  let header = null;
  const streams = [];
  const checkpoints = [];
  const snaps = []; // {tick, key, comp}
  let endTick = null;
  let truncated = false;

  while (r.remaining > 0) {
    if (r.remaining < 8) {
      truncated = true;
      break;
    }
    const magic = r.u32();
    if ((magic & SKIPPABLE_MASK) >>> 0 !== SKIPPABLE_MAGIC) {
      if (magic === ZSTD_MAGIC) {
        throw new Error(`zstd data frame without a preceding data record at byte ${r.pos - 4}`);
      }
      throw new Error(`unrecognized frame magic 0x${magic.toString(16)} at byte ${r.pos - 4}`);
    }
    const size = r.u32();
    if (r.remaining < size) {
      truncated = true;
      break;
    }
    const payload = new Reader(r.slice(size));
    if (
      magic !== SKIPPABLE_MAGIC ||
      size < 4 ||
      payload.u8() !== TAG0 ||
      payload.u8() !== TAG1 ||
      payload.u8() !== TAG2
    ) {
      continue; // some other tool's skippable frame
    }
    const kind = payload.u8();
    switch (kind) {
      case K_HEADER: {
        const version = payload.u16();
        if (version !== VERSION) throw new Error(`unsupported tape version ${version}`);
        payload.u16(); // flags
        header = {
          version,
          moduleHash: payload.u32(),
          seed: payload.u32(),
          hz: payload.u32(),
          startTick: payload.u64(),
        };
        break;
      }
      case K_CHECKPOINT:
        checkpoints.push({ tick: payload.u64(), stateHash: payload.u32() });
        break;
      case K_SNAP_KEY:
      case K_SNAP_DELTA:
        snaps.push({
          tick: payload.u64(),
          key: kind === K_SNAP_KEY,
          comp: payload.slice(payload.remaining).slice(),
        });
        break;
      case K_END:
        endTick = payload.u64();
        break;
      case K_DATA: {
        const dlen = payload.u32();
        if (r.remaining < dlen) {
          truncated = true;
          break;
        }
        streams.push(codec.decompress(r.slice(dlen)));
        break;
      }
      default:
        throw new Error(`unknown record kind ${kind}`);
    }
    if (truncated) break;
  }

  if (header === null) throw new Error("no header record — not a .tape file?");
  if (endTick === null) truncated = true;

  const total = streams.reduce((n, s) => n + s.length, 0);
  const stream = new Uint8Array(total);
  for (let off = 0, i = 0; i < streams.length; off += streams[i].length, i++) {
    stream.set(streams[i], off);
  }

  const ticks = [];
  const sr = new Reader(stream);
  let cursor = header.startTick;
  while (sr.remaining > 0) {
    const skip = sr.varint();
    const n = sr.varint();
    if (n === 0n) throw new Error("tick-group with zero events");
    const tick = cursor + skip;
    const events = [];
    for (let i = 0n; i < n; i++) events.push(sr.slice(Number(sr.varint())).slice());
    ticks.push({ tick, events });
    cursor = tick + 1n;
  }

  const snapshot = i => {
    if (i < 0 || i >= snaps.length) throw new Error("snapshot index out of range");
    let key = i;
    while (key >= 0 && !snaps[key].key) key--;
    if (key < 0) throw new Error("delta snapshot with no preceding keyframe");
    const memory = codec.decompress(snaps[key].comp);
    for (let j = key + 1; j <= i; j++) {
      const delta = codec.decompress(snaps[j].comp);
      if (delta.length !== memory.length) {
        throw new Error(`snapshot delta length ${delta.length} != memory length ${memory.length}`);
      }
      for (let k = 0; k < memory.length; k++) memory[k] ^= delta[k];
    }
    return { tick: snaps[i].tick, memory };
  };

  return {
    header,
    ticks,
    checkpoints,
    snapshots: snaps.map(s => ({ tick: s.tick, key: s.key })),
    snapshot,
    endTick,
    truncated,
  };
}
