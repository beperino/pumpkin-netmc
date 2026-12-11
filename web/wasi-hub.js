// NetMC web hosting: runs a wasm32-wasip1-threads program (Pumpkin) with every wasm thread in its
// own Worker. This hub lives on the main thread and owns all shared state: an in-memory file
// system, the sockets and the threads. Workers make each syscall by posting it here and blocking
// on Atomics.wait; the hub reads and writes their (shared) memory directly, then wakes them. The
// hub never blocks, so a syscall that has to wait (poll, stdin) stays pending until it can finish.
//
// Works in browsers and in Node (pass `spawnWorker`). Only the WASI calls Rust's std, tokio and
// mio use are implemented; anything else returns ENOSYS.

const E = { SUCCESS: 0, AGAIN: 6, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, NOTSUP: 58 };
const FT = { UNKNOWN: 0, CHAR: 2, DIR: 3, FILE: 4, SOCKET: 6 };
const PENDING = Symbol("pending");
// mio cannot wake a thread parked in poll_oneoff on WASI, so polls that wait on descriptors
// return at least this often and the runtime notices new work.
const MAX_FD_POLL_MS = 10;

const enc = new TextEncoder();
const dec = new TextDecoder();
const nowNs = () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

let nextIno = 1n;
const newDir = () => ({ kind: "dir", entries: new Map(), ino: nextIno++, mtime: nowNs() });
const newFile = () => ({ kind: "file", data: new Uint8Array(0), size: 0, ino: nextIno++, mtime: nowNs() });

/** Parses the limits of the imported shared memory ("env"."memory") from the wasm binary. */
export function importedMemoryLimits(bytes) {
  const b = new Uint8Array(bytes);
  let p = 8;
  const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  const name = () => { const n = leb(); const s = dec.decode(b.subarray(p, p + n)); p += n; return s; };
  while (p < b.length) {
    const id = b[p++], size = leb(), end = p + size;
    if (id === 2) {
      for (let n = leb(); n > 0; n--) {
        const mod = name(), field = name(), kind = b[p++];
        if (kind === 0) leb();
        else if (kind === 1) { p++; const f = leb(); leb(); if (f & 1) leb(); }
        else if (kind === 3) p += 2;
        else if (kind === 2) {
          const flags = leb(), initial = leb(), maximum = flags & 1 ? leb() : undefined;
          if (mod === "env" && field === "memory") return { initial, maximum, shared: !!(flags & 2) };
        } else throw new Error(`unknown import kind ${kind}`);
      }
    }
    p = end;
  }
  throw new Error("module does not import env.memory");
}

export class Hub {
  /**
   * @param {object} o
   * @param {WebAssembly.Module} o.module
   * @param {ArrayBuffer|Uint8Array} o.bytes  the module bytes, for its memory limits
   * @param {(tid: number, data: object, onMessage: (msg: object) => void) => {terminate(): void}} o.spawnWorker
   * @param {string[]} [o.args]
   * @param {Record<string,string>} [o.env]
   * @param {(fd: number, text: string) => void} [o.onOutput]  stdout (1) and stderr (2)
   * @param {object} [o.root]  file system to start with (see opfs.js `load`)
   */
  constructor({ module, bytes, spawnWorker, args = ["pumpkin-web"], env = {}, onOutput, root }) {
    this.module = module;
    const lim = importedMemoryLimits(bytes);
    this.memory = new WebAssembly.Memory({ initial: lim.initial, maximum: lim.maximum ?? 65536, shared: true });
    this.spawnWorker = spawnWorker;
    this.args = args;
    this.onOutput = onOutput ?? ((fd, t) => (fd === 2 ? console.error : console.log)(t.replace(/\n$/, "")));
    this.root = root ?? newDir();
    this.fds = new Map([
      [0, { type: "stdin" }],
      [1, { type: "stdout" }],
      [2, { type: "stderr" }],
      [3, { type: "dir", node: this.root, path: [], preopen: "/" }],
    ]);
    this.nextFd = 4;
    this.stdin = { chunks: [], eof: false };
    this.listener = { type: "listen", queue: [], seq: 0 };
    this.listenFd = this.addFd(this.listener);
    this.env = { ...env, PUMPKIN_LISTEN_FD: String(this.listenFd) };
    this.workers = new Map();
    this.nextTid = 1;
    this.pending = [];
    this.timer = null;
    this.exited = new Promise((r) => (this.resolveExit = r));
  }

  // ---- host API --------------------------------------------------------------------------

