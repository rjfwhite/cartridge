// cartridge networked client: connects a PredictedSession to an arcade over
// WebSocket. Works in the browser and in Node (>= 22, global WebSocket).
//
//   import { ArcadeClient } from "./client.js";
//   const client = await ArcadeClient.connect("ws://localhost:8632", module);
//   setInterval(() => client.tick(currentInputByte()), 1000 / client.hz);
//   // render from client.session.predicted

import { PredictedSession, fnv32, hex } from "./console.js";

const asBytes = m =>
  m instanceof ArrayBuffer ? new Uint8Array(m)
  : ArrayBuffer.isView(m) ? new Uint8Array(m.buffer, m.byteOffset, m.byteLength)
  : null;

export class ArcadeClient {
  /**
   * Connect, receive the welcome (+ late-join snapshot if the world is
   * already running), and build the prediction session.
   * @param {string} url  ws://host:port[/room][?module=<url>] — the URL path
   *        picks the room ("/" = "lobby"); the arcade creates rooms on
   *        first join, and ?module= makes the new room run a custom cartridge
   * @param {WebAssembly.Module | BufferSource} [module]  the SAME cartridge module
   *        the room runs. Bytes are verified against the room's module hash.
   *        Omit it to auto-fetch the module from the URL the room advertises.
   * @param {object} [sessionOpts]  extra PredictedSession options (predict,
   *        reconcileInterval, ...) plus `onProgress(p)`: connect-stage UX
   *        callback, called with `{stage}` for "joining" / "inflate" /
   *        "compile" and `{stage:"snapshot", received, total, raw}` while the
   *        (deflated) snapshot downloads
   */
  static async connect(url, module, sessionOpts = {}) {
    const { onProgress, ...opts } = sessionOpts;
    const report = p => { try { onProgress?.(p); } catch {} };

    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";

    // Frames that arrive while we're still instantiating the session must be
    // buffered — dropping one leaves a permanent hole in the ordered stream.
    const earlyFrames = [];
    const welcome = await new Promise((resolve, reject) => {
      let info = null;
      const chunks = [];
      let received = 0;
      ws.onerror = () => reject(new Error(`websocket error connecting to ${url}`));
      ws.onopen = () => report({ stage: "joining" });
      ws.onmessage = ev => {
        if (typeof ev.data === "string") {
          const msg = JSON.parse(ev.data);
          if (msg.type === "welcome") {
            info = msg;
            if (msg.tick < 0) resolve({ info, snapshot: null }); // fresh world, no snapshot follows
            else report({ stage: "snapshot", received: 0, total: msg.snapshot_deflate_bytes ?? null, raw: msg.snapshot_bytes ?? null });
          } else if (msg.type === "frame") {
            earlyFrames.push(msg);
          } else if (msg.type === "error") {
            reject(new Error(`arcade refused the join: ${msg.error}`));
          }
        } else if (info) {
          const bytes = new Uint8Array(ev.data);
          if (info.snapshot_deflate_bytes === undefined) {
            // legacy arcade: the whole raw snapshot in one message
            resolve({ info, snapshot: bytes });
            return;
          }
          chunks.push(bytes);
          received += bytes.byteLength;
          report({ stage: "snapshot", received, total: info.snapshot_deflate_bytes, raw: info.snapshot_bytes });
          if (received >= info.snapshot_deflate_bytes) resolve({ info, chunks });
        }
      };
    });
    ws.onmessage = ev => {
      if (typeof ev.data === "string") earlyFrames.push(JSON.parse(ev.data));
    };

    const { info } = welcome;
    let snapshot = welcome.snapshot ?? null;
    if (welcome.chunks) {
      report({ stage: "inflate" });
      const stream = new Blob(welcome.chunks).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      snapshot = new Uint8Array(await new Response(stream).arrayBuffer());
      if (info.snapshot_bytes !== undefined && snapshot.byteLength !== info.snapshot_bytes) {
        ws.close();
        throw new Error(`snapshot inflated to ${snapshot.byteLength} bytes, expected ${info.snapshot_bytes}`);
      }
    }

    // module agreement: the room's module_hash is the truth. Verify provided
    // bytes against it, or fetch the module from the room's advertised URL.
    const roomHash = info.module_hash !== undefined ? info.module_hash >>> 0 : undefined;
    if (module == null) {
      if (!info.module || !/^https?:\/\//.test(info.module)) {
        ws.close();
        throw new Error(`room ${info.room} has no fetchable module URL (${info.module ?? "arcade default"}) — pass the module bytes to connect()`);
      }
      module = new Uint8Array(await (await fetch(info.module)).arrayBuffer());
    }
    const bytes = module instanceof WebAssembly.Module ? null : asBytes(module);
    if (bytes && roomHash !== undefined && fnv32(bytes) !== roomHash) {
      ws.close();
      throw new Error(`module mismatch: you have ${hex(fnv32(bytes))}, room ${info.room} runs ${hex(roomHash)}`);
    }
    report({ stage: "compile" });
    if (!(module instanceof WebAssembly.Module)) {
      module = await WebAssembly.compile(module);
    }

    // in browsers the confirmed replica runs in a Web Worker: stepping and
    // hash-verifying the sealed stream costs a whole second sim, and on the
    // main thread that work lands between render frames. Node (no Worker
    // global) keeps the inline twin-sim. Opt out with confirmedWorker: false.
    // Verification is throttled (default: one hash check every 5 seconds) —
    // it is pure desync detection, so a mismatch is still caught, just late.
    const confirmedWorker = opts.confirmedWorker === false || typeof Worker === "undefined"
      ? null
      : new Worker(new URL("./confirmed-worker.js", import.meta.url), { type: "module" });

    const session = await PredictedSession.create(module, {
      ...opts,
      seed: info.seed,
      config: info.config ?? null, // room initialization data: part of room identity
      localSlot: info.slot >= 0 ? info.slot : 0,
      resume: snapshot ? { snapshot, tick: info.tick } : undefined,
      confirmedWorker,
      verifyInterval: opts.verifyInterval ?? (confirmedWorker ? Math.max(1, Math.round(info.hz * 5)) : 1),
    });

    const client = new ArcadeClient(ws, session, info);
    for (const msg of earlyFrames) {
      if (msg.type === "frame") client.applyFrame(msg);
    }
    return client;
  }

