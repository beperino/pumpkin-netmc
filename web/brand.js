// Browser servers are Cobweb on cobwebmc.net. netmc.org/browser keeps the NetMC look for the
// servers made there before the move (their worlds and names can't leave that site).
export const COBWEB = typeof location !== "undefined" && /(^|\.)cobwebmc\.net$/.test(location.hostname);
export const BRAND = COBWEB ? "Cobweb" : "NetMC Browser Server";
export const MOTD = COBWEB ? "A Cobweb server" : "A NetMC browser server";

const MARK = `<svg viewBox="0 0 7 7" aria-hidden="true" shape-rendering="crispEdges"><path fill="currentColor" d="M0 0h1v1H0zM3 0h1v1H3zM6 0h1v1H6zM1 1h1v1H1zM3 1h1v1H3zM5 1h1v1H5zM2 2h3v1H2zM0 3h7v1H0zM2 4h3v1H2zM1 5h1v1H1zM3 5h1v1H3zM5 5h1v1H5zM0 6h1v1H0zM3 6h1v1H3zM6 6h1v1H6z"/><path fill="#e5a532" d="M3 3h1v1H3z"/></svg>`;

/** On cobwebmc.net: Cobweb's wordmark and tab icon instead of NetMC's. */
export function applyBrand() {
  if (!COBWEB) return;
  for (const a of document.querySelectorAll("a.brand")) {
    a.setAttribute("aria-label", "Cobweb home");
    a.innerHTML = `${MARK}<span>Cobweb</span>`;
  }
  document.querySelector('link[rel="icon"]')?.setAttribute("href", "/favicon.svg");
}