  start() {
    this.startThread(0, 0, true);
    return this.exited;
  }

  /** A new player connection; returns the handle to feed and close it. */
  connect(send, close) {
    const conn = { type: "sock", inbox: [], closed: false, seq: 0, send, close };
    this.listener.queue.push(conn);
    this.listener.seq++;
    this.wake();
    return {
      push: (bytes) => { conn.inbox.push(bytes); conn.seq++; this.wake(); },
      end: () => { conn.closed = true; conn.seq++; this.wake(); },
    };
  }

  writeStdin(text) {
    this.stdin.chunks.push(enc.encode(text));
    this.wake();
  }

  stop(code = 0) {
    for (const w of this.workers.values()) w.terminate();
    this.workers.clear();
    clearTimeout(this.timer);
    this.resolveExit(code);
  }

  // ---- threads ---------------------------------------------------------------------------

  startThread(tid, arg, main = false) {
    const ctl = new Int32Array(new SharedArrayBuffer(12));
    const worker = this.spawnWorker(tid, {
      module: this.module, memory: this.memory, ctl, tid, arg, main,
      args: this.args, env: Object.entries(this.env).map(([k, v]) => `${k}=${v}`),
    }, (msg) => this.onWorkerMessage(tid, ctl, msg));
    this.workers.set(tid, worker);
  }

  onWorkerMessage(tid, ctl, msg) {
    if (msg.exit !== undefined) return this.stop(msg.exit);
    if (msg.error) {
      this.onOutput(2, `[thread ${tid}] ${msg.error}\n`);
      return this.stop(134);
    }
    if (msg.done) { this.workers.delete(tid); return; }
    const call = { tid, ctl, seq: msg.seq, name: msg.name, args: msg.args };
    if (!this.run(call)) this.pending.push(call), this.schedule();
  }

  /** Runs a syscall; false while it has to wait. */
  run(call) {
    let r;
    this.current = call;
    try {
      const f = this[`sys_${call.name}`];
      r = f ? f.apply(this, call.args) : E.NOSYS;
      if (r === PENDING) return false;
    } catch (err) {
      this.onOutput(2, `[hub] ${call.name}: ${err.stack ?? err}\n`);
      r = E.INVAL;
    }
    Atomics.store(call.ctl, 1, r);
    Atomics.store(call.ctl, 2, call.seq);
    Atomics.notify(call.ctl, 2);
    return true;
  }

  wake() {
    if (!this.pending.length) return;
    const waiting = this.pending;
    this.pending = [];
    for (const call of waiting) if (!this.run(call)) this.pending.push(call);
    this.schedule();
  }

  schedule() {
    clearTimeout(this.timer);
    if (!this.pending.length) return;
    let next = Infinity;
    for (const c of this.pending) if (c.deadline !== undefined) next = Math.min(next, c.deadline);
    if (next !== Infinity) this.timer = setTimeout(() => this.wake(), Math.max(0, next - performance.now()));
  }

  // ---- memory helpers --------------------------------------------------------------------

  get dv() { return new DataView(this.memory.buffer); }
  get u8() { return new Uint8Array(this.memory.buffer); }
  str(ptr, len) { return dec.decode(this.u8.slice(ptr, ptr + len)); }
  iovs(ptr, len) {
    const dv = this.dv, out = [];
    for (let i = 0; i < len; i++) out.push([dv.getUint32(ptr + i * 8, true), dv.getUint32(ptr + i * 8 + 4, true)]);
    return out;
  }
  gather(ptr, len) {
    const parts = this.iovs(ptr, len), total = parts.reduce((n, [, l]) => n + l, 0);
    const out = new Uint8Array(total), u8 = this.u8;
    let o = 0;
    for (const [p, l] of parts) out.set(u8.subarray(p, p + l), o), (o += l);
    return out;
  }
  /** Copies `src` into the iovecs; returns the byte count. */
  scatter(ptr, len, src) {
    const u8 = this.u8;
    let o = 0;
    for (const [p, l] of this.iovs(ptr, len)) {
      const n = Math.min(l, src.length - o);
      u8.set(src.subarray(o, o + n), p);
      o += n;
      if (o >= src.length) break;
    }
    return o;
  }
  addFd(entry) { const fd = this.nextFd++; this.fds.set(fd, entry); return fd; }

  // ---- file system -----------------------------------------------------------------------

