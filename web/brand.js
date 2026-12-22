// Browser servers are Cobweb on cobwebmc.net. netmc.org/browser keeps the NetMC look for the
// servers made there before the move (their worlds and names can't leave that site).
export const COBWEB = typeof location !== "undefined" && /(^|\.)cobwebmc\.net$/.test(location.hostname);
export const BRAND = COBWEB ? "Cobweb" : "NetMC Browser Server";
export const MOTD = COBWEB ? "A Cobweb server" : "A NetMC browser server";

/** Cobweb's default server-list icon (64×64 PNG, the pixel web on blue), written into each
 *  server's files as DEFAULT_ICON since Pumpkin's built-in default is NetMC's. */
export const DEFAULT_ICON = "cobweb-icon.png";
export const DEFAULT_ICON_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAgklEQVR42u3awQ2AMAgAQBZxAKdxNndxMDfQBfRBAjWmR3g2lHs1bYll23+dAQBQCLheIlt0ZB0AAAAAgDpAVUPd6wEAAAAAxgKyG2fjsxsZAAAAAEB0NHQe62N2gAEAAAAA6gBOYgAAAAAAL3MAAAAA8wL81AMAAACYFzK5CzAZ4AYTPAWl24OvgAAAAABJRU5ErkJggg==";
export const defaultIconBytes = () => Uint8Array.from(atob(DEFAULT_ICON_URL.split(",")[1]), (c) => c.charCodeAt(0));

const MARK =`<svg viewBox="0 0 7 7" aria-hidden="true" shape-rendering="crispEdges"><path fill="currentColor" d="M0 0h1v1H0zM3 0h1v1H3zM6 0h1v1H6zM1 1h1v1H1zM3 1h1v1H3zM5 1h1v1H5zM2 2h3v1H2zM0 3h7v1H0zM2 4h3v1H2zM1 5h1v1H1zM3 5h1v1H3zM5 5h1v1H5zM0 6h1v1H0zM3 6h1v1H3zM6 6h1v1H6z"/><path fill="#e5a532" d="M3 3h1v1H3z"/></svg>`;

/** On cobwebmc.net: Cobweb's wordmark and tab icon instead of NetMC's. */
export function applyBrand() {
  if (!COBWEB) return;
  for (const a of document.querySelectorAll("a.brand")) {
    a.setAttribute("aria-label", "Cobweb home");
    a.innerHTML = `${MARK}<span>Cobweb</span>`;
  }
  document.querySelector('link[rel="icon"]')?.setAttribute("href", "/favicon.svg");
  document.querySelector("a.direct-tip")?.setAttribute("href", "https://cobwebmc.net/#mod");
  const side = document.querySelector(".sidebar");
  if (side) side.append(themeSwitch());
}

/** Dark mode switch for the sidebar. The choice (key "cobweb-theme") is shared with the
 *  landing page; the server frames get the class too, since each reads it only on load. */
function themeSwitch() {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "nav-item theme-switch";
  const root = document.documentElement;
  const label = () => { b.textContent = root.classList.contains("dark") ? "Light mode" : "Dark mode"; };
  label();
  b.addEventListener("click", () => {
    const dark = root.classList.toggle("dark");
    for (const f of document.querySelectorAll("iframe")) f.contentDocument?.documentElement.classList.toggle("dark", dark);
    try { localStorage.setItem("cobweb-theme", dark ? "dark" : "light"); } catch {}
    label();
  });
  return b;
}
