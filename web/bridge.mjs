// Local stand-in for the NetMC proxy's WebSocket ingress: serves the page (with the headers
// shared memory needs) and passes Minecraft connections on a TCP port to the open tab.
// Usage: node web/bridge.mjs <pumpkin-web.wasm> [http port=8098] [minecraft port=25599]
// With NETMC_API=https://host:port and NETMC_TUNNEL=host:port it also plays Caddy for a local
// NetMC proxy test: /api/* goes to the license server, /netmc-tunnel to the proxy's ws_listen.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";

const [wasmPath, httpPort = "8098", mcPort = "25599"] = process.argv.slice(2);
const webDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png", ".svg": "image/svg+xml" };
const FILES = new Set(["index.html", "check.html", "brand.js", "netmc-direct.svg", "page.js", "wasi-hub.js", "wasi-thread.js", "opfs.js", "netmc-agent.js", "style.css", "settings.js", "files.js",
  "fonts/IBMPlexSans.woff2", "fonts/IBMPlexMono-400.woff2", "fonts/IBMPlexMono-500.woff2", "img/netmc-wordmark.png", "img/netmc-wordmark-ink.png", "img/netmc-icon.png", "fonts/Inter-var.woff2", "fonts/JetBrainsMono-var.woff2"]);

const API = process.env.NETMC_API, TUNNEL = process.env.NETMC_TUNNEL;

const server = http.createServer((req, res) => {
  if (API && req.url.startsWith("/api/")) {
    // Dev only: the local license server uses a self-signed certificate.
    const up = https.request(new URL(req.url, API), { method: req.method, headers: { ...req.headers, host: new URL(API).host, "x-forwarded-for": req.socket.remoteAddress }, rejectUnauthorized: false }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    return req.pipe(up);
  }
  const name = new URL(req.url, "http://x").pathname.slice(1) || "index.html";
  const file = name === "pumpkin-web.wasm" ? wasmPath : FILES.has(name) ? path.join(webDir, name) : null;
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(file).pipe(res);
});

// ---- minimal WebSocket server (binary messages, one page at a time) ----
let page = null;
const players = new Map();
let nextId = 1;

function frame(payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x82, n]) : n < 65536 ? Buffer.from([0x82, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x82, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, payload]);
}
function toPage(op, id, payload) {
  if (!page) return;
  const msg = Buffer.alloc(5 + (payload?.length ?? 0));
  msg[0] = op;
  msg.writeUInt32BE(id, 1);
  if (payload) payload.copy(msg, 5);
  page.write(frame(msg));
}
function fromPage(msg) {
  const op = msg[0], id = msg.readUInt32BE(1), sock = players.get(id);
  if (!sock) return;
  if (op === 2) sock.write(msg.subarray(5));
  else if (op === 3) players.delete(id), sock.end();
}

server.on("upgrade", (req, sock, head) => {
  if (TUNNEL && new URL(req.url, "http://x").pathname === "/netmc-tunnel") {
    const [h, p] = TUNNEL.split(":");
    const up = net.connect(Number(p), h, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      lines.push(`X-Forwarded-For: ${req.socket.remoteAddress}`);
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
    return;
  }
  if (new URL(req.url, "http://x").pathname !== "/tunnel") return sock.destroy();
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  page?.destroy();
  page = sock;
  console.log("[bridge] page connected");
  let buf = Buffer.alloc(0), parts = [];
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, opcode = buf[0] & 15, masked = buf[1] & 0x80;
      let len = buf[1] & 127, p = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); p = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); p = 10; }
      const mask = masked ? buf.subarray(p, p + 4) : null;
      if (masked) p += 4;
      if (buf.length < p + len) return;
      const data = Buffer.from(buf.subarray(p, p + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(p + len);
      if (opcode === 8) return sock.end();
      if (opcode === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); continue; }
      if (opcode === 2 || opcode === 0) {
        parts.push(data);
        if (fin) fromPage(Buffer.concat(parts)), (parts = []);
      }
    }
  });
  const gone = () => {
    if (page !== sock) return;
    page = null;
    for (const s of players.values()) s.destroy();
    players.clear();
    console.log("[bridge] page disconnected");
  };
  sock.on("close", gone);
  sock.on("error", gone);
});

net.createServer((sock) => {
  if (!page) return sock.destroy();
  const id = nextId++;
  players.set(id, sock);
  sock.setNoDelay(true);
  toPage(1, id);
  sock.on("data", (d) => toPage(2, id, d));
  sock.on("close", () => { if (players.delete(id)) toPage(3, id); });
  sock.on("error", () => {});
}).listen(Number(mcPort), "127.0.0.1", () => console.log(`[bridge] Minecraft: 127.0.0.1:${mcPort}`));

server.listen(Number(httpPort), "127.0.0.1", () => console.log(`[bridge] page: http://localhost:${httpPort}/`));
