// NetMC web hosting: one wasm thread. Pure calls (clocks, random, args, sleeping) run here; every
// other WASI call goes to the hub (wasi-hub.js) and this thread blocks until the hub answers.

// Crash reports need the frames below the panic machinery.
Error.stackTraceLimit = 64;

const isNode = typeof process !== "undefined" && process.versions?.node;
const port = isNode ? (await import("node:worker_threads")).parentPort : self;
const post = (msg) => port.postMessage(msg);

class Exit { constructor(code) { this.code = code; } }

function run({ module, memory, ctl, tid, arg, main, args, env }) {
  const enc = new TextEncoder();
  const dv = () => new DataView(memory.buffer);
  const u8 = () => new Uint8Array(memory.buffer);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const nowNs = () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

  // ctl[2] = number of the last answered call, ctl[1] = its result. Waking alone proves nothing:
  // the hub notifies after storing, so a late notify for the previous call can land while this
  // thread already waits on the next one. Only the call number says the answer is ours.
  let seq = 0;
  const rpc = (name, a) => {
    const want = (seq = (seq + 1) | 0);
    post({ name, args: a, seq: want });
    for (let got; (got = Atomics.load(ctl, 2)) !== want; ) Atomics.wait(ctl, 2, got);
    return Atomics.load(ctl, 1);
  };

  const strings = (list, ptrs, buf) => {
    const d = dv(), m = u8();
    for (const s of list) {
      const b = enc.encode(`${s}\0`);
      d.setUint32(ptrs, buf, true);
      m.set(b, buf);
      ptrs += 4;
      buf += b.length;
    }
    return 0;
  };
  const sizes = (list, countPtr, sizePtr) => {
    dv().setUint32(countPtr, list.length, true);
    dv().setUint32(sizePtr, list.reduce((n, s) => n + enc.encode(s).length + 1, 0), true);
    return 0;
  };

  const local = {
    args_get: (p, b) => strings(args, p, b),
    args_sizes_get: (c, s) => sizes(args, c, s),
    environ_get: (p, b) => strings(env, p, b),
    environ_sizes_get: (c, s) => sizes(env, c, s),
    clock_time_get: (_id, _precision, out) => (dv().setBigUint64(out, nowNs(), true), 0),
    clock_res_get: (_id, out) => (dv().setBigUint64(out, 1000n, true), 0),
    random_get: (ptr, len) => {
      // getRandomValues refuses shared memory, so fill a private buffer and copy it over.
      const tmp = new Uint8Array(len);
      for (let o = 0; o < len; o += 65536) crypto.getRandomValues(tmp.subarray(o, Math.min(len, o + 65536)));
      u8().set(tmp, ptr);
      return 0;
    },
    sched_yield: () => 0,
    proc_exit: (code) => { throw new Exit(code); },
    poll_oneoff: (inPtr, outPtr, nsubs, neventsPtr) => {
      // Sleeping (only clock subscriptions) needs no hub.
      const d = dv();
      let best = null;
      for (let i = 0; i < nsubs; i++) {
        const s = inPtr + i * 48;
        if (d.getUint8(s + 8) !== 0) return rpc("poll_oneoff", [inPtr, outPtr, nsubs, neventsPtr]);
        const t = d.getBigUint64(s + 24, true), abs = d.getUint16(s + 40, true) & 1;
        const ms = Number(abs ? t - nowNs() : t) / 1e6;
        if (!best || ms < best.ms) best = { ms, ud: d.getBigUint64(s, true) };
      }
      if (best && best.ms > 0) Atomics.wait(sleeper, 0, 0, best.ms);
      const n = best ? 1 : 0;
      if (best) {
        for (let i = 0; i < 32; i += 8) d.setBigUint64(outPtr + i, 0n, true);
        d.setBigUint64(outPtr, best.ud, true);
      }
      d.setUint32(neventsPtr, n, true);
      return 0;
    },
  };

  const imports = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.kind !== "function") continue;
    const ns = (imports[imp.module] ??= {});
    ns[imp.name] = imp.module === "wasi_snapshot_preview1" && local[imp.name]
      ? local[imp.name]
      : (...a) => rpc(imp.name, a);
  }
  (imports.env ??= {}).memory = memory;

  const instance = new WebAssembly.Instance(module, imports);
  try {
    if (main) {
      instance.exports._start();
      post({ exit: 0 });
    } else {
      instance.exports.wasi_thread_start(tid, arg);
      post({ done: true });
    }
  } catch (err) {
    if (err instanceof Exit) post({ exit: err.code });
    else post({ error: `${err?.stack ?? err}` });
  }
}

if (isNode) run((await import("node:worker_threads")).workerData);
else self.onmessage = (e) => run(e.data);
