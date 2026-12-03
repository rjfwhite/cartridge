<img src="../web/logo-512.svg" align="right" width="88" alt="">

# cartridge tape format (`.tape`)

A tape is a byte-faithful log of a deterministic simulation's inputs: for
each tick, the ordered list of opaque byte-array events the sim consumed.
Because the sim is deterministic, `(module, seed, event log)` reconstructs the
entire run. Everything else in the file — checkpoints, snapshots — is
derivable and exists only for verification and seeking.

Implementations: `crates/cartridge-tape` (Rust) and `js/tape.js`
(JavaScript, browser + Node). Both must produce files the other can read;
`make test-tape` cross-checks them.

## Container

A `.tape` file is a sequence of standard zstd frames (RFC 8878), so stock
tooling works: `zstd -dc tape.tape` emits the raw tick-group stream
(skippable frames are ignored by conforming decoders).

Two frame kinds appear:

- **Skippable frames** carry cartridge metadata. Magic `0x184D2A50` (u32 LE),
  then u32 LE payload size, then the payload. Payloads begin with the tag
  `"TAP"` followed by a record kind byte. Skippable frames whose payload does
  not start with `"TAP"` are ignored (reserved for other tools).
- **Data frames** are ordinary zstd-compressed frames holding a slice of the
  tick-group stream. Every data frame is immediately preceded by a `data`
  record announcing its compressed byte length, so readers never need to
  parse zstd frame internals to walk the file.

All integers are little-endian. `varint` is unsigned LEB128 (7 bits per byte,
high bit = continuation), at most 10 bytes for a u64.

## Records

| kind | name       | body |
|------|------------|------|
| 0    | header     | u16 version (=1), u16 flags (=0), u32 module_hash, u32 seed, u32 hz, u64 start_tick |
| 1    | checkpoint | u64 tick, u32 state_hash |
| 2    | snap-key   | u64 tick, zstd(memory) |
| 3    | snap-delta | u64 tick, zstd(memory XOR previous snapshot's memory) |
| 4    | end        | u64 end_tick |
| 5    | data       | u32 compressed byte length of the zstd data frame that immediately follows |

Rules:

- The header record comes first. `module_hash` is the fnv32 of the cartridge
  module (0 if unknown). The tape covers ticks `[start_tick, end_tick)`.
- The `end` record is written by a clean close. A file without one was
  truncated by a crash; readers recover everything up to the last complete
  frame and report the file as truncated.
- Checkpoints are optional, periodic `{tick, state_hash}` pairs. A verifier
  re-stepping the sim compares hashes at each checkpoint so divergence is
  caught at the tick it happens.
- Records carry their own tick; file position is not semantically meaningful
  beyond the header-first and data-marker rules. Writers emit records in
  tick order.

## Tick-group stream

The concatenated decompressed content of all data frames, in file order,
forms one stream of tick-groups. Ticks with no events cost zero bytes.

```
stream     := tick-group*
tick-group := varint skip     ; empty ticks before this one (cursor starts at start_tick)
              varint n        ; events this tick, >= 1
              n * event
event      := varint len | len bytes   ; opaque payload, len 0 allowed
```

A cursor starts at `start_tick`. Each group's tick is `cursor + skip`, and
the cursor then advances to that tick + 1. A tick-group never spans data
frames, so each frame is independently decodable and a truncated tail loses
at most the unflushed frame. Writers flush pending groups into a data frame
on `flush()`, before any metadata record, and on `finish()`.

Event payloads are opaque to the format: identity, authentication, and input
semantics (control deltas vs. absolute state) are payload conventions owned
by the application.

## Snapshots

Successive snapshots of cartridge linear memory are nearly identical, so the
format stores them video-style: a periodic **keyframe** (kind 2, the full
memory, zstd-compressed) and **deltas** between them (kind 3, the XOR
against the previous snapshot in the file, zstd-compressed — mostly zeros,
which compress to almost nothing). A delta requires the same memory length
as its predecessor; writers emit a keyframe whenever memory grew, and at
least every `key_interval` snapshots (default 16) to bound the chain a
seek must reconstruct.

To reconstruct snapshot i: walk back to the nearest keyframe, decompress it,
then XOR each following delta forward.
