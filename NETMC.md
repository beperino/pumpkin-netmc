# NetMC browser server

This repository is a fork of [Pumpkin](https://github.com/Pumpkin-MC/Pumpkin), the Minecraft server
written in Rust. NetMC uses it to run a Minecraft: Java Edition server inside a browser tab
(https://netmc.org/browser/). Players join it through the NetMC proxies.

Pumpkin and this fork are licensed under the GNU General Public License v3.0 (see `LICENSE`).
All credit for the server itself goes to the Pumpkin contributors.

## What NetMC changed (since 2026-12)

- `crates/pumpkin-web/`: the WebAssembly (`wasm32-wasip1-threads`) build of the server.
- `crates/netmc-web-http/`: stand-in for HTTP, which the browser build has no access to.
- `crates/pumpkin-core`, `crates/pumpkin-auth`, `crates/pumpkin-world`: code that cannot run in a
  browser (raw sockets, TCP options, HTTP clients, plugins, Bedrock networking) is left out of the
  browser build; a few log messages are quieter.
- `vendor/parking_lot_core/`: patched copy (MIT/Apache-2.0) with thread parking for wasm threads.
- `web/`: the browser page that runs the server: WASI host, world storage in the browser,
  settings, files and the tunnel to the NetMC proxy.

The exact changes are in this repository's history (commits after the upstream Pumpkin ones).

## Building

```
RUSTFLAGS="--cfg tokio_unstable" cargo build --release --target wasm32-wasip1-threads -p pumpkin-web
```

Then serve `web/` together with `target/wasm32-wasip1-threads/release/pumpkin-web.wasm` over HTTPS
with the headers `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`. For local testing without a NetMC proxy,
`node web/bridge.mjs <path to pumpkin-web.wasm> <http port> <minecraft port>` serves the page and
forwards a local Minecraft port to it (open the page with `?bridge`).
