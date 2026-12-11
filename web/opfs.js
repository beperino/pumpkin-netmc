// NetMC web hosting: keeps the hub's in-memory file system in the browser's private storage
// (OPFS), so the world survives closing the tab. Loaded before the server starts; changed files
// are written back by `flush` (periodically and when the server stops).
import { newDir, newFile } from "./wasi-hub.js";

export async function openStore(name) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(name, { create: true });
}

/** Copies the stored tree into a fresh in-memory directory node. */
export async function load(handle) {
  const dir = newDir();
  for await (const [name, h] of handle.entries()) {
    if (h.kind === "directory") dir.entries.set(name, await load(h));
    else {
      const data = new Uint8Array(await (await h.getFile()).arrayBuffer());
      const f = newFile();
      f.data = data;
      f.size = data.length;
      dir.entries.set(name, f);
    }
  }
  return dir;
}

/** Writes changed files; after deletes or renames also removes what is gone. Returns bytes written. */
export async function flush(hub, handle) {
  const pruneTree = hub.treeChanged;
  hub.treeChanged = false;
  let written = 0;
  async function walk(node, h) {
    if (pruneTree) {
      for await (const name of h.keys()) {
        if (!node.entries.has(name)) await h.removeEntry(name, { recursive: true }).catch(() => {});
      }
    }
    for (const [name, child] of node.entries) {
      if (child.kind === "dir") {
        await walk(child, await h.getDirectoryHandle(name, { create: true }));
      } else if (child.dirty) {
        // Copy now: the server may change the file while the write is in flight.
        child.dirty = false;
        const bytes = child.data.slice(0, child.size);
        try {
          const w = await (await h.getFileHandle(name, { create: true })).createWritable();
          await w.write(bytes);
          await w.close();
          written += bytes.length;
        } catch (err) {
          child.dirty = true;
          throw err;
        }
      }
    }
  }
  try {
    await walk(hub.root, handle);
  } catch (err) {
    hub.treeChanged ||= pruneTree;
    throw err;
  }
  return written;
}