  /** Resolves `path` against directory fd `dirfd`; returns {parent, name, node, parts}. */
  lookup(dirfd, path) {
    const base = this.fds.get(dirfd);
    if (!base || base.type !== "dir") return { err: E.BADF };
    const parts = path.startsWith("/") ? [] : [...base.path];
    for (const seg of path.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") parts.pop(); else parts.push(seg);
    }
    let node = this.root, parent = null;
    for (let i = 0; i < parts.length; i++) {
      if (node.kind !== "dir") return { err: E.NOTDIR };
      parent = node;
      node = node.entries.get(parts[i]);
      if (!node) return i === parts.length - 1 ? { parent, name: parts[i], node: null, parts } : { err: E.NOENT };
    }
    return { parent, name: parts[parts.length - 1], node, parts };
  }

  writeFilestat(ptr, node) {
    const dv = this.dv;
    for (let i = 0; i < 64; i += 8) dv.setBigUint64(ptr + i, 0n, true);
    dv.setBigUint64(ptr + 8, node.ino ?? 0n, true);
    dv.setUint8(ptr + 16, node.kind === "dir" ? FT.DIR : node.kind === "file" ? FT.FILE : FT.SOCKET);
    dv.setBigUint64(ptr + 24, 1n, true);
    dv.setBigUint64(ptr + 32, BigInt(node.size ?? 0), true);
    for (const o of [40, 48, 56]) dv.setBigUint64(ptr + o, node.mtime ?? 0n, true);
  }

  fileWrite(f, at, bytes) {
    const end = at + bytes.length;
    if (end > f.data.length) {
      const grown = new Uint8Array(Math.max(end, f.data.length * 2, 4096));
      grown.set(f.data.subarray(0, f.size));
      f.data = grown;
    }
    if (at > f.size) f.data.fill(0, f.size, at);
    f.data.set(bytes, at);
    f.size = Math.max(f.size, end);
    f.mtime = nowNs();
    f.dirty = true;
  }

  sys_fd_prestat_get(fd, ptr) {
    const e = this.fds.get(fd);
    if (!e?.preopen) return E.BADF;
    this.dv.setUint32(ptr, 0, true);
    this.dv.setUint32(ptr + 4, enc.encode(e.preopen).length, true);
    return E.SUCCESS;
  }
  sys_fd_prestat_dir_name(fd, ptr, len) {
    const e = this.fds.get(fd);
    if (!e?.preopen) return E.BADF;
    this.u8.set(enc.encode(e.preopen).subarray(0, len), ptr);
    return E.SUCCESS;
  }

  sys_fd_fdstat_get(fd, ptr) {
    const e = this.fds.get(fd);
    if (!e) return E.BADF;
    const dv = this.dv;
    const ft = { dir: FT.DIR, file: FT.FILE, sock: FT.SOCKET, listen: FT.SOCKET }[e.type] ?? FT.CHAR;
    dv.setUint8(ptr, ft);
    dv.setUint16(ptr + 2, (e.append ? 1 : 0) | (e.nonblock ? 4 : 0), true);
    dv.setBigUint64(ptr + 8, 0xffffffffn * 2n ** 32n + 0xffffffffn, true);
    dv.setBigUint64(ptr + 16, 0xffffffffn * 2n ** 32n + 0xffffffffn, true);
    return E.SUCCESS;
  }
  sys_fd_fdstat_set_flags(fd, flags) {
    const e = this.fds.get(fd);
    if (!e) return E.BADF;
    e.append = !!(flags & 1);
    e.nonblock = !!(flags & 4);
    return E.SUCCESS;
  }
  sys_fd_fdstat_set_rights() { return E.SUCCESS; }

  sys_path_open(dirfd, _lookup, pathPtr, pathLen, oflags, _rb, _ri, fdflags, fdOut) {
    const r = this.lookup(dirfd, this.str(pathPtr, pathLen));
    if (r.err) return r.err;
    let node = r.node;
    if (!node) {
      if (!(oflags & 1)) return E.NOENT;
      if (oflags & 2) return E.NOENT;
      node = newFile();
      r.parent.entries.set(r.name, node);
      node.dirty = this.treeChanged = true;
    } else if (oflags & 4 && oflags & 1) return E.EXIST;
    if (oflags & 2 && node.kind !== "dir") return E.NOTDIR;
    if (node.kind === "file" && oflags & 8) node.size = 0, node.mtime = nowNs(), node.dirty = true;
    const fd = this.addFd(node.kind === "dir"
      ? { type: "dir", node, path: r.parts }
      : { type: "file", node, pos: 0, append: !!(fdflags & 1) });
    this.dv.setUint32(fdOut, fd, true);
    return E.SUCCESS;
  }

