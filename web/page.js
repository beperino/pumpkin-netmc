// NetMC web hosting page: runs Pumpkin in this tab. Players reach it through a WebSocket tunnel
// (bridge.mjs locally, later the NetMC proxy); the world is kept in the browser's storage.
//
// Tunnel messages (binary): [op u8][connection id u32 BE][payload]. op 1 = a player connected,
// 2 = bytes, 3 = closed. Both sides send 2 and 3.
import { Hub, newFile } from "./wasi-hub.js";
import { openStore, load, flush } from "./opfs.js";
import { startAgent, identity, browserNames, fetchToken, checkNetwork } from "./netmc-agent.js";
import { SETTINGS, tomlGet, tomlSet, tomlDelete, toSection, toAmpersand } from "./settings.js";
import { setupFiles } from "./files.js";
import { COBWEB, BRAND, MOTD, applyBrand, DEFAULT_ICON, DEFAULT_ICON_URL, defaultIconBytes } from "./brand.js";

applyBrand();

const SAVE_EVERY_MS = 30_000;
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const wasmUrl = params.get("wasm") ?? "pumpkin-web.wasm";
const wsBase = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
// ?bridge: local development through bridge.mjs instead of a NetMC proxy.
const bridge = params.has("bridge");
document.getElementById("moved-banner").hidden = COBWEB || bridge;
// ?embed: one server inside the page's frame (see runShell); without it, the page is the shell.
const embedded = params.has("embed");
if (embedded) document.body.classList.add("embedded");
const toShell = (msg) => parent.postMessage({ netmc: msg.type, ...msg }, location.origin);
// Up to 3 servers per browser (the license server allows 3 addresses), each with its own world,
// address and proxy; ?server=<id> picks one. The first keeps the storage names from before ("main").
const MAX_SERVERS = 3, SERVERS_KEY = "netmc-servers";
/** localStorage as JSON; missing or blocked storage reads as null. */
function kept(key, value) {
  try {
    if (value === undefined) return JSON.parse(localStorage.getItem(key) ?? "null");
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { return null; }
}
/** The list as stored now: other tabs of this browser change it too. */
function loadServers() {
  const list = kept(SERVERS_KEY);
  return Array.isArray(list) && list.length ? list : [{ id: "main" }];
}
let servers = loadServers();
const current = servers.find((s) => s.id === params.get("server")) ?? servers[0];
/** Re-reads the list, keeping this tab's server as this tab knows it. */
function refreshServers() {
  const list = loadServers();
  if (!list.some((s) => s.id === current.id)) list.unshift(current);
  servers = list.map((s) => (s.id === current.id ? current : s));
}
/** Stores this tab's server into the current list (never the whole list as this tab saw it). */
function saveServers() {
  refreshServers();
  kept(SERVERS_KEY, servers);
}
const storeName = (s) => (s.id === "main" ? "netmc-server" : `netmc-server-${s.id}`);
const label = (s) => (s.host ? s.host.split(".")[0] : "New server");
/** This page for server `id`, keeping the other parameters (?bridge, ?api, …). */
function serverUrl(id) {
  const p = new URLSearchParams(location.search);
  p.set("server", id);
  return `?${p}`;
}

// Browser servers all go through the German proxy (de-1), which runs on the same VPS as the relay.
// On Cobweb's own site the addresses are name.cobwebmc.net; servers made on netmc.org/browser keep theirs.
const proxy = { tunnel: "/netmc-tunnel", domain: /(^|\.)cobwebmc\.net$/.test(location.hostname) ? "cobwebmc.net" : "de.netmc.org" };
// Where the old proxy choice was stored; only removed now, when a server is deleted.
const PROXY_KEY = current.id === "main" ? "netmc-proxy" : `netmc-proxy-${current.id}`;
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
function showAddress(address) {
  $("address").textContent = address || "No address yet";
  $("address").classList.toggle("none", !address);
  $("copy").hidden = !address;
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

const CONFIG = "settings.toml";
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
  // The file was pumpkin.toml before; its seed was picked at random then and only matters for
  // new worlds (a world keeps its own in level.dat), so it goes back to blank.
  const old = root.entries.get("pumpkin.toml");
  let moved = false;
  if (old && !root.entries.has(CONFIG)) {
    root.entries.delete("pumpkin.toml");
    root.entries.set(CONFIG, old);
    writeConfig(root, tomlSet(configText(root), "", "seed", ""));
    moved = true;
  }
  let text = configText(root), changed = false;
  for (const section of ["networking.java", "networking.bedrock"]) {
    // On Cobweb the NetMC default becomes Cobweb's too.
    const motd = tomlGet(text, section, "motd");
    if (motd === "A blazingly fast Pumpkin server!" || (COBWEB && motd === "A NetMC browser server")) text = tomlSet(text, section, "motd", MOTD), changed = true;
  }
  // Once per browser: the old default view distance 16 becomes the new default 10.
  try {
    if (!localStorage.getItem("netmc-view-distance-10")) {
      if (tomlGet(text, "networking.java", "view_distance") === 16) text = tomlSet(text, "networking.java", "view_distance", 10), changed = true;
      localStorage.setItem("netmc-view-distance-10", "1");
    }
    if (!localStorage.getItem("netmc-simulation-distance-10")) {
      if (tomlGet(text, "networking.java", "simulation_distance") === 16) text = tomlSet(text, "networking.java", "simulation_distance", 10), changed = true;
      localStorage.setItem("netmc-simulation-distance-10", "1");
    }
  } catch {}
  // On Cobweb a server without its own icon shows Cobweb's, not Pumpkin's built-in NetMC one.
  const icon = cobwebIcon(root, text);
  if (icon !== text) text = icon, changed = true;
  if (changed) writeConfig(root, text);
  return moved;
}
/** Cobweb: points favicon_path at DEFAULT_ICON (and writes that file) unless the server has its own icon. */
function cobwebIcon(root, text) {
  const path = tomlGet(text, "", "favicon_path");
  if (!COBWEB || (path !== undefined && path !== DEFAULT_ICON)) return text;
  if (!root.entries.has(DEFAULT_ICON)) {
    const data = defaultIconBytes();
    root.entries.set(DEFAULT_ICON, Object.assign(newFile(), { data, size: data.length, mtime: BigInt(Date.now()) * 1_000_000n, dirty: true }));
  }
  return path === DEFAULT_ICON ? text : tomlSet(text, "", "favicon_path", DEFAULT_ICON);
}
/** Builds the settings form from the config file in the tab's file system; saving goes through `persist`. */
/** For the website's server list: Pumpkin speaks MC_VERSION (pumpkin-world CURRENT_MC_VERSION),
 *  the whitelist setting, and how many players ever joined (one .dat each in world/players/data). */
const MC_VERSION = "26.4.1";
function serverInfo(root) {
  const dir = ["world", "players", "data"].reduce((d, name) => d?.entries?.get(name), root);
  const joined = dir ? [...dir.entries.keys()].filter((n) => n.endsWith(".dat")).length : 0;
  return { server: "", platform: "Browser", version: MC_VERSION, whitelist: tomlGet(configText(root), "", "white_list") === true, joined };
}

function setupSettings(root, persist, hub) {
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
      else input.value = s.colors ? toAmpersand(value) : value;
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
      out = tomlSet(out, s.section, s.key, s.type === "bool" ? input.checked : s.type === "number" ? Math.round(input.valueAsNumber) : s.colors ? toSection(input.value) : input.value);
    }
    writeConfig(root, out);
    $("settings-save").disabled = true;
    await persist();
    $("restart-banner").hidden = false;
  };
  setupIcon(root, persist, hub);
}

