//! The endpoint over real QUIC: the request checks before acceptance, the session cap, the
//! authentication deadline, stream bounds and connection leases.

use std::net::SocketAddr;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::json;
use web_transport_quinn::http::{HeaderValue, header::ORIGIN};
use web_transport_quinn::proto::ConnectRequest;
use web_transport_quinn::{
    Client, ClientBuilder, ClientError, ReadError, RecvStream, SendStream, SessionError,
    WebTransportError,
};

use super::*;
use crate::destination::Target;
use crate::policy::{DestinationEntry, Limits, Policy};
use crate::protocol;

const ORIGIN_ALLOWED: &str = "https://page.example";

/// A started endpoint whose one destination, `db.example:5432`, is an echo server.
struct Running {
    relay: Arc<Relay>,
    url: url::Url,
    hash: Vec<u8>,
    _endpoint: quinn::Endpoint,
    _logs: tokio::io::DuplexStream,
    _echo: tokio::task::JoinHandle<()>,
}

async fn running(limits: Limits) -> Running {
    let echo = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let connect = echo.local_addr().unwrap();
    let echo = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = echo.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let (mut read, mut write) = socket.split();
                let _ = tokio::io::copy(&mut read, &mut write).await;
            });
        }
    });
    let target = |host: String, port| Target { host, port };
    let entry = DestinationEntry {
        target: target("db.example".into(), 5432),
        connect: Some(target(connect.ip().to_string(), connect.port())),
        allow_mail: false,
    };
    let origins = vec![ORIGIN_ALLOWED.into()];
    let policy = Policy::new(&[9; 32], vec![entry], None, limits, origins).unwrap();
    let relay = Arc::new(Relay::for_tests(policy));
    let config = WebTransport {
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        advertised_url: None,
        certificate: Certificate::RotatingHash,
        rotation_ms: None,
    };
    let listener = bind(&config, relay.policy.limits.window_bytes).unwrap();
    let (log_output, logs) = tokio::io::duplex(1 << 20);
    let (logger, _writer) = Logger::start(log_output);
    let endpoint = listener.start(&relay, &logger);
    let discovery = relay.webtransport.discovery();
    let hash = discovery["certificateHashes"][0]["value"].as_str().unwrap();
    Running {
        url: discovery["url"].as_str().unwrap().parse().unwrap(),
        hash: URL_SAFE_NO_PAD.decode(hash).unwrap(),
        relay,
        _endpoint: endpoint,
        _logs: logs,
        _echo: echo,
    }
}

impl Running {
    fn client(&self) -> Client {
        ClientBuilder::new()
            .with_server_certificate_hashes(vec![self.hash.clone()])
            .unwrap()
    }

    /// A request to the endpoint's URL from the allowed Origin.
    fn request(&self) -> ConnectRequest {
        ConnectRequest::new(self.url.clone())
            .with_header(ORIGIN, HeaderValue::from_static(ORIGIN_ALLOWED))
    }

    async fn session(&self, client: &Client) -> Session {
        client.connect(self.request()).await.unwrap()
    }

    fn token(&self) -> String {
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let claims = json!({ "exp": now + 600, "sub": "s" });
        crate::token::mint(&self.relay.policy.key, &claims, now).unwrap()
    }

    /// Opens an echo stream and returns once its success reply has arrived.
    async fn opened(&self, session: &Session) -> (SendStream, RecvStream) {
        let (mut send, mut recv) = session.open_bi().await.unwrap();
        let open = json!({
            "v": 1, "token": self.token(), "host": "db.example", "port": 5432,
            "window": protocol::MAX_WINDOW,
        })
        .to_string();
        let header = [
            (open.len() as u16).to_be_bytes().as_slice(),
            open.as_bytes(),
        ]
        .concat();
        send.write_all(&header).await.unwrap();
        let mut length = [0; 2];
        recv.read_exact(&mut length).await.unwrap();
        let mut reply = vec![0; usize::from(u16::from_be_bytes(length))];
        recv.read_exact(&mut reply).await.unwrap();
        let reply: Value = serde_json::from_slice(&reply).unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        (send, recv)
    }
}

/// One DATA frame through the echo target and back.
async fn round_trip(send: &mut SendStream, recv: &mut RecvStream, payload: &[u8]) {
    let frame = [
        &[0],
        (payload.len() as u32).to_be_bytes().as_slice(),
        payload,
    ]
    .concat();
    send.write_all(&frame).await.unwrap();
    let mut echoed = vec![0; frame.len()];
    recv.read_exact(&mut echoed).await.unwrap();
    assert_eq!(echoed, frame);
}