  sys_fd_close(fd) {
    const e = this.fds.get(fd);
    if (!e || fd < 3) return E.BADF;
    if (e.type === "sock" && !e.conn.closed) e.conn.closed = true, e.conn.close?.();
    this.fds.delete(fd);
    return E.SUCCESS;
  }

  sys_fd_read(fd, iovs, iovsLen, nread) {
    const e = this.fds.get(fd);
    if (!e) return E.BADF;
    if (e.type === "stdin") {
      if (!this.stdin.chunks.length) return this.stdin.eof ? (this.dv.setUint32(nread, 0, true), E.SUCCESS) : PENDING;
      const chunk = this.stdin.chunks.shift();
      const n = this.scatter(iovs, iovsLen, chunk);
      if (n < chunk.length) this.stdin.chunks.unshift(chunk.subarray(n));
      this.dv.setUint32(nread, n, true);
      return E.SUCCESS;
    }
    if (e.type === "sock") return this.sockRead(e, iovs, iovsLen, nread);
    if (e.type !== "file") return E.BADF;
    const f = e.node, n = this.scatter(iovs, iovsLen, f.data.subarray(Math.min(e.pos, f.size), f.size));
    e.pos += n;
    this.dv.setUint32(nread, n, true);
    return E.SUCCESS;
  }
  sys_fd_pread(fd, iovs, iovsLen, offset, nread) {
    const e = this.fds.get(fd);
    if (e?.type !== "file") return E.BADF;
    const f = e.node, at = Number(offset);
    this.dv.setUint32(nread, this.scatter(iovs, iovsLen, f.data.subarray(Math.min(at, f.size), f.size)), true);
    return E.SUCCESS;
  }

  sys_fd_write(fd, iovs, iovsLen, nwritten) {
    const e = this.fds.get(fd);
    if (!e) return E.BADF;
    const bytes = this.gather(iovs, iovsLen);
    if (e.type === "stdout" || e.type === "stderr") this.onOutput(fd, dec.decode(bytes));
    else if (e.type === "sock") { if (e.conn.closed) return 64; e.conn.send(bytes); }
    else if (e.type === "file") {
      if (e.append) e.pos = e.node.size;
      this.fileWrite(e.node, e.pos, bytes);
      e.pos += bytes.length;
    } else return E.BADF;
    this.dv.setUint32(nwritten, bytes.length, true);
    return E.SUCCESS;
  }
  sys_fd_pwrite(fd, iovs, iovsLen, offset, nwritten) {
    const e = this.fds.get(fd);
    if (e?.type !== "file") return E.BADF;
    const bytes = this.gather(iovs, iovsLen);
    this.fileWrite(e.node, Number(offset), bytes);
    this.dv.setUint32(nwritten, bytes.length, true);
    return E.SUCCESS;
  }

  sys_fd_seek(fd, offset, whence, out) {
    const e = this.fds.get(fd);
    if (e?.type !== "file") return E.BADF;
    const base = [0, e.pos, e.node.size][whence];
    const pos = base + Number(offset);
    if (base === undefined || pos < 0) return E.INVAL;
    e.pos = pos;
    this.dv.setBigUint64(out, BigInt(pos), true);
    return E.SUCCESS;
  }
  sys_fd_tell(fd, out) { return this.sys_fd_seek(fd, 0n, 1, out); }

  sys_fd_filestat_get(fd, ptr) {
    const e = this.fds.get(fd);
    if (!e) return E.BADF;
    this.writeFilestat(ptr, e.node ?? { kind: e.type === "sock" ? "sock" : "char" });
    return E.SUCCESS;
  }
  sys_fd_filestat_set_size(fd, size) {
    const e = this.fds.get(fd);
    if (e?.type !== "file") return E.BADF;
    const n = Number(size);
    if (n > e.node.size) this.fileWrite(e.node, n, new Uint8Array(0));
    e.node.size = n;
    e.node.dirty = true;
    return E.SUCCESS;
  }
  sys_fd_filestat_set_times() { return E.SUCCESS; }
  sys_fd_sync() { return E.SUCCESS; }
  sys_fd_datasync() { return E.SUCCESS; }
  sys_fd_advise() { return E.SUCCESS; }
  sys_fd_allocate() { return E.SUCCESS; }