const ICON = "server-icon.png";
/** Server icon for Minecraft's server list: any image, scaled and cropped to the 64×64 PNG it needs. */
function setupIcon(root, persist, hub) {
  const preview = $("icon-preview"), pick = $("icon-file");
  const show = () => {
    const f = root.entries.get(ICON);
    const own = f && tomlGet(configText(root), "", "favicon_path") === ICON;
    URL.revokeObjectURL(preview.src);
    preview.src = own ? URL.createObjectURL(new Blob([f.data.subarray(0, f.size)], { type: "image/png" })) : COBWEB ? DEFAULT_ICON_URL : "img/netmc-icon.png";
    $("icon-reset").hidden = !own;
  };
  const applied = async () => { show(); await persist(); $("restart-banner").hidden = false; };
  $("icon-choose").onclick = () => pick.click();
  pick.onchange = async () => {
    const file = pick.files[0];
    pick.value = "";
    if (!file) return;
    let image;
    try { image = await createImageBitmap(file); } catch { return alert("That file is not an image this browser can read."); }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const side = Math.min(image.width, image.height); // centre square, so nothing is stretched
    canvas.getContext("2d").drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 64, 64);
    const data = new Uint8Array(await (await new Promise((ok) => canvas.toBlob(ok, "image/png"))).arrayBuffer());
    let f = root.entries.get(ICON);
    if (!f) root.entries.set(ICON, (f = newFile()));
    Object.assign(f, { data, size: data.length, mtime: BigInt(Date.now()) * 1_000_000n, dirty: true });
    let text = configText(root);
    text = tomlSet(tomlSet(text, "", "favicon_path", ICON), "", "use_favicon", true);
    writeConfig(root, text);
    await applied();
  };
  $("icon-reset").onclick = async () => {
    root.entries.delete(ICON);
    hub.treeChanged = true; // lets the next save remove the file from the browser's storage
    const text = tomlDelete(configText(root), "", "favicon_path");
    writeConfig(root, COBWEB ? cobwebIcon(root, text) : text);
    await applied();
  };
  show();
}
function uptime(ms) {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Servers running in other tabs of this browser (their tab holds the server's lock). */
const busy = new Set();
const lockName = (id) => `netmc-server-${id}`;
async function watchOtherTabs() {
  const held = new Set(((await navigator.locks?.query())?.held ?? []).map((l) => l.name));
  const now = servers.filter((s) => s !== current && held.has(lockName(s.id))).map((s) => s.id);
  if (now.length !== busy.size || now.some((id) => !busy.has(id))) {
    busy.clear();
    now.forEach((id) => busy.add(id));
    renderServers();
  }
}

async function main() {
  if (!crossOriginIsolated) throw new Error("this page needs cross-origin isolation (COOP/COEP headers) for shared memory");
  renderServers();
  addEventListener("storage", (e) => e.key === SERVERS_KEY && renderServers());
  setInterval(watchOtherTabs, 3000);
  watchOtherTabs();
  // One tab per server: two would write the same world and take the address from each other.
  if (navigator.locks) {
    const mine = await new Promise((ok) => navigator.locks.request(lockName(current.id), { ifAvailable: true }, (lock) => {
      ok(Boolean(lock));
      return lock ? new Promise(() => {}) : undefined; // held until this tab closes or reloads
    }));
    if (!mine && !params.has("server")) {
      // A plain new tab: open a server that is not running elsewhere, if there is one.
      const held = new Set(((await navigator.locks.query()).held ?? []).map((l) => l.name));
      const free = servers.find((s) => !held.has(lockName(s.id)));
      if (free) return location.replace(serverUrl(free.id));
    }
    if (!mine) {
      status("Open in another tab", "bad");
      log("[page] This server is already running in another tab of this browser. Use that tab, or close it and reload this one.\n");
      return;
    }
  }
  if (embedded && !params.has("start")) {
    // Opened from the server list: it stays stopped until Start is pressed.
    status("Stopped", "");
    log("[page] Stopped. Press Start to run it.\n");
    const go = $("stop");
    go.textContent = "Start";
    go.classList.add("primary");
    go.disabled = false;
    await new Promise((ok) => (go.onclick = ok));
    go.onclick = null;
    go.textContent = "Stop";
    go.classList.remove("primary");
    go.disabled = true;
    // From now on a reload (restart, proxy change) starts it again.
    const p = new URLSearchParams(location.search);
    p.set("start", "");
    history.replaceState(null, "", `?${p}`);
  }
  status("Downloading server…");
  const bytes = await (await fetch(wasmUrl)).arrayBuffer();
  const module = await WebAssembly.compile(bytes);
  status("Loading world…");
  renderServers();
  const store = await openStore(storeName(current));
  const root = await load(store);
  const moved = rebrand(root);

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

  if (moved) hub.treeChanged = true; // the next save removes pumpkin.toml from storage
  let stopped = false;
  let saving = Promise.resolve();
  const save = () => (saving = saving
    .then(() => flush(hub, store))
    .catch((err) => log(`[page] saving failed: ${err}\n`)));
  const saver = setInterval(save, SAVE_EVERY_MS);

  setupSettings(root, save, hub);
  const files = setupFiles({ hub, canChange: () => stopped, persist: save });
  files.render();
  for (const tab of document.querySelectorAll('.tabs button[data-tab="files"]')) tab.addEventListener("click", files.render);
  let restarting = false;

  let address = "";
  if (bridge) connectTunnel(hub);
  else {
    startAgent({
      hub, tunnelUrl, api, publicDomain, log,
      known: loadServers().map((s) => s.host).filter(Boolean),
      pickHost: (hosts) => {
        refreshServers(); // another tab may have taken an address meanwhile
        const others = new Set(servers.filter((s) => s !== current).map((s) => s.host));
        if (!hosts.includes(current.host)) current.host = hosts.find((h) => !others.has(h)) ?? hosts[0];
        saveServers();
        renderServers();
        if ($("rename-form").hidden) $("rename").hidden = false; // a new server only now has an address
        return current.host;
      },
      // A report replaces the browser's previous one, so it lists every server: this one fresh,
      // the others as their tabs last saw them.
      info: (host) => {
        kept(`netmc-info-${current.id}`, { name: host, ...serverInfo(root) });
        return servers.map((s) => kept(`netmc-info-${s.id}`)).filter((i, n) => i && i.name === servers[n].host);
      },
      onState: (s) => {
        address = s.address ?? address;
        showAddress(address);
        if (!stopped) status({ online: "Online", connecting: "Connecting…", offline: "Offline, retrying…" }[s.status], s.status === "online" ? "running" : "starting");
      },
    });
  }
  $("stop").disabled = false;
  const stop = () => { $("stop").disabled = true; status("Stopping…"); hub.writeStdin("stop\n"); };
  $("stop").onclick = stop;
  $("restart").onclick = () => { $("restart").disabled = restarting = true; if (stopped) location.reload(); else stop(); };
  $("cmd").onsubmit = (e) => {
    e.preventDefault();
    const line = $("line").value.trim();
    if (line) log(`> ${line}\n`), hub.writeStdin(`${line}\n`);
    $("line").value = "";
  };
  addEventListener("beforeunload", (e) => { if (!stopped) e.preventDefault(); });
  setupRename(() => $("restart").onclick());
  setupDelete(() => stopped);
  watchBackground({ hub, save, running: () => !stopped });

  if (bridge) status("Running", "running"); else status("Starting…");
  const stats = () => {
    $("stat-players").textContent = players.size;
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
  showAddress(address);
  status("Saving…");
  await save();
  files.render();
  status(code === 0 ? "Stopped" : `Crashed (exit ${code})`, code === 0 ? "" : "bad");
  log(code === 0 ? "[page] stopped, world saved\n" : "[page] the world is saved up to the crash\n");
  // The wasm instance can't be started twice; a fresh page load starts the server again.
  if (restarting) return location.reload();
  $("stop").textContent = "Start";
  $("stop").classList.add("primary");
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

if (embedded || bridge) main().catch((err) => { status("Failed", "bad"); log(`[page] ${err?.stack ?? err}\n`); });
else runShell();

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

// ---- several servers ----------------------------------------------------------------------

/** Sidebar (and the phone's server menu): this browser's servers and "New server". */
function renderServers() {
  refreshServers();
  const items = servers.map((s) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.className = `server-item${s === current ? " selected" : ""}`;
    a.href = serverUrl(s.id);
    a.innerHTML = `<span class="dot"></span><span class="server-item-label"><span class="server-item-name"></span><span class="server-item-sub"></span></span>`;
    if (s === current) a.firstChild.id = "side-dot", a.firstChild.className = $("status-pill")?.className.replace("status-pill", "dot") ?? "dot";
    a.querySelector(".server-item-name").textContent = label(s);
    a.querySelector(".server-item-sub").textContent = s === current ? "Java 26.4.1 · this tab" : busy.has(s.id) ? "Open in another tab" : "Java 26.4.1";
    if (s !== current && busy.has(s.id)) a.firstChild.className = "dot running";
    li.append(a);
    return li;
  });
  if (servers.length < MAX_SERVERS) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.className = "nav-item new-server";
    b.textContent = "+ New server";
    b.onclick = newServer;
    li.append(b);
    items.push(li);
  }
  $("server-list").replaceChildren(...items);
  document.querySelector(".server-head h1").textContent = label(current);
  document.title = `${label(current)} · ${BRAND}`;
  const menu = $("server-switch");
  menu.replaceChildren(...servers.map((s) => new Option(label(s), s.id, false, s === current)));
  if (servers.length < MAX_SERVERS) menu.add(new Option("+ New server", ""));
  menu.onchange = () => {
    if (embedded) {
      toShell(menu.value ? { type: "select", id: menu.value } : { type: "new" });
      menu.value = current.id;
    } else if (menu.value) location.search = serverUrl(menu.value);
    else newServer();
  };
}

/** Opens a new server with an address of this browser that no server uses, or one more. */
async function newServer(opened = (id) => (location.search = serverUrl(id))) {
  try {
    const id = crypto.randomUUID().slice(0, 8);
    let host;
    if (!bridge) {
      const me = await identity();
      const used = loadServers().map((s) => s.host).filter(Boolean);
      host = (await fetchToken(api, me, used)).hosts.find((h) => !used.includes(h)) ?? (await browserNames(api, me, { op: "add" })).name;
    }
    kept(SERVERS_KEY, [...loadServers(), { id, host }]);
    opened(id);
  } catch (err) {
    alert(`Could not make a new server: ${err.message ?? err}`);
    renderServers();
  }
}

/** "Change" next to the address: any free name; the old one is free for others at once. */
function setupRename(restart) {
  const form = $("rename-form");
  $("rename").hidden = bridge || !current.host;
  $("rename").onclick = () => {
    form.hidden = false;
    $("rename").hidden = true;
    $("rename-input").value = label(current);
    $("rename-suffix").textContent = `.${publicDomain}`;
    $("rename-error").textContent = "";
    $("rename-input").focus();
  };
  $("rename-cancel").onclick = () => { form.hidden = true; $("rename").hidden = false; };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const wanted = $("rename-input").value.trim().toLowerCase();
    if (!wanted || wanted === label(current)) return $("rename-cancel").onclick();
    const domain = current.host.slice(current.host.indexOf(".") + 1);
    $("rename-save").disabled = true;
    try {
      const r = await browserNames(api, await identity(), { op: "rename", from: current.host, to: `${wanted}.${domain}` });
      current.host = r.name;
      saveServers();
      kept(`netmc-info-${current.id}`, null);
      log(`[page] address changed to ${wanted}.${publicDomain}, restarting\n`);
      restart(); // the tunnel registers the new address
    } catch (err) {
      $("rename-error").textContent = err.message ?? String(err);
      $("rename-save").disabled = false;
    }
  };
}

/** Settings → Delete server: its world leaves this browser, its address is free for others. */
function setupDelete(isStopped) {
  $("delete-server").onclick = async () => {
    if (!isStopped()) return alert("Stop the server first.");
    if (!confirm(`Delete ${label(current)}? Its world is deleted from this browser and its address becomes free for others. This cannot be undone.`)) return;
    try {
      if (current.host && !bridge) await browserNames(api, await identity(), { op: "drop", name: current.host }).catch((err) => { if (!/does not belong/.test(err.message)) throw err; });
      await (await navigator.storage.getDirectory()).removeEntry(storeName(current), { recursive: true }).catch(() => {});
      kept(`netmc-info-${current.id}`, null);
      kept(PROXY_KEY, null);
      servers = loadServers().filter((s) => s.id !== current.id);
      if (!servers.length) servers = [{ id: crypto.randomUUID().slice(0, 8) }];
      kept(SERVERS_KEY, servers);
      if (embedded) return toShell({ type: "deleted", id: current.id });
      location.search = serverUrl(servers[0].id);
    } catch (err) {
      alert(`Could not delete the server: ${err.message ?? err}`);
    }
  };
}

// ---- the shell ------------------------------------------------------------------------------

/** The page without ?embed: the sidebar, and every server opened in this tab in its own frame.
 *  Switching only shows another frame, so nothing stops, and all servers run in the visible tab
 *  (browsers slow down background tabs, which starves servers that run in other tabs). */
function runShell() {
  document.body.classList.add("shell");
  const frames = document.createElement("div");
  frames.className = "frames";
  document.querySelector("main").replaceWith(frames);
  const open = new Map(); // server id → its frame
  let shown = null;
  // start: run the server at once (the first one on a visit, a new one); otherwise it waits.
  const frameUrl = (id, start) => {
    const p = new URLSearchParams(location.search);
    p.set("server", id);
    p.set("embed", "");
    if (start) p.set("start", "");
    else p.delete("start");
    return `?${p}`;
  };
  const frameOf = (id, start) => {
    let f = open.get(id);
    if (!f) {
      f = document.createElement("iframe");
      f.title = "Server";
      f.src = frameUrl(id, start);
      frames.append(f);
      open.set(id, f);
    }
    return f;
  };
  function select(id, start = false) {
    const list = loadServers();
    if (!list.some((s) => s.id === id)) id = list[0].id;
    frameOf(id, start);
    for (const [k, f] of open) f.hidden = k !== id;
    shown = id;
    history.replaceState(null, "", serverUrl(id));
    render();
  }
  /** Sidebar: each server with its state as its frame shows it. */
  function render() {
    const list = loadServers();
    const items = list.map((s) => {
      const doc = open.get(s.id)?.contentDocument;
      const state = doc?.getElementById("status")?.textContent;
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.className = `server-item${s.id === shown ? " selected" : ""}`;
      a.href = serverUrl(s.id);
      a.onclick = (e) => { e.preventDefault(); select(s.id); };
      a.innerHTML = `<span class="dot"></span><span class="server-item-label"><span class="server-item-name"></span><span class="server-item-sub"></span></span>`;
      a.firstChild.className = doc?.getElementById("status-pill")?.className.replace("status-pill", "dot") ?? (elsewhere.has(s.id) ? "dot running" : "dot");
      a.querySelector(".server-item-name").textContent = label(s);
      a.querySelector(".server-item-sub").textContent = state && open.has(s.id) ? state : elsewhere.has(s.id) ? "Open in another tab" : "Java 26.4.1";
      li.append(a);
      return li;
    });
    if (list.length < MAX_SERVERS) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.className = "nav-item new-server";
      b.textContent = "+ New server";
      b.onclick = () => newServer((id) => select(id, true));
      li.append(b);
      items.push(li);
    }
    $("server-list").replaceChildren(...items);
    const title = open.get(shown)?.contentDocument?.title;
    if (title) document.title = title;
  }
  addEventListener("message", (e) => {
    if (e.origin !== location.origin || !e.data?.netmc) return;
    if (e.data.netmc === "select") select(e.data.id);
    else if (e.data.netmc === "new") newServer((id) => select(id, true));
    else if (e.data.netmc === "deleted") {
      open.get(e.data.id)?.remove();
      open.delete(e.data.id);
      select(loadServers()[0].id);
    }
  });
  addEventListener("storage", (e) => e.key === SERVERS_KEY && render());
  // Servers whose lock is held but not by a frame of this tab: open in another tab.
  const elsewhere = new Set();
  setInterval(async () => {
    const held = new Set(((await navigator.locks?.query())?.held ?? []).map((l) => l.name));
    elsewhere.clear();
    for (const s of loadServers()) if (held.has(lockName(s.id)) && !open.has(s.id)) elsewhere.add(s.id);
  }, 3000);
  setInterval(render, 1000);
  // A plain visit opens a server that is not running in another tab, if there is one.
  (async () => {
    const held = new Set(((await navigator.locks?.query())?.held ?? []).map((l) => l.name));
    const list = loadServers();
    const asked = params.get("server");
    select(asked && list.some((s) => s.id === asked) ? asked : (list.find((s) => !held.has(lockName(s.id))) ?? list[0]).id, true);
  })();
}

// "Check my network": can players with the NetMC Direct mod reach a server hosted on this device?
const NET_RESULTS = {
  open: ["good", "Your network works for browser servers. Players with the mod can connect to this device."],
  relay: ["good", "Your network works for browser servers. Players with the mod join through the NetMC relay, so their ping is a little higher."],
  symmetric: ["bad", "Players probably can't join from here: your network gives every connection a new address. Try another Wi-Fi."],
  unreachable: ["bad", "A test connection to this device didn't get through. Players on this Wi-Fi can't join, and players elsewhere may not either."],
  blocked: ["bad", "Your network blocks the connections browser servers need. Try another Wi-Fi or mobile data."],
};
if ($("net-check")) $("net-check").onclick = async () => {
  const b = $("net-check"), out = $("net-result");
  b.disabled = true;
  out.className = "";
  out.textContent = "Checking…";
  try {
    const [kind, text] = NET_RESULTS[await checkNetwork()];
    out.className = kind;
    out.textContent = text;
  } catch {
    out.className = "bad";
    out.textContent = "This browser can't run the check.";
  }
  b.disabled = false;
};
