//! An in-process WebTransport session for carrier tests: the relay's certificate and transport
//! config on loopback, and a web-transport-quinn client whose streams hold at most
//! [`CLIENT_STREAM_WINDOW`] unread bytes, so a relay write longer than that waits until the test
//! reads.

use std::net::UdpSocket;
use std::sync::Arc;
use std::time::SystemTime;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use web_transport_quinn::{Client, ClientBuilder, Request, Session, quinn};

use super::{certificate, endpoint};
use crate::protocol::MAX_WINDOW;

/// Room for the session's own control frames, and less than any refusal reply.
pub const CLIENT_STREAM_WINDOW: u32 = 32;

/// Both ends of one session. Dropping it closes both.
pub struct Pair {
    pub client: Session,
    pub server: Session,
    _client: Client,
    _server: quinn::Endpoint,
}

pub async fn pair() -> Pair {
    let material = certificate::generate(SystemTime::now()).unwrap();
    let hash = URL_SAFE_NO_PAD
        .decode(material.hash.as_deref().unwrap())
        .unwrap();
    let mut config = material.server_config().unwrap();
    config.transport_config(Arc::new(endpoint::transport_config(MAX_WINDOW)));
    let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
    let address = socket.local_addr().unwrap();
    let server = quinn::Endpoint::new(
        web_transport_quinn::crypto::endpoint_config().unwrap(),
        Some(config),
        socket,
        quinn::default_runtime().unwrap(),
    )
    .unwrap();
    let mut transport = quinn::TransportConfig::default();
    transport.stream_receive_window(CLIENT_STREAM_WINDOW.into());
    let client = ClientBuilder::new()
        .with_transport_config(transport)
        .with_server_certificate_hashes(vec![hash])
        .unwrap();
    let url: url::Url = format!("https://{address}/v1/tcp/wt").parse().unwrap();
    let accepting = async {
        let incoming = server.accept().await.unwrap();
        let request = Request::accept(incoming.await.unwrap()).await.unwrap();
        request.ok().await.unwrap()
    };
    let (client_session, server_session) = tokio::join!(client.connect(url), accepting);
    Pair {
        client: client_session.unwrap(),
        server: server_session,
        _client: client,
        _server: server,
    }
}
