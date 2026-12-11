//! Pumpkin for the browser (NetMC web hosting). The same server as `pumpkin`, minus what a
//! browser tab cannot do: no plugins, no Bedrock (UDP), no Mojang login (HTTP), and the Java
//! listener is a socket the host opens for us as fd 3.
//!
//! Run outside a browser: `wasmtime run -S threads,tcplisten=127.0.0.1:25565 --dir . pumpkin-web.wasm`

use std::{process::exit, sync::atomic::Ordering, time::Instant};

use pumpkin_config::{LoadConfiguration, PumpkinConfig};
use pumpkin_core::{PumpkinServer, SERVER_EXIT_CODE, data::VanillaData};
use tracing::info;

/// Stack for every thread. wasm keeps stacks in linear memory with no guard page, so an
/// overflow corrupts the heap instead of failing; Pumpkin's futures and key generation need room.
const STACK_SIZE: usize = 16 * 1024 * 1024;

fn main() {
    // std threads (ticker, rayon, ...) read this when spawned.
    // SAFETY: set before any other thread exists.
    unsafe { std::env::set_var("RUST_MIN_STACK", STACK_SIZE.to_string()) };
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(STACK_SIZE)
        .build()
        .expect("failed to start the async runtime")
        .block_on(run());
}

async fn run() {
    let time = Instant::now();
    let dir = std::env::current_dir().unwrap_or_else(|_| ".".into());
    let mut config = PumpkinConfig::load(&dir);

    // Things that need the network beyond the one Java socket, or native code
    let advanced = &mut config.advanced;
    advanced.networking.java.online_mode = false;
    // Without Mojang login it protects nothing, and AES in wasm costs CPU
    advanced.networking.java.encryption = false;
    advanced.networking.bedrock.enabled = false;
    advanced.commands.use_tty = false;
    advanced.plugins.enabled = false;
    advanced.update_checker.enabled = false;
    config.telemetry.enabled = false;

    let vanilla_data = VanillaData::load();
    pumpkin_core::init_logger(&config.advanced);

    let server = PumpkinServer::new(
        config.basic,
        config.advanced,
        config.telemetry,
        vanilla_data,
        Vec::new(),
        true,
    )
    .await
    .unwrap_or_else(|error| {
        tracing::error!("{error}");
        exit(1);
    });
    info!("Started server; took {}ms", time.elapsed().as_millis());

    server.start().await;
    exit(SERVER_EXIT_CODE.load(Ordering::Acquire));
}