  sys_path_filestat_get(dirfd, _flags, pathPtr, pathLen, ptr) {
    const r = this.lookup(dirfd, this.str(pathPtr, pathLen));
    if (r.err) return r.err;
    if (!r.node) return E.NOENT;
    this.writeFilestat(ptr, r.node);
    return E.SUCCESS;
  }
  sys_path_filestat_set_times() { return E.SUCCESS; }

  sys_path_create_directory(dirfd, pathPtr, pathLen) {
    const r = this.lookup(dirfd, this.str(pathPtr, pathLen));
    if (r.err) return r.err;
    if (r.node) return E.EXIST;
    r.parent.entries.set(r.name, newDir());
    this.treeChanged = true;
    return E.SUCCESS;
  }
  sys_path_remove_directory(dirfd, pathPtr, pathLen) {
    const r = this.lookup(dirfd, this.str(pathPtr, pathLen));
    if (r.err) return r.err;
    if (!r.node) return E.NOENT;
    if (r.node.kind !== "dir") return E.NOTDIR;
    if (r.node.entries.size) return E.NOTEMPTY;
    r.parent.entries.delete(r.name);
    this.treeChanged = true;
    return E.SUCCESS;
  }
  sys_path_unlink_file(dirfd, pathPtr, pathLen) {
    const r = this.lookup(dirfd, this.str(pathPtr, pathLen));
    if (r.err) return r.err;
    if (!r.node) return E.NOENT;
    if (r.node.kind === "dir") return E.ISDIR;
    r.parent.entries.delete(r.name);
    this.treeChanged = true;
    return E.SUCCESS;
  }
  sys_path_rename(fd, oldPtr, oldLen, newFd, newPtr, newLen) {
    const a = this.lookup(fd, this.str(oldPtr, oldLen));
    if (a.err) return a.err;
    if (!a.node) return E.NOENT;
    const b = this.lookup(newFd, this.str(newPtr, newLen));
    if (b.err) return b.err;
    if (b.node?.kind === "dir" && b.node.entries.size) return E.NOTEMPTY;
    a.parent.entries.delete(a.name);
    b.parent.entries.set(b.name, a.node);
    // Saved storage still has it under the old name: write it all again under the new one.
    const mark = (n) => (n.kind === "dir" ? n.entries.forEach(mark) : (n.dirty = true));
    mark(a.node);
    this.treeChanged = true;
    return E.SUCCESS;
  }
  sys_path_readlink() { return E.INVAL; }
  sys_path_symlink() { return E.NOTSUP; }
  sys_path_link() { return E.NOTSUP; }

  sys_fd_readdir(fd, buf, bufLen, cookie, usedPtr) {
    const e = this.fds.get(fd);
    if (e?.type !== "dir") return E.BADF;
    const list = [[".", e.node], ["..", e.node], ...e.node.entries];
    const dv = this.dv, u8 = this.u8;
    let used = 0;
    for (let i = Number(cookie); i < list.length && used < bufLen; i++) {
      const [name, node] = list[i], nb = enc.encode(name);
      const ent = new DataView(new ArrayBuffer(24));
      ent.setBigUint64(0, BigInt(i + 1), true);
      ent.setBigUint64(8, node.ino, true);
      ent.setUint32(16, nb.length, true);
      ent.setUint8(20, node.kind === "dir" ? FT.DIR : FT.FILE);
      const whole = new Uint8Array(24 + nb.length);
      whole.set(new Uint8Array(ent.buffer));
      whole.set(nb, 24);
      const n = Math.min(whole.length, bufLen - used);
      u8.set(whole.subarray(0, n), buf + used);
      used += n;
    }
    dv.setUint32(usedPtr, used, true);
    return E.SUCCESS;
  }

  sys_fd_renumber(from, to) {
    const e = this.fds.get(from);
    if (!e) return E.BADF;
    this.fds.set(to, e);
    this.fds.delete(from);
    return E.SUCCESS;
  }

  // ---- sockets ---------------------------------------------------------------------------

  sys_sock_accept(fd, _flags, fdOut) {
    const e = this.fds.get(fd);
    if (e?.type !== "listen") return E.BADF;
    const conn = e.queue.shift();
    if (!conn) return E.AGAIN;
    this.dv.setUint32(fdOut, this.addFd({ type: "sock", conn, nonblock: true }), true);
    return E.SUCCESS;
  }