/// The HTTP status a refused CONNECT was answered with.
fn status(result: Result<Session, ClientError>) -> u16 {
    match result {
        Err(ClientError::HttpError(web_transport_quinn::ConnectError::ErrorStatus(response))) => {
            response.status.as_u16()
        }
        Err(other) => panic!("refused without a status: {other}"),
        Ok(_) => panic!("accepted"),
    }
}

/// The application code and reason a session was closed with.
fn closed_with(error: SessionError) -> (u32, String) {
    match error {
        SessionError::WebTransportError(WebTransportError::Closed(code, reason)) => (code, reason),
        other => panic!("not a WebTransport close: {other}"),
    }
}

#[tokio::test]
async fn a_session_needs_the_exact_route() {
    let running = running(Limits::default()).await;
    let client = running.client();
    drop(running.session(&client).await);
    for path in [
        "/v1/tcp/wt/",
        "/v1/tcp/wt?x=1",
        "/v1/tcp/%77t",
        "/v1/tcp/x/../wt",
        "/v1/tcp/./wt",
        "//v1/tcp/wt",
        "/V1/TCP/WT",
    ] {
        let mut request = running.request();
        request.raw_path = Some(path.into());
        assert_eq!(status(client.connect(request).await), 403, "{path}");
    }
}

#[tokio::test]
async fn a_session_needs_exactly_one_allowed_origin() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let other = HeaderValue::from_static("https://other.example");
    let allowed = HeaderValue::from_static(ORIGIN_ALLOWED);
    let without = ConnectRequest::new(running.url.clone());
    let unlisted = without.clone().with_header(ORIGIN, other.clone());
    let twice = running.request().with_header(ORIGIN, allowed);
    let mixed = running.request().with_header(ORIGIN, other);
    for (label, request) in [
        ("none", without),
        ("unlisted", unlisted),
        ("twice", twice),
        ("mixed", mixed),
    ] {
        assert_eq!(status(client.connect(request).await), 403, "{label}");
    }
    assert_eq!(running.relay.webtransport.active_sessions(), 0);
    drop(running.session(&client).await);
}

#[tokio::test]
async fn sessions_past_the_cap_are_answered_503_until_one_ends() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let mut sessions = Vec::new();
    for _ in 0..MAX_SESSIONS {
        sessions.push(running.session(&client).await);
    }
    assert_eq!(status(client.connect(running.request()).await), 503);
    let ended = sessions.pop().unwrap();
    ended.close(0, b"done");
    let mut next = None;
    while next.is_none() {
        match client.connect(running.request()).await {
            Ok(session) => next = Some(session),
            Err(error) => assert_eq!(status(Err(error)), 503),
        }
    }
    assert_eq!(running.relay.webtransport.active_sessions(), MAX_SESSIONS);
}

#[tokio::test]
async fn an_unauthenticated_session_is_closed_with_3_at_the_deadline() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let idle = running.session(&client).await;
    // Busy but never authenticated: a stream that sends nothing holds a global admission.
    let (_send, _recv) = idle.open_bi().await.unwrap();
    let authenticated = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&authenticated).await;
    // A hang cap well past the 10 s deadline, so a session that is never closed fails here.
    let closed = tokio::time::timeout(Duration::from_secs(60), idle.closed()).await;
    let (code, reason) = closed_with(closed.expect("the unauthenticated session was never closed"));
    assert_eq!((code, reason.as_str()), (3, "authentication-timeout"));
    // The session that handed a success reply is still open past the deadline.
    round_trip(&mut send, &mut recv, b"still here").await;
    assert!(authenticated.close_reason().is_none());
}

#[tokio::test]
async fn unidirectional_streams_are_stopped_with_3() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let session = running.session(&client).await;
    let mut send = session.open_uni().await.unwrap();
    send.write_all(b"x").await.unwrap();
    assert_eq!(send.stopped().await.unwrap(), Some(3));
}

#[tokio::test]
async fn a_stream_past_the_admission_limit_is_reset_with_3_on_arrival() {
    let limits = Limits {
        max_connections: 1,
        ..Limits::default()
    };
    let running = running(limits).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&session).await;
    let (mut excess_send, mut excess_recv) = session.open_bi().await.unwrap();
    excess_send.write_all(&[0, 2]).await.unwrap();
    let mut one = [0; 1];
    let read = excess_recv.read(&mut one).await;
    assert!(matches!(read, Err(ReadError::Reset(3))), "{read:?}");
    assert_eq!(excess_send.stopped().await.unwrap(), Some(3));
    round_trip(&mut send, &mut recv, b"untouched").await;
}

