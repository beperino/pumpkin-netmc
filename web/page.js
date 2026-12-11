// NetMC web hosting page: runs Pumpkin in this tab. Players reach it through a WebSocket tunnel
// (bridge.mjs locally, later the NetMC proxy); the world is kept in the browser's storage.
//
// Tunnel messages (binary): [op u8][connection id u32 BE][payload]. op 1 = a player connected,
// 2 = bytes, 3 = closed. Both sides send 2 and 3.
import { Hub, newFile } from "./wasi-hub.js";
import { openStore, load, flush } from "./opfs.js";
import { startAgent } from "./netmc-agent.js";
import { SETTINGS, tomlGet, tomlSet } from "./settings.js";
import { setupFiles } from "./files.js";

const SAVE_EVERY_MS = 30_000;
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const wasmUrl = params.get("wasm") ?? "pumpkin-web.wasm";
const wsBase = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
// ?bridge: local development through bridge.mjs instead of a NetMC proxy.
const bridge = params.has("bridge");
// The proxy players join through: its tunnel on this site and the domain of its addresses.
const PROXIES = {
  "de-1": { name: "Germany", tunnel: "/netmc-tunnel", domain: "de.netmc.org" },
  "ch-1": { name: "Switzerland", tunnel: "/netmc-tunnel-ch", domain: "netmc.org" },
};
const PROXY_KEY = "netmc-proxy";
let proxyId = "de-1";
try { if (PROXIES[localStorage.getItem(PROXY_KEY)]) proxyId = localStorage.getItem(PROXY_KEY); } catch {}
const proxy = PROXIES[proxyId];
const tunnelUrl = params.get("tunnel") ?? (bridge ? `${wsBase}/tunnel` : `${wsBase}${proxy.tunnel}`);
const api = params.get("api") ?? "/api";
const publicDomain = params.get("domain") ?? proxy.domain;