  constructor(ws, session, info) {
    this.ws = ws;
    this.session = session;
    this.slot = info.slot;         // -1 = observer (full slots)
    this.room = info.room;         // room name (URL path; arcade default "lobby")
    this.seed = info.seed;         // this room's seed (rooms derive theirs from the name)
    this.moduleHash = info.module_hash >>> 0; // fnv32 of the room's module bytes
    this.moduleUrl = info.module ?? null;     // where the room's module came from (null = arcade default)
    this.config = info.config ?? null;        // room initialization data (part of room identity)
    this.hz = info.hz;
    this.mode = info.mode;
    this.players = info.players;
    this.connected = true;
    this.lastSentInput = null; // send-on-change: the first tick always sends
    this.latchedFrame = null;  // last reconstructed sealed frame (delta baseline)

    ws.onmessage = ev => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data);
      if (msg.type === "frame") this.applyFrame(msg);
    };
    ws.onclose = () => { this.connected = false; };
  }

  /**
   * Apply one frame message from the wire. Full frames carry "frame"; live
   * broadcasts carry "d" — only the slots whose input byte changed since the
   * previous sealed frame. Reconstruction happens HERE, against a latched
   * copy, so everything downstream (sessions, worker, tapes) still sees full
   * frames — and the per-tick state hash verifies the reconstruction.
   */
  applyFrame(msg) {
    if (msg.frame) {
      if (this.latchedFrame && msg.tick <= this.latchedTick) {
        // stale full (join-replay overlap): forward it, but never regress the latch
        this.session.pushAuthoritative(msg.tick, Uint8Array.from(msg.frame), msg.hash >>> 0);
        return;
      }
      this.latchedFrame = Uint8Array.from(msg.frame);
      this.latchedTick = msg.tick;
    } else if (msg.d) {
      // deltas must chain tick-by-tick off the latch (a full frame the arcade
      // sends once, at subscribe). Anything stale (queued before that
      // baseline) is dropped harmlessly. A delta from the FUTURE would mean
      // the stream itself broke — over TCP that can't happen short of a bug,
      // and no later frame could heal it anyway (determinism needs the
      // complete sealed history): the recovery for a broken chain is rejoin.
      if (!this.latchedFrame || msg.tick !== this.latchedTick + 1) return;
      for (const [i, v] of msg.d) this.latchedFrame[i] = v;
      this.latchedTick = msg.tick;
    } else {
      return;
    }
    this.session.pushAuthoritative(msg.tick, this.latchedFrame, msg.hash >>> 0);
  }

  /**
   * One local tick: send the local input to the arcade (only when it
   * changed — a deadline room latches each slot's last input, so silence
   * means "unchanged") and advance the predicted present. Returns
   * PredictedSession.advance's result.
   */
  tick(localInput) {
    if (this.connected && this.slot >= 0) {
      // Lockstep rooms seal tick T only once every occupied slot has
      // submitted for it, so there the per-tick send is the liveness signal
      // and must not be suppressed.
      if (this.mode !== "deadline" || localInput !== this.lastSentInput) {
        this.ws.send(JSON.stringify({ type: "input", tick: this.session.presentTick, input: localInput }));
        this.lastSentInput = localInput;
      }
    }
    return this.session.advance(localInput);
  }

  get stats() {
    return this.session.stats;
  }

  close() {
    this.ws.close();
    this.session.close?.();
  }
}
