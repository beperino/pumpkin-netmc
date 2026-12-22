// NetMC web hosting: the browser's NetMC agent. Does what the NetMC app does for a server on a
// PC: gets a token from the license server (this tab is a "PC" with its own Ed25519 key), opens
// a tunnel to a NetMC proxy (over a WebSocket, see the proxy's websocket.rs), registers the
// server's address and hands each arriving player to the hub as a connection.
//
// Wire formats are the ones in crates/tunnel-proto (mux.rs, control.rs, data.rs).

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---- identity and license server -----------------------------------------------------------

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function idb(op) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("netmc-web", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("keys", "readwrite");
      const req = op(tx.objectStore("keys"));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
}

/** This browser's agent key (Ed25519, private part not extractable), made once and kept. */
export async function identity() {
  let pair = await idb((s) => s.get("agent"));
  if (!pair) {
    pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
    await idb((s) => s.put(pair, "agent"));
  }
  const apk = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { apk, sign: async (bytes) => new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, bytes)) };
}

/** POST /v1/token, signed like the app's requests (website/server/license.ts `verifyRequest`).
 *  `browser`: this is a browser tab (up to 3 addresses it can rename, see /v1/browser-names). */
export async function fetchToken(api, id, names = []) {
  const ts = Math.floor(Date.now() / 1000);
  const parts = ["netmc-license-v1", "token", id.apk, String(ts), "", names.join("\n")];
  const sig = b64url(await id.sign(enc.encode(parts.join("\0"))));
  const res = await fetch(`${api}/v1/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apk: id.apk, ts, sig, names, browser: true }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `license server: HTTP ${res.status}`);
  return body;
}

/** POST /v1/browser-names: {op: "add"} | {op: "rename", from, to} | {op: "drop", name}.
 *  Returns the token response plus `name` (the new or renamed address). */
export async function browserNames(api, id, op) {
  const ts = Math.floor(Date.now() / 1000), raw = JSON.stringify(op);
  const sig = b64url(await id.sign(enc.encode(["netmc-license-v1", "browser-names", id.apk, String(ts), "", raw].join("\0"))));
  const res = await fetch(`${api}/v1/browser-names`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apk: id.apk, ts, sig, op: raw }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `license server: HTTP ${res.status}`);
  return body;
}

/** POST /v1/report: this tab's server for the website's server list (signed like the app's). */
export async function report(api, id, servers) {
  const ts = Math.floor(Date.now() / 1000), raw = JSON.stringify(servers);
  const sig = b64url(await id.sign(enc.encode(["netmc-license-v1", "report", id.apk, String(ts), "", raw].join("\0"))));
  const res = await fetch(`${api}/v1/report`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apk: id.apk, ts, sig, report: raw }) });
  if (!res.ok) throw new Error(`license server: HTTP ${res.status}`);
}

// ---- mux (tunnel-proto mux.rs) -------------------------------------------------------------

const T_DATA = 0, T_WINDOW = 1, T_PING = 2, T_GOAWAY = 3;
const F_SYN = 1, F_FIN = 2, F_RST = 4, F_ACK = 8;
const MAX_PAYLOAD = 16 * 1024;
const INITIAL_WINDOW = 256 * 1024;

class Mux {
  constructor(send, onStream) {
    this.sendRaw = send;
    this.onStream = onStream;
    this.streams = new Map();
    this.buf = new Uint8Array(0);
  }

  frame(id, type, flags, payload = new Uint8Array(0)) {
    const f = new Uint8Array(8 + payload.length), dv = new DataView(f.buffer);
    dv.setUint32(0, id);
    f[4] = type;
    f[5] = flags;
    dv.setUint16(6, payload.length);
    f.set(payload, 8);
    this.sendRaw(f);
  }

  stream(id) {
    const s = { id, credit: INITIAL_WINDOW, unacked: 0, queue: [], onData: () => {}, onEnd: () => {}, finQueued: false, done: false };
    this.streams.set(id, s);
    return s;
  }

  open(id) {
    const s = this.stream(id);
    this.frame(id, T_DATA, F_SYN);
    return s;
  }

  write(s, bytes) {
    if (s.done) return;
    s.queue.push(bytes);
    this.drain(s);
  }

  /** Clean end of our direction, after everything queued. */
  finish(s) {
    if (s.done || s.finQueued) return;
    s.finQueued = true;
    this.drain(s);
  }

  reset(s) {
    if (s.done) return;
    this.frame(s.id, T_DATA, F_RST);
    this.close(s);
  }

  close(s) {
    s.done = true;
    this.streams.delete(s.id);
  }

  drain(s) {
    while (s.queue.length && s.credit > 0) {
      const chunk = s.queue[0], n = Math.min(chunk.length, MAX_PAYLOAD, s.credit);
      this.frame(s.id, T_DATA, 0, chunk.subarray(0, n));
      s.credit -= n;
      if (n === chunk.length) s.queue.shift(); else s.queue[0] = chunk.subarray(n);
    }
    if (!s.queue.length && s.finQueued && !s.finSent) {
      s.finSent = true;
      this.frame(s.id, T_DATA, F_FIN);
      if (s.peerFin) this.close(s);
    }
  }

  receive(bytes) {
    const joined = new Uint8Array(this.buf.length + bytes.length);
    joined.set(this.buf);
    joined.set(bytes, this.buf.length);
    let off = 0;
    while (joined.length - off >= 8) {
      const dv = new DataView(joined.buffer, joined.byteOffset + off);
      const id = dv.getUint32(0), type = joined[off + 4], flags = joined[off + 5], len = dv.getUint16(6);
      if (len > MAX_PAYLOAD) throw new Error("mux frame too large");
      if (joined.length - off < 8 + len) break;
      this.handle(id, type, flags, joined.subarray(off + 8, off + 8 + len));
      off += 8 + len;
    }
    this.buf = joined.slice(off);
  }

  handle(id, type, flags, payload) {
    if (type === T_DATA) {
      let s = this.streams.get(id);
      if (!s) {
        if (!(flags & F_SYN)) return;
        s = this.stream(id);
        this.onStream(s);
      }
      if (payload.length) {
        s.unacked += payload.length;
        // Bytes are handed on at once, so credit goes back as soon as half the window is used.
        if (s.unacked >= INITIAL_WINDOW / 2) {
          const w = new Uint8Array(4);
          new DataView(w.buffer).setUint32(0, s.unacked);
          this.frame(id, T_WINDOW, 0, w);
          s.unacked = 0;
        }
        s.onData(payload);
      }
      if (flags & F_RST) { this.close(s); s.onEnd(); }
      else if (flags & F_FIN) {
        s.peerFin = true;
        s.onEnd();
        if (s.finSent) this.close(s);
      }
    } else if (type === T_WINDOW) {
      const s = this.streams.get(id);
      if (s) s.credit += new DataView(payload.buffer, payload.byteOffset).getUint32(0), this.drain(s);
    } else if (type === T_PING) {
      if (!(flags & F_ACK)) this.frame(0, T_PING, F_ACK, payload.slice());
    } else if (type === T_GOAWAY) {
      throw new Error(`proxy closed the tunnel: ${dec.decode(payload.subarray(4))}`);
    }
  }
}

// ---- control messages (tunnel-proto control.rs) --------------------------------------------

const C = { HELLO: 0x01, REGISTER: 0x02, REFRESH: 0x04, PING: 0x10, PONG: 0x11, GOODBYE: 0x12, HELLO_OK: 0x81, HELLO_ERR: 0x82, REGISTER_OK: 0x83, REGISTER_ERR: 0x84, ROUTE_LOST: 0x85, DRAIN: 0x86, REFRESH_OK: 0x87, REFRESH_ERR: 0x88 };
const HELLO_ERRORS = ["", "bad token", "token expired", "token revoked", "unknown signing key", "bad key proof", "unsupported version", "proxy overloaded", "proxy is shutting down", "protocol error"];
const REGISTER_ERRORS = ["", "this address is not in the token", "address is used by another server", "too many addresses", "invalid address"];
const ROUTE_ID = 1;

function controlFrame(type, ...parts) {
  const body = parts.flatMap((p) => [...p]);
  const out = new Uint8Array(3 + body.length);
  new DataView(out.buffer).setUint16(0, body.length + 1);
  out[2] = type;
  out.set(body, 3);
  return out;
}
const u8 = (n) => [n];
const u16 = (n) => [n >> 8, n & 255];
const u32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const shortBytes = (b) => [b.length, ...b];
const longBytes = (b) => [...u16(b.length), ...b];

/** Length of a complete DataOpen header at the start of `b` (data.rs), 0 if more is needed. */
function dataOpenLength(b) {
  if (b.length >= 1 && b[0] !== 0xd1) throw new Error("bad data stream header");
  if (b.length < 16) return 0;
  const total = 16 + (b[15] === 4 ? 4 : b[15] === 6 ? 16 : NaN) + 2;
  if (Number.isNaN(total)) throw new Error("bad address family");
  return b.length >= total ? total : 0;
}

// ---- direct connections (WebRTC, for the NetMC Direct mod) --------------------------------

/** After a NUL in the handshake's hostname, like Forge's markers, so the proxy still routes it. */
const DIRECT_MARKER = enc.encode("\0netmc-rtc");
const STUN = "stun:stun.l.google.com:19302";
const STUNS = { urls: [STUN, "stun:stun.cloudflare.com:3478"] };

let relay = null; // { server, until }
/** The NetMC relay (TURN) with fresh credentials from the website, or null where there is none (local dev). */
async function relayServer() {
  if (relay && Date.now() < relay.until) return relay.server;
  try {
    const r = await fetch("/api/turn", { cache: "no-store" });
    if (!r.ok) return null;
    const { urls, username, credential, ttl } = await r.json();
    relay = { server: { urls, username, credential }, until: Date.now() + (ttl - 300) * 1000 };
    return relay.server;
  } catch {
    return null;
  }
}
/** Largest data channel message every WebRTC stack accepts in one piece. */
const CHUNK = 16 * 1024;

const varint = (v) => { const b = []; do { let x = v & 127; v >>>= 7; if (v) x |= 128; b.push(x); } while (v); return b; };

/** The Minecraft frame (varint length + body) at `at`: where its body starts and ends, or null if incomplete. */
function frame(b, at) {
  let len = 0, i = at;
  for (let shift = 0; ; shift += 7) {
    if (i >= b.length) return null;
    if (shift > 28) throw new Error("bad frame length");
    const x = b[i++];
    len |= (x & 127) << shift;
    if (!(x & 128)) break;
  }
  return i + len <= b.length ? { start: i, end: i + len } : null;
}

/** The handshake's next state (1 status, 2 login, 3 transfer) from its frame, or -1. */
export function nextState(b, f) {
  let i = f.start;
  const rd = () => {
    let v = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      if (i >= f.end) return -1;
      const x = b[i++];
      v |= (x & 127) << shift;
      if (!(x & 128)) return v;
    }
    return -1;
  };
  if (rd() !== 0) return -1; // packet id
  rd(); // protocol
  const len = rd();
  if (len < 0) return -1;
  i += len + 2; // host, port
  return rd();
}

const MOD_URL = "https://netmc.org/plugins";
/** Shown to players who join through the proxy: browser servers take direct connections only. */
const NEED_MOD = JSON.stringify({ text: "", extra: [
  { text: "This server needs the NetMC Direct mod\n\n", color: "white" },
  { text: "Get it at ", color: "gray" },
  { text: "netmc.org/plugins", color: "green", underlined: true,
    clickEvent: { action: "open_url", value: MOD_URL }, click_event: { action: "open_url", url: MOD_URL } },
  { text: "\n\nAlready have it? Your network could not connect directly. Try another network.", color: "gray" },
] });

/** A login-state Disconnect frame (packet 0x00 with the reason as JSON), before compression starts. */
export function loginDisconnect(json) {
  const s = enc.encode(json);
  const body = [0, ...varint(s.length), ...s];
  return new Uint8Array([...varint(body.length), ...body]);
}

function hasMarker(b) {
  outer: for (let i = 0; i + DIRECT_MARKER.length <= b.length; i++) {
    for (let j = 0; j < DIRECT_MARKER.length; j++) if (b[i + j] !== DIRECT_MARKER[j]) continue outer;
    return true;
  }
  return false;
}

/** Answers a player's offer; their game then talks to this tab's server over the data channel. */
async function answerDirect(hub, offerJson, log) {
  // With the relay, players get in even when this device's network won't take direct connections.
  const turn = await relayServer();
  const pc = new RTCPeerConnection({ iceServers: turn ? [STUNS, turn] : [STUNS] });
  pc.ondatachannel = ({ channel }) => {
    channel.binaryType = "arraybuffer";
    const start = () => {
      log("[netmc] a player connected directly (WebRTC)\n");
      const conn = hub.connect((b) => {
        if (channel.readyState !== "open") return;
        for (let i = 0; i < b.length; i += CHUNK) channel.send(b.slice(i, i + CHUNK));
      }, () => { channel.close(); pc.close(); });
      channel.onmessage = (e) => conn.push(new Uint8Array(e.data));
      channel.onclose = () => { conn.end(); pc.close(); };
    };
    if (channel.readyState === "open") start(); else channel.onopen = start;
  };
  // Diagnostics for the host's console: which routes each side offered and how the attempt ended.
  let reported = false;
  const fail = (why) => {
    if (reported) return;
    reported = true;
    log(`[netmc] direct connection failed: ${why}\n`);
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === "failed") fail("no route between the player and this device worked (ICE failed)");
    if (pc.iceConnectionState === "connected" && !reported) {
      reported = true;
      pc.getStats().then((stats) => {
        for (const s of stats.values()) {
          if (s.type !== "candidate-pair" || s.state !== "succeeded" || !s.nominated) continue;
          const l = stats.get(s.localCandidateId), r = stats.get(s.remoteCandidateId);
          log(`[netmc] direct route: this device ${routeName(l?.candidateType)} ↔ player ${routeName(r?.candidateType)}\n`);
          return;
        }
      }).catch(() => {});
    }
  };
  // No direct path within 20 s: give up (the game falls back to the proxy on its side).
  setTimeout(() => {
    if (pc.connectionState !== "connected") {
      fail(`timed out (ICE ${pc.iceConnectionState})`);
      pc.close();
    }
  }, 20_000);
  const offer = JSON.parse(offerJson);
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  // All candidates in one answer: signalling is a single request and reply.
  // Phones can take several seconds to hear back from STUN; without that public candidate the
  // player can't reach this device. Wait for it, and for the relay address, which comes a moment
  // later (the helper allows 10 s for the whole reply).
  await new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && resolve();
    pc.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate?.type === "relay") setTimeout(resolve, 100);
      if (candidate?.type === "srflx") setTimeout(resolve, turn ? 2000 : 300);
    });
    setTimeout(resolve, 7000);
  });
  const mine = candidateKinds(pc.localDescription.sdp), theirs = candidateKinds(offer.sdp ?? "");
  log(`[netmc] direct join attempt. Player offers: ${describeKinds(theirs)}. This device offers: ${describeKinds(mine)}\n`);
  if (!mine.public && !mine.relay) log("[netmc] hint: this device found no public route; its network may block UDP (try another Wi-Fi or mobile data)\n");
  if (!theirs.public) log("[netmc] hint: the player found no public route; their network may block UDP\n");
  return JSON.stringify(pc.localDescription);
}

/** Counts ICE candidates in an SDP by kind, without addresses: local, local hidden behind a .local name, public, relay. */
export function candidateKinds(sdp) {
  const k = { local: 0, hidden: 0, public: 0, relay: 0, tcp: 0 };
  for (const m of sdp.matchAll(/a=candidate:\S+ \d+ (\w+) \d+ (\S+) \d+ typ (\w+)/g)) {
    if (m[1].toLowerCase() === "tcp") k.tcp++;
    else if (m[3] === "host") m[2].endsWith(".local") ? k.hidden++ : k.local++;
    else if (m[3] === "srflx" || m[3] === "prflx") k.public++;
    else if (m[3] === "relay") k.relay++;
  }
  return k;
}

const describeKinds = (k) => Object.entries({ local: "local", hidden: "local (hidden name)", public: "public", relay: "relay", tcp: "TCP" })
  .filter(([key]) => k[key]).map(([key, name]) => `${k[key]} ${name}`).join(", ") || "nothing";

const routeName = (t) => ({ host: "local network", srflx: "public address", prflx: "public address", relay: "relay" })[t] ?? t ?? "?";

// ---- the agent -----------------------------------------------------------------------------

/**
 * Keeps this tab's server reachable through a NetMC proxy until `stop()`.
 * @param {object} o
 * @param {{connect(send: (b: Uint8Array) => void, close: () => void): {push(b: Uint8Array): void, end(): void}}} o.hub
 * @param {string} o.tunnelUrl  wss://…/tunnel of the proxy
 * @param {string} o.api  license server base, e.g. "/api"
 * @param {string} [o.publicDomain]  shown domain for the token's domain (e.g. "de.netmc.org")
 * @param {(text: string) => void} o.log
 * @param {(state: {status: string, address?: string}) => void} o.onState
 * @param {(host: string) => object[]} [o.info]  every server of this browser for the website's
 *   server list (name, platform, version, whitelist, joined), given this tab's address; reported
 *   when online and every 10 minutes (a report replaces the browser's previous one)
 * @param {(hosts: string[]) => string} [o.pickHost]  which of the token's addresses this server
 *   uses (default: the first)
 * @param {string[]} [o.known]  the addresses this browser's servers use, so they are kept
 */
export function startAgent({ hub, tunnelUrl, api, publicDomain, log, onState, info, pickHost = (hosts) => hosts[0], known = [] }) {
  let stopped = false, ws = null, retry = 1000, refreshTimer = null, reportTimer = null;

  async function run() {
    const id = await identity();
    let tok = await fetchToken(api, id, known);
    const host = tok.hosts?.length ? pickHost(tok.hosts) : undefined;
    if (!host) throw new Error("the license server gave this browser no address");
    const sendInfo = () => info && report(api, id, info(host)).catch((e) => log(`[netmc] server list report failed: ${e.message ?? e}\n`));
    clearInterval(reportTimer);
    reportTimer = setInterval(sendInfo, 10 * 60_000);
    // Confirm the address is in use, which keeps it reserved for this browser.
    tok = await fetchToken(api, id, [host]);
    const shown = publicDomain && tok.domain ? host.replace(new RegExp(`${tok.domain.replace(/\./g, "\\.")}$`), publicDomain) : host;
    onState({ status: "connecting", address: shown });

    ws = new WebSocket(tunnelUrl);
    ws.binaryType = "arraybuffer";
    const players = new Map();
    let mux = null, ctl = null, ctlBuf = new Uint8Array(0);

    const sendCtl = (bytes) => mux.write(ctl, bytes);
    const onControl = (type, r) => {
      if (type === C.HELLO_OK) {
        sendCtl(controlFrame(C.REGISTER, u16(1), u32(ROUTE_ID), u8(0), shortBytes(enc.encode(host))));
      } else if (type === C.HELLO_ERR) {
        // OVERLOADED carries the real reason ("too many tunnels for this account").
        const why = r[0] === 7 && r.length > 1 ? new TextDecoder().decode(r.subarray(2, 2 + r[1])) : "";
        throw new Error(`proxy refused the tunnel: ${why || (HELLO_ERRORS[r[0]] ?? r[0])}`);
      } else if (type === C.REGISTER_OK) {
        retry = 1000;
        onState({ status: "online", address: shown });
        log(`[netmc] online: players join with ${shown}\n`);
        sendInfo();
      } else if (type === C.REGISTER_ERR) {
        throw new Error(`proxy refused the address: ${REGISTER_ERRORS[r[2]] ?? r[2]}`);
      } else if (type === C.ROUTE_LOST) {
        onState({ status: "offline", address: shown });
        log("[netmc] another server took over this address\n");
      } else if (type === C.PING) {
        sendCtl(controlFrame(C.PONG, r.subarray(0, 8)));
      } else if (type === C.DRAIN || type === C.GOODBYE) {
        ws.close();
      } else if (type === C.REFRESH_ERR) {
        log(`[netmc] token refresh refused: ${HELLO_ERRORS[r[0]] ?? r[0]}\n`);
      }
    };

    const onPlayerStream = (s) => {
      let head = new Uint8Array(0), conn = null, signalling = false;
      s.onData = (bytes) => {
        if (conn) return conn.push(bytes);
        if (signalling) return;
        const joined = new Uint8Array(head.length + bytes.length);
        joined.set(head);
        joined.set(bytes, head.length);
        head = joined;
        const n = dataOpenLength(head);
        if (!n) return;
        // The player's handshake decides: the NetMC Direct mod's offer, or a normal player.
        const first = frame(head, n);
        if (!first) return;
        if (hasMarker(head.subarray(n, first.end))) {
          const offer = frame(head, first.end);
          if (!offer) return;
          signalling = true;
          const reply = (text) => {
            const body = enc.encode(text);
            mux.write(s, new Uint8Array([0, ...varint(body.length), ...body]));
            mux.finish(s);
          };
          answerDirect(hub, new TextDecoder().decode(head.subarray(offer.start, offer.end)), log)
            .then(reply, (e) => { log(`[netmc] direct connection failed: ${e.message ?? e}\n`); reply(""); });
          return;
        }
        // Status byte first (AcceptStatus::Ok), then whatever the server sends.
        mux.write(s, new Uint8Array([0]));
        // Joins only work directly (NetMC Direct mod); the server list ping still goes through.
        const state = nextState(head, first);
        if (state === 2 || state === 3) {
          signalling = true;
          log("[netmc] turned away a player without a direct connection (needs the NetMC Direct mod)\n");
          mux.write(s, loginDisconnect(NEED_MOD));
          mux.finish(s);
          return;
        }
        conn = hub.connect((b) => mux.write(s, b.slice()), () => mux.finish(s));
        players.set(s.id, conn);
        if (head.length > n) conn.push(head.slice(n));
      };
      s.onEnd = () => { conn?.end(); players.delete(s.id); };
    };

    let challenge = null, inbox = Promise.resolve();
    await new Promise((resolve, reject) => {
      // One message at a time, in order: the first one is signed asynchronously.
      ws.onmessage = (e) => { inbox = inbox.then(() => onMessage(new Uint8Array(e.data))); };
      const onMessage = async (bytes) => {
        try {
          if (!challenge) {
            // First message: the proxy's challenge, signed instead of a TLS exporter.
            challenge = bytes;
            const pop = await id.sign(new Uint8Array([...enc.encode("mcpt-pop-v1\0"), ...challenge]));
            mux = new Mux((f) => ws.readyState === WebSocket.OPEN && ws.send(f), onPlayerStream);
            ctl = mux.open(ROUTE_ID);
            ctl.onData = (b) => {
              const joined = new Uint8Array(ctlBuf.length + b.length);
              joined.set(ctlBuf);
              joined.set(b, ctlBuf.length);
              let off = 0;
              while (joined.length - off >= 2) {
                const len = (joined[off] << 8) | joined[off + 1];
                if (joined.length - off < 2 + len) break;
                onControl(joined[off + 2], joined.subarray(off + 3, off + 2 + len));
                off += 2 + len;
              }
              ctlBuf = joined.slice(off);
            };
            ctl.onEnd = () => ws.close();
            sendCtl(controlFrame(C.HELLO, enc.encode("MCPT"), u8(1), longBytes(enc.encode(tok.token)), pop, shortBytes(enc.encode("netmc-web/0.1"))));
            return;
          }
          mux.receive(bytes);
        } catch (err) {
          reject(err);
          ws.close();
        }
      };
      ws.onclose = () => resolve();
      ws.onerror = () => {};
      // Tokens last 7 days; a long session renews its token on the open tunnel.
      refreshTimer = setInterval(async () => {
        try {
          const fresh = await fetchToken(api, id, [host]);
          if (mux) sendCtl(controlFrame(C.REFRESH, longBytes(enc.encode(fresh.token))));
        } catch (err) {
          log(`[netmc] token refresh failed: ${err.message ?? err}\n`);
        }
      }, 12 * 3600 * 1000);
    }).finally(() => {
      clearInterval(refreshTimer);
      for (const c of players.values()) c.end();
      players.clear();
    });
  }

  async function loop() {
    while (!stopped) {
      try {
        await run();
        if (!stopped) log("[netmc] tunnel closed, reconnecting\n");
      } catch (err) {
        log(`[netmc] ${err.message ?? err}\n`);
      }
      if (stopped) break;
      onState({ status: "offline" });
      await new Promise((r) => setTimeout(r, retry));
      retry = Math.min(retry * 2, 30_000);
    }
  }
  loop();
  return { stop() { stopped = true; clearInterval(reportTimer); ws?.close(); } };
}

// ---- network check (can players reach a browser server hosted here?) ------------------------

/**
 * Asks two STUN servers from one socket which public address they see. One address: the router
 * keeps the same mapping for everyone, so players can reach this device directly. Several ports
 * for one IP: the router makes a new mapping per destination (symmetric NAT), which direct joins
 * can't get through. None: UDP is blocked.
 * shortcut: a device with two networks behind one router (Ethernet and Wi-Fi) looks symmetric; rare, and the console diagnostics tell the truth.
 */
export async function checkNetwork() {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }] });
  const seen = new Map(); // public IPv4 -> ports
  pc.onicecandidate = ({ candidate: c }) => {
    if (c?.type !== "srflx" || !c.address || c.address.includes(":")) return;
    if (!seen.has(c.address)) seen.set(c.address, new Set());
    seen.get(c.address).add(c.port);
  };
  pc.createDataChannel("check");
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 6000);
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); } };
  });
  pc.close();
  const v = netVerdict(seen);
  // A real connection, not just an address: two peers in this tab that may only use their public
  // addresses. It gets through only if the router lets traffic come back in from outside (and loops
  // it back to this device), which is what a joining player needs.
  if (v === "open" && await publicLoopback()) return "open";
  // No direct route: players can still come in through the NetMC relay, if this network reaches it.
  const turn = await relayServer();
  if (turn && await relayLoopback(turn)) return "relay";
  return v === "open" ? "unreachable" : v;
}

/** Waits until a peer connection has its candidates, at most `ms`. */
const gathered = (pc, ms) => new Promise((resolve) => {
  if (pc.iceGatheringState === "complete") return resolve();
  const t = setTimeout(resolve, ms);
  pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); } });
});

/** Opens a data channel between peers a and b, passing each SDP through `filter`; true if it opened. */
async function loopback(a, b, filter = (sdp) => sdp) {
  try {
    const opened = new Promise((resolve) => {
      const dc = a.createDataChannel("check");
      dc.onopen = () => resolve(true);
      setTimeout(() => resolve(false), 12000);
    });
    await a.setLocalDescription(await a.createOffer());
    await gathered(a, 5000);
    await b.setRemoteDescription({ type: "offer", sdp: filter(a.localDescription.sdp) });
    await b.setLocalDescription(await b.createAnswer());
    await gathered(b, 5000);
    await a.setRemoteDescription({ type: "answer", sdp: filter(b.localDescription.sdp) });
    return await opened;
  } finally {
    a.close();
    b.close();
  }
}

/** The server side may only use the relay; the player side is this device going out normally, as a player on this Wi-Fi would. */
const relayLoopback = (turn) => loopback(
  new RTCPeerConnection({ iceServers: [turn], iceTransportPolicy: "relay" }),
  new RTCPeerConnection({ iceServers: [STUNS] }),
);

/** Keeps only public-address (srflx) candidates, so a connection can't take the local shortcut. */
export const publicOnly = (sdp) => sdp.split("\r\n").filter((l) => !l.startsWith("a=candidate:") || / typ srflx( |$)/.test(l)).join("\r\n");

function publicLoopback() {
  const cfg = { iceServers: [{ urls: STUN }] };
  return loopback(new RTCPeerConnection(cfg), new RTCPeerConnection(cfg), publicOnly);
}

/** "blocked", "symmetric" or "open" from public IPv4 -> set of ports ("unreachable" and "relay" come from the loopback tests). */
export function netVerdict(seen) {
  if (!seen.size) return "blocked";
  for (const ports of seen.values()) if (ports.size > 1) return "symmetric";
  return "open";
}
