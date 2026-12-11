// Runs pumpkin-web.wasm in Node with the browser's WASI host, to test without a browser.
// Usage: node web/run-node.mjs <pumpkin-web.wasm> [port=25565]
import fs from "node:fs";
import net from "node:net";
import { Worker } from "node:worker_threads";
import { Hub } from "./wasi-hub.js";

const [wasmPath, port = "25565"] = process.argv.slice(2);
const bytes = fs.readFileSync(wasmPath);
const module = await WebAssembly.compile(bytes);

const hub = new Hub({
  module,
  bytes,
  spawnWorker(tid, data, onMessage) {
    const w = new Worker(new URL("./wasi-thread.js", import.meta.url), { workerData: data, name: `wasm-${tid}` });
    w.on("message", onMessage);
    w.on("error", (err) => onMessage({ error: err.stack ?? String(err) }));
    return w;
  },
});

net.createServer((sock) => {
  sock.setNoDelay(true);
  const conn = hub.connect((b) => sock.write(b), () => sock.end());
  sock.on("data", (b) => conn.push(new Uint8Array(b)));
  sock.on("close", () => conn.end());
  sock.on("error", () => {});
}).listen(Number(port), "127.0.0.1", () => console.log(`[host] listening on 127.0.0.1:${port}`));

process.stdin.on("data", (b) => hub.writeStdin(b.toString()));
const code = await hub.start();
console.log(`[host] exited with ${code}`);
process.exit(code);