const MAX_LINES = 3000;
const logEl = $("log");
const players = new Set();
let partial = "";
/** Appends server output; it arrives in pieces, so lines are shown once complete. */
function log(text) {
  const atEnd = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 4;
  // eslint-disable-next-line no-control-regex
  const lines = (partial + text.replace(/\x1b\[[0-9;]*m/g, "")).split("\n");
  partial = lines.pop();
  for (const line of lines) {
    const el = document.createElement("div");
    el.className = "log-line";
    el.textContent = line;
    const joined = / INFO (\S+) joined the game$/.exec(line), left = / INFO (\S+) left the game$/.exec(line);
    if (joined) players.add(joined[1]), el.classList.add("log-join");
    else if (left) players.delete(left[1]), el.classList.add("log-join");
    else if (/^\S+\s+ERROR |RuntimeError|panicked/.test(line)) el.classList.add("log-error");
    else if (/^\S+\s+WARN /.test(line)) el.classList.add("log-warn");
    else if (/^\[(page|netmc)\]/.test(line)) el.classList.add("log-note");
    logEl.append(el);
  }
  while (logEl.childElementCount > MAX_LINES) logEl.firstElementChild.remove();
  if (atEnd) logEl.scrollTop = logEl.scrollHeight;
}
/** kind: "running", "starting", "bad" or "" (stopped). */
function status(text, kind = "starting") {
  $("status").textContent = text;
  $("status-pill").className = `status-pill ${kind}`;
  $("side-dot").className = `dot ${kind}`;
}
function showAddress(address, online) {
  $("address").textContent = address || "No address yet";
  $("address").classList.toggle("none", !address);
  $("copy").hidden = !address;
  $("share-dot").className = `dot ${online ? "running" : ""}`;
}
$("copy").onclick = () => navigator.clipboard.writeText($("address").textContent).then(() => ($("copy").title = "Copied"));
$("clear").onclick = () => logEl.replaceChildren();
for (const tab of document.querySelectorAll(".tabs button")) {
  tab.onclick = () => {
    for (const t of document.querySelectorAll(".tabs button")) {
      t.classList.toggle("active", t === tab);
      t.setAttribute("aria-selected", t === tab);
      $(`tab-${t.dataset.tab}`).hidden = t !== tab;
    }
  };
}
$("restart").onclick = () => location.reload();

const CONFIG = "pumpkin.toml";
const configText = (root) => {
  const f = root.entries.get(CONFIG);
  return f ? new TextDecoder().decode(f.data.subarray(0, f.size)) : "";
};
function writeConfig(root, text) {
  let f = root.entries.get(CONFIG);
  if (!f) root.entries.set(CONFIG, (f = newFile()));
  f.data = new TextEncoder().encode(text);
  f.size = f.data.length;
  f.mtime = BigInt(Date.now()) * 1_000_000n;
  f.dirty = true;
}
/** Worlds made before the NetMC branding still show Pumpkin's description; a changed one is kept. */
function rebrand(root) {
  let text = configText(root), changed = false;
  for (const section of ["networking.java", "networking.bedrock"]) {
    if (tomlGet(text, section, "motd") === "A blazingly fast Pumpkin server!") text = tomlSet(text, section, "motd", "A NetMC browser server"), changed = true;
  }
  // Once per browser: the old default view distance 16 becomes the new default 10.
  try {
    if (!localStorage.getItem("netmc-view-distance-10")) {
      if (tomlGet(text, "networking.java", "view_distance") === 16) text = tomlSet(text, "networking.java", "view_distance", 10), changed = true;
      localStorage.setItem("netmc-view-distance-10", "1");
    }
  } catch {}
  if (changed) writeConfig(root, text);
}
/** Builds the settings form from the config file in the tab's file system; saving goes through `persist`. */
/** For the website's server list: Pumpkin speaks MC_VERSION (pumpkin-world CURRENT_MC_VERSION),
 *  the whitelist setting, and how many players ever joined (one .dat each in world/players/data). */
const MC_VERSION = "26.3";
function serverInfo(root) {
  const dir = ["world", "players", "data"].reduce((d, name) => d?.entries?.get(name), root);
  const joined = dir ? [...dir.entries.keys()].filter((n) => n.endsWith(".dat")).length : 0;
  return { server: "", platform: "Browser", version: MC_VERSION, whitelist: tomlGet(configText(root), "", "white_list") === true, joined };
}

function setupSettings(root, persist) {
  const text = configText(root);
  $("settings-rows").replaceChildren(...SETTINGS.map((s) => {
    const id = `set-${s.key}`, value = tomlGet(text, s.section, s.key) ?? s.def;
    let input;
    if (s.type === "select") {
      input = document.createElement("select");
      for (const o of s.options) input.add(new Option(o, o, false, o === value));
    } else {
      input = document.createElement("input");
      input.type = { bool: "checkbox", number: "number", text: "text" }[s.type];
      if (s.type === "bool") input.checked = value;
      else input.value = value;
      if (s.type === "number") Object.assign(input, { min: s.min, max: s.max, step: 1, required: true });
      if (s.type === "text") input.maxLength = 120;
    }
    input.id = id;
    input.oninput = () => ($("settings-save").disabled = false);
    const row = document.createElement("div");
    row.className = "setting";
    const label = document.createElement("label");
    label.htmlFor = id;
    label.innerHTML = `<b></b><span class="muted"></span>`;
    label.firstChild.textContent = s.label;
    label.lastChild.textContent = s.hint ?? "";
    row.append(label, input);
    return row;
  }));
  $("settings").onsubmit = async (e) => {
    e.preventDefault();
    let out = configText(root);
    for (const s of SETTINGS) {
      const input = $(`set-${s.key}`);
      out = tomlSet(out, s.section, s.key, s.type === "bool" ? input.checked : s.type === "number" ? Math.round(input.valueAsNumber) : input.value);
    }
    writeConfig(root, out);
    $("settings-save").disabled = true;
    await persist();
    $("restart-banner").hidden = false;
  };
}
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function uptime(ms) {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

async function main() {
  if (!crossOriginIsolated) throw new Error("this page needs cross-origin isolation (COOP/COEP headers) for shared memory");
  status("Downloading server…");
  const bytes = await (await fetch(wasmUrl)).arrayBuffer();
  const module = await WebAssembly.compile(bytes);
  status("Loading world…");
  const store = await openStore("netmc-server");
  const root = await load(store);
  rebrand(root);

  const hub = new Hub({
    module, bytes, root,
    onOutput: (_fd, text) => log(text),
    spawnWorker(tid, data, onMessage) {
      const w = new Worker(new URL("./wasi-thread.js", import.meta.url), { type: "module", name: `wasm-${tid}` });
      w.onmessage = (e) => onMessage(e.data);
      w.onerror = (e) => onMessage({ error: e.message || "worker failed to start" });
      w.postMessage(data);
      return w;
    },
  });

  let stopped = false;
  let saving = Promise.resolve();
  const save = () => (saving = saving
    .then(() => flush(hub, store))
    .then(() => ($("saved").textContent = `Last saved ${clock(Date.now())}`))
    .catch((err) => log(`[page] saving failed: ${err}\n`)));
  const saver = setInterval(save, SAVE_EVERY_MS);

  setupSettings(root, save);
  const files = setupFiles({ hub, canChange: () => stopped, persist: save });
  files.render();
  for (const tab of document.querySelectorAll('.tabs button[data-tab="files"]')) tab.addEventListener("click", files.render);
  let restarting = false;

  let address = "";
  if (bridge) connectTunnel(hub);
  else {
    startAgent({
      hub, tunnelUrl, api, publicDomain, log, info: () => serverInfo(root),
      onState: (s) => {
        address = s.address ?? address;
        showAddress(address, s.status === "online" && !stopped);
        if (!stopped) status({ online: "Online", connecting: "Connecting…", offline: "Offline, retrying…" }[s.status], s.status === "online" ? "running" : "starting");
      },
    });
  }
  $("stop").disabled = false;
  const stop = () => { $("stop").disabled = true; status("Stopping…"); hub.writeStdin("stop\n"); };
  $("stop").onclick = stop;
  $("restart").onclick = () => { $("restart").disabled = restarting = true; if (stopped) location.reload(); else stop(); };
  // Another proxy needs a new tunnel, so the server restarts (the world is saved first).
  const picker = $("proxy");
  picker.value = proxyId;
  picker.onchange = () => {
    try { localStorage.setItem(PROXY_KEY, picker.value); } catch {}
    picker.disabled = true;
    $("restart").onclick();
  };
  $("cmd").onsubmit = (e) => {
    e.preventDefault();
    const line = $("line").value.trim();
    if (line) log(`> ${line}\n`), hub.writeStdin(`${line}\n`);
    $("line").value = "";
  };
  addEventListener("beforeunload", (e) => { if (!stopped) e.preventDefault(); });
  watchBackground({ hub, save, running: () => !stopped });

  if (bridge) status("Running", "running"); else status("Starting…");
  const started = Date.now();
  const stats = () => {
    $("stat-players").textContent = players.size;
    $("stat-mem").textContent = `${Math.round(hub.memory.buffer.byteLength / 2 ** 20)} MB`;
    $("stat-uptime").textContent = uptime(Date.now() - started);
  };
  stats();
  const statTimer = setInterval(stats, 2000);
  const code = await hub.start();
  stopped = true;
  clearInterval(saver);
  clearInterval(statTimer);
  if (partial) log("\n");
  players.clear();
  stats();
  showAddress(address, false);
  status("Saving…");
  await save();
  files.render();
  status(code === 0 ? "Stopped" : `Crashed (exit ${code})`, code === 0 ? "" : "bad");
  log(code === 0 ? "[page] stopped, world saved\n" : "[page] the world is saved up to the crash\n");
  // The wasm instance can't be started twice; a fresh page load starts the server again.
  if (restarting) return location.reload();
  $("stop").textContent = "Start";
  $("stop").disabled = false;
  $("stop").onclick = () => location.reload();
}

function connectTunnel(hub) {
  const ws = new WebSocket(tunnelUrl);
  ws.binaryType = "arraybuffer";
  const conns = new Map();
  const send = (op, id, payload) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const msg = new Uint8Array(5 + (payload?.length ?? 0));
    msg[0] = op;
    new DataView(msg.buffer).setUint32(1, id);
    if (payload) msg.set(payload, 5);
    ws.send(msg);
  };
  ws.onopen = () => log("[page] players can connect now\n");
  ws.onmessage = (e) => {
    const msg = new Uint8Array(e.data), op = msg[0], id = new DataView(msg.buffer).getUint32(1);
    if (op === 1) conns.set(id, hub.connect((b) => send(2, id, b), () => { conns.delete(id); send(3, id); }));
    else if (op === 2) conns.get(id)?.push(msg.slice(5));
    else if (op === 3) { conns.get(id)?.end(); conns.delete(id); }
  };
  ws.onclose = () => {
    for (const c of conns.values()) c.end();
    conns.clear();
    log("[page] tunnel closed, reconnecting in 3 s\n");
    setTimeout(() => connectTunnel(hub), 3000);
  };
}

main().catch((err) => { status("Failed", "bad"); log(`[page] ${err?.stack ?? err}\n`); });

/** Phones pause a tab that is in the background or has its screen off, and the server with it.
 *  Keeps the screen on while the server runs, saves when the tab is hidden, and afterwards says
 *  how long it was paused. */
function watchBackground({ hub, save, running }) {
  let lock = null, hiddenAt = 0;
  const keepAwake = async () => {
    if (!running() || document.visibilityState !== "visible" || lock || !navigator.wakeLock) return;
    try {
      lock = await navigator.wakeLock.request("screen");
      lock.addEventListener("release", () => (lock = null));
    } catch {} // not allowed (battery saver, iframe): the warning below still helps
  };
  const hidden = () => {
    if (!running() || hiddenAt) return;
    hiddenAt = Date.now();
    hub.writeStdin("save-all\n");
    save();
    setTimeout(save, 2000); // the save-all writes land a moment later, if the tab still runs
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") return hidden();
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    keepAwake();
    if (running() && away > 10_000) {
      $("paused-text").textContent = `This tab was in the background for ${away < 60_000 ? `${Math.round(away / 1000)} seconds` : uptime(away)}. Phones and some browsers pause background tabs, so players may have been disconnected. Keep this tab open with the screen on.`;
      $("paused-banner").hidden = false;
    }
  });
  addEventListener("pagehide", hidden);
  $("paused-close").onclick = () => ($("paused-banner").hidden = true);
  keepAwake();
}
