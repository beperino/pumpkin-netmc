//! Browser build (NetMC web hosting): stands in for `reqwest`, which needs sockets and TLS that a
//! browser tab does not have. Requests are built as usual but every send fails, so callers take
//! their existing offline path (no update check, no telemetry, offline-mode profiles).
// shortcut: no HTTP at all; upgrade by routing `send` to the page's fetch() when a feature needs it.

use std::{fmt, time::Duration};

pub use http::{StatusCode, header};
pub use url::Url;

#[derive(Debug)]
pub struct Error;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HTTP is not available in the browser build")
    }
}

impl std::error::Error for Error {}

impl Error {
    #[must_use]
    pub const fn is_timeout(&self) -> bool {
        false
    }

    #[must_use]
    pub const fn status(&self) -> Option<StatusCode> {
        None
    }
}

#[derive(Clone, Default, Debug)]
pub struct Client;

impl Client {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }

    #[must_use]
    pub const fn builder() -> ClientBuilder {
        ClientBuilder
    }

    pub fn get<U>(&self, _url: U) -> RequestBuilder {
        RequestBuilder
    }

    pub fn post<U>(&self, _url: U) -> RequestBuilder {
        RequestBuilder
    }
}

#[derive(Default, Debug)]
pub struct ClientBuilder;

impl ClientBuilder {
    #[must_use]
    pub const fn connect_timeout(self, _timeout: Duration) -> Self {
        self
    }

    #[must_use]
    pub const fn timeout(self, _timeout: Duration) -> Self {
        self
    }

    #[must_use]
    pub fn user_agent<V>(self, _value: V) -> Self {
        self
    }

    pub const fn build(self) -> Result<Client, Error> {
        Ok(Client)
    }
}

#[derive(Debug)]
pub struct RequestBuilder;

impl RequestBuilder {
    #[must_use]
    pub fn header<K, V>(self, _key: K, _value: V) -> Self {
        self
    }

    #[must_use]
    pub fn json<T: serde::Serialize + ?Sized>(self, _json: &T) -> Self {
        self
    }

    #[must_use]
    pub fn body<B>(self, _body: B) -> Self {
        self
    }

    #[must_use]
    pub fn query<T: serde::Serialize + ?Sized>(self, _query: &T) -> Self {
        self
    }

    #[must_use]
    pub const fn timeout(self, _timeout: Duration) -> Self {
        self
    }

    pub async fn send(self) -> Result<Response, Error> {
        Err(Error)
    }
}

/// Never constructed: `send` always fails.
#[derive(Debug)]
pub enum Response {}

impl Response {
    #[must_use]
    pub const fn status(&self) -> StatusCode {
        match *self {}
    }

    pub fn error_for_status(self) -> Result<Self, Error> {
        match self {}
    }

    pub async fn json<T: serde::de::DeserializeOwned>(self) -> Result<T, Error> {
        match self {}
    }

    pub async fn bytes(self) -> Result<bytes::Bytes, Error> {
        match self {}
    }

    pub async fn text(self) -> Result<String, Error> {
        match self {}
    }

    #[must_use]
    pub const fn headers(&self) -> &header::HeaderMap {
        match *self {}
    }
}