  sockRead(e, iovs, iovsLen, nread) {
    const c = e.conn;
    if (!c.inbox.length) {
      if (c.closed) return this.dv.setUint32(nread, 0, true), E.SUCCESS;
      return e.nonblock ? E.AGAIN : PENDING;
    }
    let total = 0;
    for (const [p, l] of this.iovs(iovs, iovsLen)) {
      let off = 0;
      while (off < l && c.inbox.length) {
        const chunk = c.inbox[0], n = Math.min(l - off, chunk.length);
        this.u8.set(chunk.subarray(0, n), p + off);
        off += n;
        if (n === chunk.length) c.inbox.shift(); else c.inbox[0] = chunk.subarray(n);
      }
      total += off;
      if (!c.inbox.length) break;
    }
    this.dv.setUint32(nread, total, true);
    return E.SUCCESS;
  }
  sys_sock_recv(fd, iovs, iovsLen, _flags, nread, roflags) {
    const e = this.fds.get(fd);
    if (e?.type !== "sock") return E.BADF;
    const r = this.sockRead(e, iovs, iovsLen, nread);
    if (r === E.SUCCESS) this.dv.setUint16(roflags, 0, true);
    return r;
  }
  sys_sock_send(fd, iovs, iovsLen, _flags, nwritten) { return this.sys_fd_write(fd, iovs, iovsLen, nwritten); }
  sys_sock_shutdown(fd) {
    const e = this.fds.get(fd);
    if (e?.type !== "sock") return E.BADF;
    if (!e.conn.closed) e.conn.closed = true, e.conn.close?.();
    return E.SUCCESS;
  }

  readable(e) {
    if (!e) return true;
    if (e.type === "listen") return e.queue.length > 0;
    if (e.type === "sock") return e.conn.inbox.length > 0 || e.conn.closed;
    if (e.type === "stdin") return this.stdin.chunks.length > 0 || this.stdin.eof;
    return true;
  }

  sys_poll_oneoff(inPtr, outPtr, nsubs, neventsPtr) {
    const dv = this.dv, now = performance.now();
    const events = [];
    let deadline = Infinity, hasFd = false, clockUd = null;
    for (let i = 0; i < nsubs; i++) {
      const s = inPtr + i * 48, ud = dv.getBigUint64(s, true), tag = dv.getUint8(s + 8);
      if (tag === 0) {
        const timeout = dv.getBigUint64(s + 24, true), abs = dv.getUint16(s + 40, true) & 1;
        const ms = abs ? Number(timeout - nowNs()) / 1e6 : Number(timeout) / 1e6;
        if (ms <= 0) events.push([ud, 0, 0]);
        else { deadline = Math.min(deadline, now + ms); clockUd = ud; }
      } else {
        hasFd = true;
        const fd = dv.getUint32(s + 16, true), e = this.fds.get(fd);
        if (!e) events.push([ud, E.BADF, tag]);
        else if (e.type === "listen" || e.type === "sock") {
          // Edge-triggered, as tokio expects: each change is reported once. Readable after new
          // data or a close; writable once, since sends never block.
          const src = e.type === "listen" ? e : e.conn;
          if (tag === 2 ? e.type === "sock" && !e.wseen : this.readable(e) && e.rseen !== src.seq) {
            if (tag === 2) e.wseen = true; else e.rseen = src.seq;
            events.push([ud, 0, tag, e.type === "sock" && e.conn.closed ? 1 : 0]);
          }
        } else events.push([ud, 0, tag]);
      }
    }
    // A waiting call keeps the deadline of its first attempt.
    const call = this.current;
    if (!events.length) {
      if (call.deadline === undefined) {
        call.deadline = Math.min(deadline, hasFd ? now + MAX_FD_POLL_MS : Infinity);
        call.clockUd = clockUd;
      }
      if (now < call.deadline) return PENDING;
      if (call.clockUd !== null) events.push([call.clockUd, 0, 0]);
    }
    events.forEach(([ud, err, type, hup = 0], i) => {
      const o = outPtr + i * 32;
      dv.setBigUint64(o, ud, true);
      dv.setUint16(o + 8, err, true);
      dv.setUint8(o + 10, type);
      dv.setBigUint64(o + 16, type ? 1n : 0n, true);
      dv.setUint16(o + 24, hup, true);
    });
    dv.setUint32(neventsPtr, events.length, true);
    return E.SUCCESS;
  }

  // ---- process ---------------------------------------------------------------------------

  "sys_thread-spawn"(arg) {
    const tid = this.nextTid++;
    this.startThread(tid, arg);
    return tid;
  }
  sys_sched_yield() { return E.SUCCESS; }
}

export { newDir, newFile };
