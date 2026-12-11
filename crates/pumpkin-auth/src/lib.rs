//! Authentication and HTTP client utilities for Pumpkin.

#![deny(clippy::unwrap_used)]
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::panic))]

// Browser build: the same `reqwest` paths, served by a stand-in without sockets or TLS.
#[cfg(target_family = "wasm")]
extern crate netmc_web_http as reqwest;

pub mod client;
pub mod jwt;

pub use client::{client, client_builder};
pub use p384;
