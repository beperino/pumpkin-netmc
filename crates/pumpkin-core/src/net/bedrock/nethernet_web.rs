//! Browser build (NetMC web hosting): Bedrock's WebRTC transport needs UDP, which a browser tab
//! does not have. A session can never exist, so every method is unreachable.

use std::{net::SocketAddr, path::Path, sync::Arc, time::Duration};

use bytes::Bytes;
use pumpkin_auth::{
    jwt::Jwks,
    p384::{PublicKey, ecdsa::SigningKey},
};
use tokio::sync::OnceCell;

use crate::server::Server;

/// Same as the native session's (fragment size x fragment count); the scoreboard sizes payloads by it.
pub(crate) const MAX_FRAME_SIZE: usize = 10_000 * (u8::MAX as usize + 1);

pub enum NetherNetSession {}

impl NetherNetSession {
    pub async fn recv(&self) -> Option<Bytes> {
        match *self {}
    }

    pub async fn send(&self, _data: Bytes) -> Result<(), String> {
        match *self {}
    }

    pub async fn send_unreliable(&self, _data: Bytes) -> Result<(), String> {
        match *self {}
    }

    pub(in crate::net::bedrock) async fn flush_reliable(
        &self,
        _timeout: Duration,
    ) -> Result<(), String> {
        match *self {}
    }

    pub const fn client_public_key(&self) -> Option<&PublicKey> {
        match *self {}
    }

    pub fn is_closed(&self) -> bool {
        match *self {}
    }

    pub async fn close(&self) {
        match *self {}
    }
}

fn no_udp() -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Bedrock needs UDP, which the browser build does not have",
    )
}

pub enum IceSocket {}

impl IceSocket {
    #[expect(clippy::unused_async)]
    pub async fn bind(_address: SocketAddr) -> std::io::Result<Self> {
        Err(no_udp())
    }

    pub const fn local_addr(&self) -> std::io::Result<SocketAddr> {
        match *self {}
    }
}

pub enum NetherNetListener {}

impl NetherNetListener {
    #[expect(clippy::unused_async)]
    pub async fn bind(
        _server: &Arc<Server>,
        _identity_key: Arc<SigningKey>,
        _oidc_verifier: Option<Arc<OnceCell<(String, Jwks)>>>,
        ice_socket: IceSocket,
    ) -> std::io::Result<Self> {
        match ice_socket {}
    }

    pub async fn accept(&self) -> Option<(Arc<NetherNetSession>, SocketAddr)> {
        match *self {}
    }
}

/// Only reached with Bedrock enabled, which already fails at `IceSocket::bind`.
pub fn load_or_create_identity_key(_path: &Path) -> std::io::Result<Arc<SigningKey>> {
    Err(no_udp())
}
