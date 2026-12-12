// NetMC web hosting: the Files tab. Browses the hub's in-memory file system (the same tree the
// server sees and opfs.js saves). Reading and downloading work any time; editing, uploading and
// deleting only while the server is stopped, since it keeps world files open while it runs.
import { newDir, newFile } from "./wasi-hub.js";

const EDIT_LIMIT = 1 << 20;
const $ = (id) => document.getElementById(id);
const nowNs = () => BigInt(Date.now()) * 1_000_000n;

function size(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1 << 20)).toFixed(1)} MB`;
}
const when = (ns) => (ns ? new Date(Number(ns / 1_000_000n)).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "");
const bytesOf = (f) => f.data.subarray(0, f.size);

function save(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---- zip (stored, no compression: region files are compressed already) ----
const CRC = new Int32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc32(b) {
  let c = -1;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
/** @param {{path: string, data: Uint8Array}[]} files */
export function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const { path, data } of files) {
    const name = new TextEncoder().encode(path), crc = crc32(data);
    const head = (sig, extra) => {
      const h = new DataView(new ArrayBuffer(extra));
      h.setUint32(0, sig, true);
      return h;
    };
    const local = head(0x04034b50, 30);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x800, true); // UTF-8 names
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    const cen = head(0x02014b50, 46);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    parts.push(local, name, data);
    central.push(cen, name);
    offset += 30 + name.length + data.length;
  }
  const cenSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

function collect(dir, prefix, out) {
  for (const [name, node] of dir.entries) {
    if (node.kind === "dir") collect(node, `${prefix}${name}/`, out);
    else out.push({ path: prefix + name, data: bytesOf(node) });
  }
  return out;
}

/**
 * @param {object} o
 * @param {object} o.hub the Hub; its root is the tree, treeChanged tells the saver to prune
 * @param {() => boolean} o.canChange true while the server is stopped
 * @param {() => Promise<unknown>} o.persist writes changes to the browser storage
 */
export function setupFiles({ hub, canChange, persist }) {
  let path = [];
  let editing = null;

  const dirAt = (p) => p.reduce((d, name) => d?.entries.get(name), hub.root);
  const changed = async (msg) => {
    await persist();
    $("files-note").textContent = msg;
    render();
  };

  function render() {
    const dir = dirAt(path);
    if (!dir) { path = []; return render(); }
    const locked = !canChange();
    $("files-locked").hidden = !locked;
    for (const id of ["files-upload", "files-upload-dir"]) $(id).disabled = locked;
    $("editor-text").readOnly = locked;
    $("editor-save").hidden = locked;

    const crumbs = [["Server", []], ...path.map((n, i) => [n, path.slice(0, i + 1)])];
    $("files-path").replaceChildren(...crumbs.flatMap(([name, to], i) => {
      const b = document.createElement("button");
      b.className = "ghost small crumb";
      b.textContent = name;
      b.onclick = () => { path = to; closeEditor(); render(); };
      return i ? [Object.assign(document.createElement("span"), { textContent: "/" }), b] : [b];
    }));

    const rows = [...dir.entries].sort(([a, x], [b, y]) => (x.kind === y.kind ? a.localeCompare(b) : x.kind === "dir" ? -1 : 1));
    $("files-list").replaceChildren(...rows.map(([name, node]) => {
      const tr = document.createElement("tr");
      const open = document.createElement("button");
      open.className = "file-name";
      open.textContent = node.kind === "dir" ? `${name}/` : name;
      open.onclick = () => (node.kind === "dir" ? ((path = [...path, name]), closeEditor(), render()) : openFile(name, node));
      const cells = [open, node.kind === "dir" ? `${node.entries.size} item${node.entries.size === 1 ? "" : "s"}` : size(node.size), when(node.mtime)];
      for (const c of cells) tr.append(Object.assign(document.createElement("td"), typeof c === "string" ? { textContent: c } : {}));
      tr.cells[0].append(open);
      const actions = document.createElement("td");
      actions.className = "file-actions";
      const dl = Object.assign(document.createElement("button"), { className: "small ghost", textContent: "Download", title: node.kind === "dir" ? "Download as .zip" : "" });
      dl.onclick = () => (node.kind === "dir" ? save(`${name}.zip`, zip(collect(node, `${name}/`, []))) : save(name, new Blob([bytesOf(node)])));
      const del = Object.assign(document.createElement("button"), { className: "small ghost danger", textContent: "Delete", disabled: locked });
      del.onclick = async () => {
        if (!confirm(`Delete ${node.kind === "dir" ? `the folder ${name} and everything in it` : name}? This can't be undone.`)) return;
        dir.entries.delete(name);
        hub.treeChanged = true;
        if (editing?.node === node) closeEditor();
        await changed(`Deleted ${name}.`);
      };
      actions.append(dl, del);
      tr.append(actions);
      return tr;
    }));
    $("files-empty").hidden = rows.length > 0;
  }

  function openFile(name, node) {
    let text = null;
    if (node.size <= EDIT_LIMIT) {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytesOf(node)); } catch { /* binary */ }
    }
    if (text === null) return save(name, new Blob([bytesOf(node)]));
    editing = { name, node };
    $("editor-name").textContent = [...path, name].join("/");
    $("editor-text").value = text;
    $("editor-text").readOnly = !canChange();
    $("editor-save").hidden = !canChange();
    $("editor").hidden = false;
    $("editor-text").focus();
  }
  function closeEditor() { editing = null; $("editor").hidden = true; }

  $("editor-close").onclick = closeEditor;
  $("editor-save").onclick = async () => {
    if (!editing || !canChange()) return;
    const f = editing.node;
    f.data = new TextEncoder().encode($("editor-text").value);
    f.size = f.data.length;
    f.mtime = nowNs();
    f.dirty = true;
    await changed(`Saved ${editing.name}.`);
  };

  /** Puts uploaded files under the current folder; `rel` keeps a folder upload's own paths. */
  async function upload(list) {
    if (!canChange() || !list.length) return;
    const base = dirAt(path);
    for (const file of list) {
      const parts = (file.webkitRelativePath || file.name).split("/").filter((p) => p && p !== "." && p !== "..");
      const name = parts.pop();
      let dir = base;
      for (const p of parts) {
        let next = dir.entries.get(p);
        if (next?.kind !== "dir") dir.entries.set(p, (next = newDir()));
        dir = next;
      }
      const f = newFile();
      f.data = new Uint8Array(await file.arrayBuffer());
      f.size = f.data.length;
      f.dirty = true;
      dir.entries.set(name, f);
    }
    hub.treeChanged = true;
    await changed(`Uploaded ${list.length} file${list.length === 1 ? "" : "s"}.`);
  }
  for (const id of ["files-upload", "files-upload-dir"]) {
    const input = $(`${id}-input`);
    $(id).onclick = () => input.click();
    input.onchange = async () => { await upload([...input.files]); input.value = ""; };
  }
  $("files-zip").onclick = () => {
    const name = path.at(-1) ?? "server";
    save(`${name}.zip`, zip(collect(dirAt(path), path.length ? `${name}/` : "", [])));
  };

  return { render };
}
