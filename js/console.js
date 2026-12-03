// cartridge — deterministic WASM simulation host for the browser and Node.
//
// A cartridge is a pure, zero-import WASM module implementing the cartridge tick
// ABI (see docs/FRAMEWORK.md). Snapshot / rollback / replication are raw
// copies of linear memory. This file has no dependencies and runs unchanged
// in browsers and Node.
//
//   import { Replica, PredictedSession, fnv32 } from "./console.js";
//
//   const mod = await WebAssembly.compile(bytes);
//   const sim = await Replica.create(mod);
//   sim.init(42);
//   sim.step([0, 0, 0, 0]);
//   console.log(sim.stateHash().toString(16));

/** FNV-1a 32-bit — mirrored bit-for-bit by the Rust host (cartridge-console). */
export function fnv32(bytes) {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Format a 32-bit hash as 8 hex digits. */
export const hex = h => h.toString(16).padStart(8, "0");

/**
 * One instance of a deterministic cartridge.
 *
 * Instantiated with zero imports — if the module needs WASI or anything
 * else, creation throws, which doubles as the purity check. `_initialize`
 * (WASI reactor static constructors) runs automatically if exported.
 */
export class Replica {
  /** @param {WebAssembly.Module | BufferSource} module compiled module or raw bytes */
  static async create(module) {
    if (!(module instanceof WebAssembly.Module)) {
      module = await WebAssembly.compile(module);
    }
    const instance = await WebAssembly.instantiate(module, {});
    return new Replica(instance);
  }

  constructor(instance) {
    this.exp = instance.exports;
    this.mem = instance.exports.memory;
    if (this.exp._initialize) this.exp._initialize();
    this.inputOff = this.exp.input_ptr();
    this.stateOff = this.exp.state_ptr();
    this.inputLen = this.exp.input_len ? this.exp.input_len() : 4;
    this.eventsOff = this.exp.events_ptr ? this.exp.events_ptr() : null;
    this.configOff = this.exp.config_ptr ? this.exp.config_ptr() : null;
    this.stateLen = 0; // valid after init()
  }

  /**
   * Reset the simulation deterministically from a seed. `config` (optional,
   * string or bytes) is room initialization data — written into the
   * cartridge's config region (the optional `config_ptr` export) BEFORE
   * init runs, as u32 LE length + bytes. Part of room identity like the
   * seed: every replica of a room must apply the same config.
   */
  init(seed, config) {
    if (config != null) {
      if (this.configOff === null) {
        throw new Error("cartridge has no config_ptr export: it takes no room config");
      }
      const bytes = typeof config === "string" ? new TextEncoder().encode(config) : config;
      new DataView(this.mem.buffer).setUint32(this.configOff, bytes.length, true);
      new Uint8Array(this.mem.buffer, this.configOff + 4, bytes.length).set(bytes);
    }
    this.exp.init(seed);
    this.stateLen = this.exp.state_len();
    // input_len may depend on config (e.g. a configured slot count)
    if (this.exp.input_len) this.inputLen = this.exp.input_len();
  }

  /** Advance one tick. `frame` is inputLen bytes. Returns the event count. */
  step(frame) {
    new Uint8Array(this.mem.buffer, this.inputOff, this.inputLen).set(frame);
    return this.exp.step();
  }

  /** The compact state region as a live view (do not hold across steps). */
  state() {
    return new Uint8Array(this.mem.buffer, this.stateOff, this.stateLen);
  }

  /** DataView over the state region, for parsing typed fields. */
  stateView() {
    return new DataView(this.mem.buffer, this.stateOff, this.stateLen);
  }

  /**
   * The events emitted by the tick just stepped, as an array of Uint8Array
   * payloads (one per event). `count` is step()'s return value; the cartridge's
   * event buffer holds `count` length-prefixed records (u32 LE payload
   * length, then that many payload bytes). The returned arrays are live
   * views — copy them if you hold them across steps.
   */
  events(count) {
    if (!count) return [];
    if (this.eventsOff === null) {
      throw new Error(`cartridge reported ${count} events but does not export events_ptr`);
    }
    const dv = new DataView(this.mem.buffer);
    const out = [];
    let p = this.eventsOff;
    for (let i = 0; i < count; i++) {
      const len = dv.getUint32(p, true);
      p += 4;
      out.push(new Uint8Array(this.mem.buffer, p, len));
      p += len;
    }
    return out;
  }

  /** Hash of the compact state region — the per-tick desync detector. */
  stateHash() {
    return fnv32(this.state());
  }

  /** Hash of the entire linear memory — the strongest equality claim. */
  fullHash() {
    return fnv32(new Uint8Array(this.mem.buffer));
  }

  memorySize() {
    return this.mem.buffer.byteLength;
  }

  /** Snapshot = copy of linear memory. This IS the rollback mechanism. */
  snapshot() {
    return new Uint8Array(this.mem.buffer.slice(0));
  }

  /** Restore a snapshot (sizes must match — cartridge must not grow after init). */
  restore(snap) {
    if (snap.byteLength !== this.mem.buffer.byteLength) {
      throw new Error(`snapshot ${snap.byteLength}B vs memory ${this.mem.buffer.byteLength}B — cartridge memory grew after init`);
    }
    new Uint8Array(this.mem.buffer).set(snap);
  }

  /** Copy another replica's memory over this one (twin-instance rollback). */
  copyFrom(other) {
    if (other.mem.buffer.byteLength !== this.mem.buffer.byteLength) {
      throw new Error("memory sizes differ");
    }
    new Uint8Array(this.mem.buffer).set(new Uint8Array(other.mem.buffer));
  }
}

/**
 * Client-side prediction + rollback session (the GGPO-style
 * confirmed/predicted twin-instance architecture).
 *
 * Two instances of the cartridge:
 *  - `confirmed`  steps only on authoritative input frames, in tick order;
 *  - `predicted`  runs at the present, predicting unconfirmed remote inputs.
 *
 * Rollback = copy confirmed memory over predicted + re-simulate to the
 * present. Reconciles are batched: at high latency with busy remotes,
 * reconciling per-tick would re-simulate the whole prediction window every
 * tick. Between bursts the predicted world free-runs on predicted inputs.
 *
 * Feed authoritative frames (from your transport) via `pushAuthoritative`;
 * advance the predicted present once per tick via `advance`.
 */
export class PredictedSession {
  /**
   * @param {WebAssembly.Module} module
   * @param {object} opts
   * @param {number} opts.seed
   * @param {number} [opts.localSlot=0]  byte index of the local input in the frame
   * @param {(lastKnown: Uint8Array, tick: number) => Uint8Array} [opts.predict]
   *        remote-input predictor; default holds the last authoritative frame
   * @param {(windowTicks: number) => number} [opts.reconcileInterval]
   *        min ticks between rollback bursts, as a function of the prediction
   *        window size. The default is budget-aware: it spaces bursts so that
   *        re-simulation costs at most ~reconcileBudgetMs per frame on
   *        average, measured from the sim's actual per-tick cost. With many
   *        busy remote players almost every confirmed tick mispredicts —
   *        a fixed interval would resim the whole window over and over and
   *        melt the frame rate.
   * @param {number} [opts.reconcileBudgetMs=5] resim time budget per frame
   *        for the default reconcileInterval
   * @param {number} [opts.ringSize=512]  input-history capacity (must exceed
   *        the largest possible prediction window)
   * @param {(tick: number, events: Uint8Array[]) => void} [opts.onConfirmedEvents]
   *        called for every *confirmed* tick that emitted events — these fire
   *        exactly once per tick, in tick order, and never re-fire on
   *        rollback. Gate irreversible side effects (sounds, network sends,
   *        persistence) here, not on predicted events.
   */
  static async create(module, opts = {}) {
    if (opts.confirmedWorker && !(module instanceof WebAssembly.Module)) {
      module = await WebAssembly.compile(module); // workers receive a cloned Module
    }
    const predicted = await Replica.create(module);
    // with a worker the confirmed replica lives THERE — no inline twin
    const confirmed = opts.confirmedWorker ? null : await Replica.create(module);
    const session = new PredictedSession(confirmed, predicted, opts);
    if (session.worker) {
      const snap = opts.resume ? Uint8Array.from(opts.resume.snapshot).buffer : null;
      session.worker.postMessage({
        type: "init", module, seed: opts.seed, snapshot: snap,
        config: opts.config ?? null,
        tick: opts.resume ? opts.resume.tick : -1,
        verifyInterval: opts.verifyInterval ?? 1,
      }, snap ? [snap] : []);
    }
    return session;
  }

  constructor(confirmed, predicted, { seed, localSlot = 0, predict, reconcileInterval, reconcileBudgetMs = 5, ringSize = 512, resume, onConfirmedEvents, confirmedWorker = null, relevantInputs = null, config = null, snapWindow = 30 } = {}) {
    // snapWindow: rollbacks deeper than this snap the present back to a
    // short lead instead of re-simulating the whole window. At scale a long
    // resim starves the very socket that shrinks the window — feedback loop.
    this.snapWindow = snapWindow;
    this.confirmed = confirmed;
    this.predicted = predicted;
    this.worker = confirmedWorker || null;
    if (confirmed) confirmed.init(seed, config ?? undefined);
    predicted.init(seed, config ?? undefined);
    // late join: adopt a snapshot of the authoritative world at a given tick
    if (resume) {
      if (confirmed) {
        confirmed.restore(resume.snapshot);
        predicted.copyFrom(confirmed);
      } else {
        predicted.restore(resume.snapshot);
      }
    }

    this.localSlot = localSlot;
    this.predict = predict ?? (lastKnown => lastKnown.slice());
    this.onConfirmedEvents = onConfirmedEvents ?? null;
    // amortize: a rollback resims `window` ticks at ~emaTickMs each, so
    // spacing bursts `window * emaTickMs / budget` ticks apart keeps resim
    // work near budgetMs per 60Hz frame no matter how noisy the remotes are
    this.reconcileBudgetMs = reconcileBudgetMs;
    this.reconcileInterval = reconcileInterval ??
      (w => Math.max(3, Math.min(30, Math.ceil(w * this.emaTickMs / this.reconcileBudgetMs))));
    this.emaTickMs = 0.5; // per-tick sim cost estimate, refined as we step

    this.ringSize = ringSize;
    this.predHash = new Array(ringSize);     // predicted state hash after tick t (inline mode)
    this.localHist = new Array(ringSize);    // local input byte at tick t
    this.authBuffer = new Map();             // tick -> {frame, expectedHash}
    if (this.worker) {
      // worker mode: divergence is detected by comparing sealed frames to the
      // frames we actually played (predFrame), not by hashing — the predicted
      // sim never hashes at all. Sealed frames are kept for post-snapshot
      // resim, and rollback becomes request -> snapshot -> restore + resim.
      this.predFrame = new Array(ringSize);  // input frame played at tick t
      this.authFrames = new Array(ringSize); // sealed frame for tick t
      this.awaitingSnapshot = false;
      this.pendingSnap = null;               // {tick, buffer} waiting for the next advance
      this.worker.onmessage = e => this.#onWorkerMsg(e.data);
    }
    // optional divergence filter: (replica, outMask) fills outMask[i] with
    // nonzero iff slot i's input can affect the sim (e.g. alive && present).
    // Raw input comparison rolls back on ANY changed byte — but a dead
    // player mashing keys changes sealed frames without changing state, and
    // at scale that fires a full restore+resim for nothing, over and over.
    // Sound because state can only start diverging at a tick whose RELEVANT
    // inputs mispredicted, and up to that tick predicted aliveness is exact.
    this.relevantInputs = relevantInputs;
    if (this.worker && relevantInputs) {
      this.predMask = Array.from({ length: ringSize }, () => new Uint8Array(predicted.inputLen));
    }

    this.presentTick = resume ? resume.tick + 1 : 0; // next tick the predicted sim will step
    this.confirmedTick = resume ? resume.tick : -1;  // highest tick the confirmed sim has stepped
    this.lastReconcileTick = this.presentTick;
    this.lastKnown = new Uint8Array(predicted.inputLen);
    this.pendingRollback = false;

    // input-echo lag: when our input transition lands in a sealed frame,
    // (landing tick - predicted tick) says how misaligned the prediction
    // window is with the real network latency. > 0 = inputs landing late
    // (window too small: every transition mispredicts), < 0 = landing early
    // (window needlessly large). Drive clock dilation from stats.inputLag.
    this.pendingEcho = [];
    this.lastLocalInput = null;

    this.stats = { rollbacks: 0, resimmedTicks: 0, verified: 0, mismatches: 0, inputLag: 0 };
    this.perf = PredictedSession.#freshPerf();
  }

  // per-stage timing accumulators (ms), drained by a perf HUD once a second.
  // step/hash are the steady per-advance costs; copy/resim are rollback
  // bursts; confirm* is the authoritative catch-up that runs inside the
  // transport's onmessage — invisible to frame-loop timing, but it still
  // blocks the main thread between frames.
  static #freshPerf() {
    return { stepMs: 0, stepMax: 0, hashMs: 0,
             copyMs: 0, resimMs: 0, resimMax: 0, resimTicks: 0,
             confirmMs: 0, confirmMax: 0, confirmTicks: 0 };
  }

  /** Drain the per-stage timing accumulators (for a perf overlay). */
  perfFlush() {
    const p = this.perf;
    this.perf = PredictedSession.#freshPerf();
    return p;
  }

  /**
   * Deliver the authoritative input frame for a tick (any order; buffered
   * until sequential). `expectedHash`, if given (e.g. shipped by the server),
   * is checked against the confirmed sim's post-step state hash — the
   * desync detector. Ticks the confirmed sim as far as the buffer allows.
   */
  pushAuthoritative(tick, frame, expectedHash) {
    if (tick <= this.confirmedTick) return; // stale (e.g. broadcast raced a late-join snapshot)
    this.authBuffer.set(tick, { frame: Uint8Array.from(frame), expectedHash });
    this.#drainConfirmed();
  }

  #drainConfirmed() {
    const t0 = performance.now();
    let drained = 0;
    const batch = this.worker ? [] : null;
    for (;;) {
      const next = this.authBuffer.get(this.confirmedTick + 1);
      if (!next) break;
      drained++;
      this.authBuffer.delete(this.confirmedTick + 1);
      const a = ++this.confirmedTick;
      if (this.worker) {
        // the confirmed sim lives in the worker: forward the sealed frame and
        // detect divergence right here by byte-comparing it against the frame
        // we actually played at tick a (covers mispredicted remotes AND our
        // own input landing at a different tick than we played it — no
        // hashing on the main thread at all)
        this.authFrames[a % this.ringSize] = next.frame;
        batch.push({ tick: a, frame: next.frame, expectedHash: next.expectedHash });
        const pf = a < this.presentTick ? this.predFrame[a % this.ringSize] : undefined;
        if (pf && !this.pendingRollback) {
          const mask = this.predMask ? this.predMask[a % this.ringSize] : null;
          for (let i = 0; i < pf.length; i++) {
            if (mask && !mask[i]) continue; // this slot's input can't affect the sim
            if (pf[i] !== next.frame[i]) { this.pendingRollback = true; break; }
          }
        }
      } else {
        const eventCount = this.confirmed.step(next.frame);
        if (eventCount && this.onConfirmedEvents) {
          this.onConfirmedEvents(a, this.confirmed.events(eventCount));
        }

        const confirmedHash = this.confirmed.stateHash();
        if (next.expectedHash !== undefined) {
          if (confirmedHash === next.expectedHash) this.stats.verified++;
          else this.stats.mismatches++;
        }

        // reconcile whenever the prediction for this tick actually diverged —
        // hash comparison, not input comparison, because the sealed frame's
        // LOCAL byte also differs from what we played (our input reaches the
        // arcade ~latency late) and that divergence is just as real. Only
        // meaningful if the predicted sim actually played this tick (guards
        // ring aliasing when the authority outpaces the client).
        const pred = a < this.presentTick ? this.predHash[a % this.ringSize] : undefined;
        if (pred !== undefined && pred !== confirmedHash) {
          this.pendingRollback = true;
        }
      }

      // input echo: our slot's byte changed in the sealed stream — match it
      // to the transition we predicted and measure how late/early it landed
      const sealedByte = next.frame[this.localSlot];
      if (sealedByte !== this.lastKnown[this.localSlot] && this.pendingEcho.length) {
        const m = this.pendingEcho.findIndex(p => p.value === sealedByte);
        if (m >= 0) {
          const lag = a - this.pendingEcho[m].tick;
          this.pendingEcho.splice(0, m + 1);
          this.stats.inputLag = 0.7 * this.stats.inputLag + 0.3 * lag;
        }
      }
      this.lastKnown = next.frame;
    }
    if (batch && batch.length) this.worker.postMessage({ type: "frames", frames: batch });
    if (drained && !this.worker) { // worker mode reports its own step timing
      const ms = performance.now() - t0;
      this.perf.confirmMs += ms;
      this.perf.confirmTicks += drained;
      if (ms > this.perf.confirmMax) this.perf.confirmMax = ms;
    }
  }

  #onWorkerMsg(m) {
    if (m.type === "tick") {
      if (m.events && this.onConfirmedEvents) {
        this.onConfirmedEvents(m.tick, m.events.map(b => new Uint8Array(b)));
      }
      if (m.verified) this.stats.verified++;
      if (m.mismatched) this.stats.mismatches++;
    } else if (m.type === "perf") {
      this.perf.confirmMs += m.ms;
      this.perf.confirmTicks += m.ticks;
      if (m.ms > this.perf.confirmMax) this.perf.confirmMax = m.ms;
    } else if (m.type === "snapshot") {
      this.awaitingSnapshot = false;
      this.pendingSnap = m; // applied inside the next advance(), on the frame clock
    }
  }

  #frameFor(tick) {
    const frame = this.predict(this.lastKnown, tick);
    frame[this.localSlot] = this.localHist[tick % this.ringSize];
    return frame;
  }

  #maybeReconcile() {
    if (this.worker) {
      if (this.pendingSnap) return this.#applySnapshot();
      if (!this.pendingRollback || this.awaitingSnapshot) return false;
      const window = this.presentTick - this.confirmedTick;
      if (this.presentTick - this.lastReconcileTick < this.reconcileInterval(window)) return false;
      this.awaitingSnapshot = true;
      this.worker.postMessage({ type: "snapshot" });
      return false; // the rollback itself happens when the snapshot arrives
    }
    if (!this.pendingRollback) return false;
    const window = this.presentTick - this.confirmedTick;
    if (this.presentTick - this.lastReconcileTick < this.reconcileInterval(window)) return false;

    this.pendingRollback = false;
    this.lastReconcileTick = this.presentTick;
    this.stats.rollbacks++;
    const tCopy = performance.now();
    this.predicted.copyFrom(this.confirmed);            // time travel: one memcpy
    this.perf.copyMs += performance.now() - tCopy;

    // a bloated window (authority stalled, tab hidden, server hitch) would
    // make full re-simulation a multi-hundred-ms freeze — snap the present
    // back to a short lead instead and eat one visual correction
    if (window > this.snapWindow) {
      this.presentTick = this.confirmedTick + Math.max(2, this.snapWindow >> 2);
      this.lastReconcileTick = this.presentTick;
      this.stats.snaps = (this.stats.snaps ?? 0) + 1;
    }
    const t0 = performance.now();
    let n = 0;
    for (let t = this.confirmedTick + 1; t < this.presentTick; t++) {
      this.predicted.step(this.#frameFor(t));           // re-simulate to the present
      this.predHash[t % this.ringSize] = this.predicted.stateHash();
      this.stats.resimmedTicks++;
      n++;
    }
    if (n > 0) {
      const ms = performance.now() - t0;
      this.#observeTickMs(ms / n);
      this.perf.resimMs += ms;
      this.perf.resimTicks += n;
      if (ms > this.perf.resimMax) this.perf.resimMax = ms;
    }
    return true;
  }

  // worker-mode rollback: restore the worker's confirmed memory into the
  // predicted sim, then resim to the present — sealed frames replayed
  // VERBATIM where we have them (they are the authoritative truth, our own
  // input byte included), predicted frames beyond the sealed frontier.
  #applySnapshot() {
    const { tick, buffer } = this.pendingSnap;
    this.pendingSnap = null;
    this.pendingRollback = false; // resim below replays everything sealed so far
    this.lastReconcileTick = this.presentTick;
    this.stats.rollbacks++;
    const tCopy = performance.now();
    this.predicted.restore(new Uint8Array(buffer));
    this.perf.copyMs += performance.now() - tCopy;

    // same bloated-window escape hatch as the inline path
    if (this.presentTick - this.confirmedTick > this.snapWindow) {
      this.presentTick = this.confirmedTick + Math.max(2, this.snapWindow >> 2);
      this.lastReconcileTick = this.presentTick;
      this.stats.snaps = (this.stats.snaps ?? 0) + 1;
    }
    const t0 = performance.now();
    let n = 0;
    for (let t = tick + 1; t < this.presentTick; t++) {
      const sealed = t <= this.confirmedTick ? this.authFrames[t % this.ringSize] : undefined;
      const frame = sealed ?? this.#frameFor(t);
      if (this.predMask) this.relevantInputs(this.predicted, this.predMask[t % this.ringSize]);
      this.predicted.step(frame);
      this.predFrame[t % this.ringSize] = frame;
      this.stats.resimmedTicks++;
      n++;
    }
    if (n > 0) {
      const ms = performance.now() - t0;
      this.#observeTickMs(ms / n);
      this.perf.resimMs += ms;
      this.perf.resimTicks += n;
      if (ms > this.perf.resimMax) this.perf.resimMax = ms;
    }
    return true;
  }

  // EMA of the sim's per-tick cost, feeding the budget-aware reconcile spacing
  #observeTickMs(ms) {
    this.emaTickMs = 0.9 * this.emaTickMs + 0.1 * Math.min(ms, 50);
  }

  /**
   * Advance the predicted present by one tick with the local input byte.
   * Returns `{ tick, rolledBack, events }` where `events` is the predicted
   * tick's event list (Uint8Array per event). Predicted events are
   * speculative — they can re-fire or vanish on rollback; for irreversible
   * side effects use `onConfirmedEvents`.
   *
   * If the authoritative stream has stalled so far behind the local clock
   * that predicting further would outrun the input-history ring, the present
   * does NOT advance and `{ stalled: true }` is returned instead; once
   * authoritative frames resume, advancing (or the hard-sync below) picks
   * the session back up.
   */
  advance(localInput) {
    // authority outpaced the local clock (slow loop, hidden tab): hard-sync
    // the predicted world forward rather than stepping stale ticks
    if (this.presentTick <= this.confirmedTick) {
      if (this.worker) {
        // no synchronous confirmed memory to copy: jump the present forward
        // on stale state and force an immediate snapshot request — a couple
        // of frames render slightly stale, then the rollback trues them up
        this.presentTick = this.confirmedTick + 1;
        this.lastReconcileTick = -1e9;
        this.pendingRollback = true;
      } else {
        this.predicted.copyFrom(this.confirmed);
        this.presentTick = this.confirmedTick + 1;
        this.lastReconcileTick = this.presentTick;
        this.pendingRollback = false;
      }
      this.stats.fastForwards = (this.stats.fastForwards ?? 0) + 1;
    }
    const window = this.presentTick - this.confirmedTick;
    if (window >= this.ringSize) {
      this.stats.stalledTicks = (this.stats.stalledTicks ?? 0) + 1;
      return { tick: this.presentTick - 1, rolledBack: false, events: [], stalled: true };
    }
    const rolledBack = this.#maybeReconcile();

    const t = this.presentTick++;
    this.localHist[t % this.ringSize] = localInput;
    if (localInput !== this.lastLocalInput) {
      this.lastLocalInput = localInput;
      this.pendingEcho.push({ tick: t, value: localInput });
      if (this.pendingEcho.length > 8) this.pendingEcho.shift();
    }
    const frame = this.#frameFor(t);
    // mask BEFORE stepping: aliveness entering the tick is whose inputs the sim reads
    if (this.predMask) this.relevantInputs(this.predicted, this.predMask[t % this.ringSize]);
    const t0 = performance.now();
    const eventCount = this.predicted.step(frame);
    const t1 = performance.now();
    if (this.worker) {
      this.predFrame[t % this.ringSize] = frame; // divergence check is a byte compare
    } else {
      this.predHash[t % this.ringSize] = this.predicted.stateHash();
    }
    const t2 = performance.now();
    this.#observeTickMs(t1 - t0);
    this.perf.stepMs += t1 - t0;
    if (t1 - t0 > this.perf.stepMax) this.perf.stepMax = t1 - t0;
    this.perf.hashMs += t2 - t1; // inline mode: fnv32 over the state region, every tick
    return { tick: t, rolledBack, events: this.predicted.events(eventCount) };
  }

  /** Shut down the confirmed worker (if any). */
  close() {
    this.worker?.terminate?.();
  }
}