#[tokio::test]
async fn streams_before_authentication_are_bounded_by_the_stream_limit() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let session = running.session(&client).await;
    // The CONNECT stream takes one of the connection's bidirectional streams.
    let mut held = Vec::new();
    for _ in 1..MAX_BIDI_STREAMS {
        let (mut send, recv) = session.open_bi().await.unwrap();
        send.write_all(&[0]).await.unwrap();
        held.push((send, recv));
    }
    let opening = session.open_bi();
    tokio::pin!(opening);
    tokio::select! {
        biased;
        _ = &mut opening => panic!("a stream past the transport limit opened"),
        () = tokio::task::yield_now() => {}
    }
    // Ending held streams lets the next open. quinn returns stream credit in batches, once more than
    // an eighth of the limit (here 9 streams) has been freed.
    for (mut send, mut recv) in held.drain(..9) {
        send.reset(0).unwrap();
        recv.stop(0).unwrap();
    }
    let (_send, _recv) = opening.await.unwrap();
}

/// A QUIC connection that completes its handshake and sends no CONNECT: it holds a lease until the
/// header deadline.
async fn bare_connection(client: &quinn::Endpoint, config: &quinn::ClientConfig, to: SocketAddr) {
    let connecting = client
        .connect_with(config.clone(), to, "localhost")
        .unwrap();
    connecting.await.unwrap();
}

#[tokio::test]
async fn connections_past_the_lease_pool_are_refused_while_a_live_stream_moves() {
    let limits = Limits {
        header_timeout_ms: 60_000,
        ..Limits::default()
    };
    let running = running(limits).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&session).await;
    let to = SocketAddr::new(
        running.url.host_str().unwrap().parse().unwrap(),
        running.url.port().unwrap(),
    );
    let config = bare_client_config();
    let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let bare = quinn::Endpoint::new(
        web_transport_quinn::crypto::endpoint_config().unwrap(),
        None,
        socket,
        quinn::default_runtime().unwrap(),
    )
    .unwrap();
    let mut idle = Vec::new();
    for _ in 1..MAX_SESSIONS + SPARE_LEASES {
        let connection = bare
            .connect_with(config.clone(), to, "localhost")
            .unwrap()
            .await
            .unwrap();
        idle.push(connection);
    }
    let leases = &running.relay.webtransport.leases;
    assert_eq!(leases.counts().active, MAX_SESSIONS + SPARE_LEASES);
    let refused = bare
        .connect_with(config.clone(), to, "localhost")
        .unwrap()
        .await;
    assert!(refused.is_err(), "a connection past the pool was accepted");
    round_trip(&mut send, &mut recv, b"live").await;
    for connection in idle.drain(..) {
        connection.close(0u32.into(), b"done");
    }
    while leases.counts().active > 1 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    bare_connection(&bare, &config, to).await;
}

/// A raw QUIC client config with the WebTransport ALPN. It trusts any certificate: the lease pool
/// is taken before the handshake, so the server's identity does not matter here.
fn bare_client_config() -> quinn::ClientConfig {
    let provider = web_transport_quinn::crypto::default_provider().unwrap();
    let verifier = Arc::new(AnyCertificate(provider.clone()));
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    tls.alpn_protocols = vec![web_transport_quinn::ALPN.as_bytes().to_vec()];
    let tls = web_transport_quinn::crypto::QuicClientConfig::try_from(tls).unwrap();
    quinn::ClientConfig::new(Arc::new(tls))
}

#[derive(Debug)]
struct AnyCertificate(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.0.signature_verification_algorithms;
        rustls::crypto::verify_tls12_signature(message, cert, dss, algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.0.signature_verification_algorithms;
        rustls::crypto::verify_tls13_signature(message, cert, dss, algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// A generated replacement that fails its check changes neither the advertised pin nor the
/// listener's certificate; one that passes replaces both.
#[tokio::test]
async fn an_invalid_replacement_is_never_advertised() {
    let config = WebTransport {
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        advertised_url: None,
        certificate: Certificate::RotatingHash,
        rotation_ms: None,
    };
    let mut listener = bind(&config, Limits::default().window_bytes).unwrap();
    let state = State::default();
    *lock(&state.advertised) = Some(advertised(&listener.url, &listener.material));
    let before = state.discovery();
    let first = listener.material.hash.clone();
    let week = Duration::from_secs(7 * 86_400);
    let now = SystemTime::now();
    // Generated a rotation ago, it cannot outlive another rotation.
    let stale = certificate::generate(now - week).unwrap();
    assert!(listener.replace(&state, stale, now, week).is_err());
    assert_eq!(state.discovery(), before);
    assert_eq!(listener.material.hash, first);
    let fresh = certificate::generate(now).unwrap();
    let pin = fresh.hash.clone().unwrap();
    listener.replace(&state, fresh, now, week).unwrap();
    assert_eq!(state.discovery()["certificateHashes"][0]["value"], pin);
    assert_eq!(listener.material.hash.as_deref(), Some(pin.as_str()));
    listener.endpoint.close(VarInt::from_u32(0), b"");
}
