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

use std::sync::atomic::AtomicUsize;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::UdpSocket as TokioUdp;

use super::*;
use crate::destination::Target;
use crate::policy::{DestinationEntry, Limits, Policy};
use crate::protocol;
use crate::webtransport::DEFAULT_SESSION_IDLE_TIMEOUT_MS;

const ORIGIN_ALLOWED: &str = "https://page.example";

/// A started endpoint whose one destination, `db.example:5432`, is an echo server.
struct Running {
    relay: Arc<Relay>,
    url: url::Url,
    hash: Vec<u8>,
    endpoint: quinn::Endpoint,
    logs: BufReader<tokio::io::DuplexStream>,
    _echo: tokio::task::JoinHandle<()>,
}

async fn running(limits: Limits) -> Running {
    running_with_idle(limits, DEFAULT_SESSION_IDLE_TIMEOUT_MS).await
}

async fn running_with_idle(limits: Limits, session_idle_timeout_ms: u32) -> Running {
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
        udp: false,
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
        session_idle_timeout_ms,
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
        endpoint,
        logs: BufReader::new(logs),
        _echo: echo,
    }
}

impl Running {
    /// The endpoint's UDP address.
    fn address(&self) -> SocketAddr {
        let host = self.url.host_str().unwrap().trim_matches(['[', ']']);
        SocketAddr::new(host.parse().unwrap(), self.url.port().unwrap())
    }

    /// Reads log lines until one matches, under a hang cap.
    async fn until_log(&mut self, matches: impl Fn(&Value) -> bool) -> Value {
        let read = async {
            loop {
                let mut line = String::new();
                self.logs.read_line(&mut line).await.unwrap();
                let event: Value = serde_json::from_str(&line).unwrap();
                if matches(&event) {
                    return event;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), read)
            .await
            .expect("no matching log line")
    }

    /// A client whose streams hold at most 32 unread bytes, less than any open reply.
    fn small_window_client(&self) -> Client {
        let mut transport = quinn::TransportConfig::default();
        transport.stream_receive_window(32u32.into());
        ClientBuilder::new()
            .with_transport_config(transport)
            .with_server_certificate_hashes(vec![self.hash.clone()])
            .unwrap()
    }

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

    fn open_header(&self) -> Vec<u8> {
        let open = json!({
            "v": 1, "token": self.token(), "host": "db.example", "port": 5432,
            "window": protocol::MAX_WINDOW,
        })
        .to_string();
        [
            (open.len() as u16).to_be_bytes().as_slice(),
            open.as_bytes(),
        ]
        .concat()
    }

    /// Opens an echo stream and returns once its success reply has arrived.
    async fn opened(&self, session: &Session) -> (SendStream, RecvStream) {
        let (mut send, mut recv) = session.open_bi().await.unwrap();
        send.write_all(&self.open_header()).await.unwrap();
        read_success(&mut recv).await;
        (send, recv)
    }
}

async fn read_success(recv: &mut RecvStream) {
    let reply = read_reply(recv).await;
    assert_eq!(reply["ok"], true, "{reply}");
}

async fn read_reply(recv: &mut RecvStream) -> Value {
    let mut length = [0; 2];
    recv.read_exact(&mut length).await.unwrap();
    let mut reply = vec![0; usize::from(u16::from_be_bytes(length))];
    recv.read_exact(&mut reply).await.unwrap();
    serde_json::from_slice(&reply).unwrap()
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

/// How a closed session's close reached the client.
#[derive(Debug, PartialEq)]
enum Delivery {
    /// The CLOSE_WEBTRANSPORT_SESSION capsule: the client's library then closes the QUIC
    /// connection itself.
    Capsule,
    /// The relay's QUIC CONNECTION_CLOSE, with its QUIC code and reason.
    QuicClose(u64, String),
}

/// Reads the delivery from the QUIC connection under the session, which the session's own close
/// reason hides: the client decodes both to the same code and reason.
fn delivery(session: &Session) -> Delivery {
    let connection: &quinn::Connection = session;
    match connection.close_reason() {
        Some(quinn::ConnectionError::LocallyClosed) => Delivery::Capsule,
        Some(quinn::ConnectionError::ApplicationClosed(close)) => Delivery::QuicClose(
            close.error_code.into_inner(),
            String::from_utf8_lossy(&close.reason).into(),
        ),
        other => panic!("the connection is not closed as expected: {other:?}"),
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
        session_idle_timeout_ms: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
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

/// A UDP relay between one client and the endpoint. It delays every datagram by `delay`, forwards
/// client datagrams only while `budget` lasts, so a test can stall a handshake or cut the client's
/// direction off, and drops the endpoint's datagrams until `lose_until`.
struct Proxy {
    address: SocketAddr,
    budget: Arc<AtomicUsize>,
    lose_until: Arc<Mutex<Option<tokio::time::Instant>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn proxy(server: SocketAddr, delay: Duration, budget: usize) -> Proxy {
    let front = Arc::new(TokioUdp::bind("127.0.0.1:0").await.unwrap());
    let back = Arc::new(TokioUdp::bind("127.0.0.1:0").await.unwrap());
    back.connect(server).await.unwrap();
    let address = front.local_addr().unwrap();
    let budget = Arc::new(AtomicUsize::new(budget));
    let lose_until = Arc::new(Mutex::new(None));
    let task = tokio::spawn({
        let (budget, lose_until) = (budget.clone(), lose_until.clone());
        async move {
            let mut client = None;
            let (mut up, mut down) = (vec![0; 65536], vec![0; 65536]);
            loop {
                tokio::select! {
                    received = front.recv_from(&mut up) => {
                        let (read, from) = received.unwrap();
                        client = Some(from);
                        if take(&budget) {
                            later(delay, back.clone(), up[..read].to_vec(), None);
                        }
                    }
                    received = back.recv(&mut down) => {
                        let read = received.unwrap();
                        let until = *lose_until.lock().unwrap();
                        let lost = until.is_some_and(|until| tokio::time::Instant::now() < until);
                        if let (Some(client), false) = (client, lost) {
                            later(delay, front.clone(), down[..read].to_vec(), Some(client));
                        }
                    }
                }
            }
        }
    });
    Proxy {
        address,
        budget,
        lose_until,
        task,
    }
}

/// Takes one from `count`; false when it is zero.
fn take(count: &AtomicUsize) -> bool {
    count
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
            left.checked_sub(1)
        })
        .is_ok()
}

/// Sends `datagram` after `delay`, to `to` or on the connected socket.
fn later(delay: Duration, socket: Arc<TokioUdp>, datagram: Vec<u8>, to: Option<SocketAddr>) {
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        let _ = match to {
            Some(to) => socket.send_to(&datagram, to).await,
            None => socket.send(&datagram).await,
        };
    });
}

/// Waits under a hang cap until `condition` holds.
async fn until(what: &str, condition: impl Fn() -> bool) {
    let wait = async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), wait)
        .await
        .unwrap_or_else(|_| panic!("{what}"));
}

/// The deadline belongs to each session: one whose stream authenticates while the session waits
/// for more streams outlives its own deadline and keeps moving bytes.
#[tokio::test]
async fn an_authenticated_session_outlives_its_own_deadline() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&session).await;
    tokio::time::sleep(AUTH_DEADLINE + Duration::from_secs(1)).await;
    round_trip(&mut send, &mut recv, b"past the deadline").await;
    assert!(session.close_reason().is_none());
    assert_eq!(running.relay.webtransport.active_sessions(), 1);
}

/// Advances the relay's clock without letting virtual timers race real socket I/O.
async fn advance_clock(duration: Duration) {
    tokio::time::pause();
    tokio::time::advance(duration).await;
    tokio::time::resume();
}

#[tokio::test]
async fn an_authenticated_session_closes_after_its_last_stream_stays_closed() {
    let idle_ms = 4000;
    let limits = Limits {
        idle_timeout_ms: 0,
        ..Limits::default()
    };
    let mut running = running_with_idle(limits, idle_ms).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (_first_send, mut first_recv) = running.opened(&session).await;
    let (mut send, mut recv) = running.opened(&session).await;
    first_recv.stop(0).unwrap();
    running.until_log(|event| event["event"] == "close").await;

    let idle = Duration::from_millis(idle_ms.into());
    advance_clock(idle + Duration::from_secs(1)).await;
    round_trip(&mut send, &mut recv, b"one stream remains").await;
    recv.stop(0).unwrap();
    running.until_log(|event| event["event"] == "close").await;

    advance_clock(idle / 2).await;
    let (mut send, mut recv) = running.opened(&session).await;
    advance_clock(idle).await;
    round_trip(&mut send, &mut recv, b"reused before expiry").await;
    recv.stop(0).unwrap();
    running.until_log(|event| event["event"] == "close").await;

    advance_clock(idle + Duration::from_secs(1)).await;
    let error = tokio::time::timeout(Duration::from_secs(10), session.closed())
        .await
        .expect("the idle session was never closed");
    assert_eq!(closed_with(error), (2, "session-idle".into()));
    running
        .until_log(|event| event["event"] == "session-idle")
        .await;
    until("idle close did not release its slot and lease", || {
        running.relay.webtransport.active_sessions() == 0
            && running.relay.webtransport.leases.counts().active == 0
    })
    .await;
}

const BOUNDARY_IDLE: Duration = Duration::from_secs(4);

/// Drive the session through authentication, then keep it unpolled while a stream queues and
/// the idle deadline passes. The check can reserve admissions before polling the session again.
async fn check_idle_boundary(
    limits: Limits,
    check: impl AsyncFnOnce(&Running, &Session, SendStream, RecvStream),
) {
    let running = running(limits).await;
    let pair = crate::webtransport::testing::pair().await;
    let (logger, _writer) = Logger::start(tokio::io::sink());
    let connection: &quinn::Connection = &pair.server;
    let connection = connection.clone();
    let session = run_session(pair.server, &running.relay, &logger, BOUNDARY_IDLE);
    tokio::pin!(session);

    let authenticate = async {
        let (_send, mut recv) = running.opened(&pair.client).await;
        recv.stop(0).unwrap();
        until("first stream did not close", || {
            running.relay.admissions.counts().active == 0
        })
        .await;
    };
    tokio::select! {
        () = &mut session => panic!("session ended before it could become idle"),
        result = tokio::time::timeout(Duration::from_secs(20), authenticate) => {
            result.expect("the first stream did not authenticate and close");
        }
    }
    // Arm the idle timer after cleanup, then leave the session future unpolled.
    assert!(futures_util::poll!(session.as_mut()).is_pending());
    let (mut send, recv) = pair.client.open_bi().await.unwrap();
    let frames = connection.stats().frame_rx.stream;
    send.write_all(&running.open_header()).await.unwrap();
    until("quinn did not receive the queued stream", || {
        connection.stats().frame_rx.stream > frames
    })
    .await;

    advance_clock(BOUNDARY_IDLE + Duration::from_secs(1)).await;
    let check = tokio::time::timeout(
        Duration::from_secs(20),
        check(&running, &pair.client, send, recv),
    );
    tokio::pin!(check);
    let result = tokio::select! {
        biased;
        result = &mut check => result,
        () = &mut session => check.await,
    };
    result.expect("idle-boundary check did not settle");
}

#[tokio::test]
async fn a_queued_stream_wins_over_session_idle_expiry() {
    check_idle_boundary(Limits::default(), async |_, client, mut send, mut recv| {
        read_success(&mut recv).await;
        round_trip(&mut send, &mut recv, b"queued at expiry").await;
        assert!(client.close_reason().is_none());
    })
    .await;
}

#[tokio::test]
async fn a_full_global_limit_refuses_the_queued_stream_then_closes_the_idle_session() {
    let limits = Limits {
        max_connections: 1,
        ..Limits::default()
    };
    check_idle_boundary(limits, async |running, client, send, mut recv| {
        let _held = running.relay.admissions.reserve().unwrap();
        let received = recv.read(&mut [0]).await;
        assert!(matches!(received, Err(ReadError::Reset(3))), "{received:?}");
        assert_eq!(send.stopped().await.unwrap(), Some(3));
        assert_eq!(
            closed_with(client.closed().await),
            (2, "session-idle".into())
        );
    })
    .await;
}

#[tokio::test]
async fn a_full_subject_limit_sends_a_refusal_and_renews_the_idle_period() {
    let limits = Limits {
        max_connections_per_subject: 1,
        ..Limits::default()
    };
    check_idle_boundary(limits, async |running, client, send, mut recv| {
        let _held = running
            .relay
            .admissions
            .subject("s", running.relay.monotonic_ms())
            .unwrap();
        let reply = read_reply(&mut recv).await;
        assert_eq!(reply, json!({"v": 1, "ok": false, "code": "limit"}));
        assert!(matches!(recv.read(&mut [0]).await, Ok(None)));
        assert_eq!(send.stopped().await.unwrap(), Some(1));
        until("the refused stream still holds a global admission", || {
            running.relay.admissions.counts().active == 0
        })
        .await;
        advance_clock(BOUNDARY_IDLE / 2).await;
        assert!(client.close_reason().is_none());
        advance_clock(BOUNDARY_IDLE).await;
        assert_eq!(
            closed_with(client.closed().await),
            (2, "session-idle".into())
        );
    })
    .await;
}

/// A datagram naming another session is discarded like any other. The library reports it as an
/// error on a live connection, and the session keeps accepting streams.
#[tokio::test]
async fn a_datagram_for_another_session_is_discarded() {
    let running = running(Limits::default()).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&session).await;
    // A bare QUIC datagram whose session ID (63) is not this session's.
    let connection: &quinn::Connection = &session;
    connection
        .send_datagram(vec![0x3f, 1, 2, 3].into())
        .unwrap();
    // The echo arrives after the datagram, so the session's task has read it by then.
    round_trip(&mut send, &mut recv, b"after the datagram").await;
    let opened = tokio::time::timeout(Duration::from_secs(15), running.opened(&session)).await;
    let (mut send, mut recv) = opened.expect("a new stream is accepted");
    round_trip(&mut send, &mut recv, b"still accepting").await;
    assert_eq!(running.relay.webtransport.active_sessions(), 1);
}

/// A client that stops reading a stream's download direction is gone, even when the target is
/// silent and no idle timeout applies: the target and both admissions are released at once, and
/// the same session can open again.
#[tokio::test]
async fn a_stopped_download_ends_the_stream_while_the_target_is_silent() {
    let limits = Limits {
        max_connections: 1,
        max_connections_per_subject: 1,
        idle_timeout_ms: 0,
        ..Limits::default()
    };
    let mut running = running(limits).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (send, mut recv) = running.opened(&session).await;
    recv.stop(7).unwrap();
    let close = running.until_log(|event| event["event"] == "close").await;
    assert_eq!(close["reason"], "carrier-loss", "{close}");
    assert!(close.get("resetCode").is_none(), "{close}");
    assert_eq!(send.stopped().await.unwrap(), Some(1));
    assert_eq!(running.relay.admissions.counts().active, 0);
    let (mut send, mut recv) = running.opened(&session).await;
    round_trip(&mut send, &mut recv, b"again").await;
}

/// The session's close is the library's task, which can outlast any fixed wait when the round trip
/// is long. The session's lease and slot stay held until it has let go of the connection.
///
/// Every datagram is delayed 2 s each way (a round trip near 4 s), so the close task's own deadline
/// (3 round trips) is about 12 s. The client's direction is cut off before the relay closes the
/// unauthenticated session, so nothing answers the close and the task runs to its deadline. The
/// check comes 6 s after the client saw the close capsule, about 8 s after the relay sent it: well
/// past a 5 s wait, and well before the task's deadline.
#[tokio::test]
async fn a_closing_session_holds_its_lease_until_the_close_settles() {
    let limits = Limits {
        header_timeout_ms: 60_000,
        ..Limits::default()
    };
    let running = running(limits).await;
    let delay = Duration::from_secs(2);
    let proxy = proxy(running.address(), delay, usize::MAX).await;
    let client = running.client();
    let mut url = running.url.clone();
    url.set_port(Some(proxy.address.port())).unwrap();
    let request =
        ConnectRequest::new(url).with_header(ORIGIN, HeaderValue::from_static(ORIGIN_ALLOWED));
    let session = client.connect(request).await.unwrap();
    proxy.budget.store(0, Ordering::SeqCst);
    let closed = tokio::time::timeout(Duration::from_secs(60), session.closed()).await;
    let (code, _) = closed_with(closed.expect("the relay never closed the session"));
    assert_eq!(code, 3);
    tokio::time::sleep(Duration::from_secs(6)).await;
    let state = &running.relay.webtransport;
    assert_eq!(
        state.leases.counts().active,
        1,
        "lease released while closing"
    );
    assert_eq!(state.active_sessions(), 1, "slot released while closing");
    let released = async {
        while state.leases.counts().active > 0 || state.active_sessions() > 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(60), released)
        .await
        .expect("the closing session never released its lease");
}

/// Opens a session whose one stream is being refused, with the reply waiting on the client's
/// window: its task outlasts a short shutdown grace.
async fn session_with_a_pending_refusal(
    running: &mut Running,
    client: &Client,
) -> (Session, SendStream, RecvStream) {
    let session = client.connect(running.request()).await.unwrap();
    let (mut send, recv) = session.open_bi().await.unwrap();
    send.write_all(&[0, 0]).await.unwrap();
    running.until_log(|event| event["event"] == "denied").await;
    (session, send, recv)
}

/// The hard stop drops a busy session's streams, not the session: it still closes with code 4.
#[tokio::test]
async fn the_hard_stop_still_closes_sessions_with_4() {
    let mut running = running(Limits::default()).await;
    let client = running.small_window_client();
    let (session, _send, _recv) = session_with_a_pending_refusal(&mut running, &client).await;
    let grace = Duration::from_millis(100);
    crate::server::stop(&running.relay, Some(running.endpoint.clone()), grace).await;
    let closed = tokio::time::timeout(Duration::from_secs(30), session.closed()).await;
    let (code, reason) = closed_with(closed.expect("the session was never closed"));
    assert_eq!((code, reason.as_str()), (4, "shutdown"));
    assert_eq!(delivery(&session), Delivery::Capsule);
}

/// A session closing at shutdown keeps its slot and lease, and its code 4, even when its close
/// outlasts the server's wait. Every datagram is delayed 1 s each way, so the library's close task
/// may take three round trips (about 6 s), longer than the 5 s drain. The relay's datagrams are
/// lost for the first 4 s, so the capsule's first sends never arrive and the endpoint's own close,
/// at the end of the drain, is what reaches the client first.
#[tokio::test]
async fn a_shutdown_close_that_outlasts_the_drain_keeps_code_4() {
    let limits = Limits {
        header_timeout_ms: 30_000,
        ..Limits::default()
    };
    let running = running(limits).await;
    let proxy = proxy(running.address(), Duration::from_secs(1), usize::MAX).await;
    let client = running.client();
    let mut url = running.url.clone();
    url.set_port(Some(proxy.address.port())).unwrap();
    let request =
        ConnectRequest::new(url).with_header(ORIGIN, HeaderValue::from_static(ORIGIN_ALLOWED));
    let session = client.connect(request).await.unwrap();
    until("the session is live", || {
        running.relay.webtransport.active_sessions() == 1
    })
    .await;
    *proxy.lose_until.lock().unwrap() = Some(tokio::time::Instant::now() + Duration::from_secs(4));
    let (relay, endpoint) = (running.relay.clone(), running.endpoint.clone());
    let stopping = tokio::spawn(async move {
        crate::server::stop(&relay, Some(endpoint), Duration::ZERO).await;
    });
    // Past the hard stop, the closing session still holds its slot and lease.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(running.relay.webtransport.active_sessions(), 1);
    assert_eq!(running.relay.webtransport.leases.counts().active, 1);
    let closed = tokio::time::timeout(Duration::from_secs(30), session.closed()).await;
    let (code, reason) = closed_with(closed.expect("the session was never closed"));
    assert_eq!((code, reason.as_str()), (4, "shutdown"));
    // The capsule never arrived: the endpoint's fallback carried the code, as an HTTP/3 code.
    let fallback = web_transport_quinn::proto::error_to_http3(4);
    assert_eq!(
        delivery(&session),
        Delivery::QuicClose(fallback, "shutdown".into())
    );
    stopping.await.unwrap();
}

/// The session's own close reaches the client as the capsule, not as the endpoint's fallback, even
/// when nothing the client sends gets back. Every datagram is delayed 50 ms each way, and from the
/// hard stop on every client datagram is lost: the relay's close task never hears the client's
/// answer and ends at its own deadline, but the capsule has arrived.
///
/// The capsule itself is not lost here. The library bounds its close at three round trips (300 ms
/// at this delay), and quinn's first retransmission comes later than that while the round-trip
/// variance is high, so a lost capsule always ends in a QUIC close with the same code.
#[tokio::test]
async fn a_shutdown_close_reaches_the_client_as_the_capsule() {
    let running = running(Limits::default()).await;
    let proxy = proxy(running.address(), Duration::from_millis(50), usize::MAX).await;
    let client = running.client();
    let mut url = running.url.clone();
    url.set_port(Some(proxy.address.port())).unwrap();
    let request =
        ConnectRequest::new(url).with_header(ORIGIN, HeaderValue::from_static(ORIGIN_ALLOWED));
    let session = client.connect(request).await.unwrap();
    until("the session is live", || {
        running.relay.webtransport.active_sessions() == 1
    })
    .await;
    proxy.budget.store(0, Ordering::SeqCst);
    crate::server::stop(
        &running.relay,
        Some(running.endpoint.clone()),
        Duration::ZERO,
    )
    .await;
    let closed = tokio::time::timeout(Duration::from_secs(30), session.closed()).await;
    let (code, reason) = closed_with(closed.expect("the session was never closed"));
    assert_eq!((code, reason.as_str()), (4, "shutdown"));
    assert_eq!(delivery(&session), Delivery::Capsule);
}

/// A rotation that keeps failing is retried once a minute, not in a loop.
#[tokio::test(start_paused = true)]
async fn a_failing_rotation_is_retried_after_a_pause() {
    let config = WebTransport {
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        advertised_url: None,
        certificate: Certificate::RotatingHash,
        rotation_ms: None,
        session_idle_timeout_ms: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
    };
    let mut listener = bind(&config, Limits::default().window_bytes).unwrap();
    // Due at once and on every check after.
    listener.rotation = Some(Duration::ZERO);
    let policy = Policy::new(&[9; 32], Vec::new(), None, Limits::default(), Vec::new()).unwrap();
    let relay = Arc::new(Relay::for_tests(policy));
    let (log_output, _logs) = tokio::io::duplex(1 << 20);
    let (logger, _writer) = Logger::start(log_output);
    let attempts = Arc::new(AtomicUsize::new(0));
    let generate = {
        let (attempts, relay) = (attempts.clone(), relay.clone());
        move |_now| {
            // A spinning loop reaches 20 at once; stop it there.
            if attempts.fetch_add(1, Ordering::SeqCst) + 1 >= 20 {
                relay.shutdown.cancel();
            }
            Err("cannot generate".to_string())
        }
    };
    let endpoint = listener.endpoint.clone();
    let task = tokio::spawn(check_certificate(listener, relay.clone(), logger, generate));
    tokio::time::sleep(Duration::from_secs(10 * 60)).await;
    relay.shutdown.cancel();
    task.await.unwrap();
    endpoint.close(VarInt::from_u32(0), b"");
    let attempts = attempts.load(Ordering::SeqCst);
    assert!(
        (2..=11).contains(&attempts),
        "{attempts} attempts in ten minutes"
    );
}

/// A QUIC handshake that completes but never sends SETTINGS or CONNECT, held open by the client:
/// the request deadline reclaims its lease while an established stream keeps moving.
#[tokio::test]
async fn the_request_deadline_reclaims_a_stalled_request() {
    let limits = Limits {
        header_timeout_ms: 300,
        ..Limits::default()
    };
    let running = running(limits).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&session).await;
    let bare = bare_endpoint();
    let stalled = bare
        .connect_with(bare_client_config(), running.address(), "localhost")
        .unwrap()
        .await
        .unwrap();
    let leases = &running.relay.webtransport.leases;
    until("the stalled request kept its lease", || {
        leases.counts().active == 1
    })
    .await;
    let closed = tokio::time::timeout(Duration::from_secs(15), stalled.closed()).await;
    closed.expect("the relay never closed the stalled connection");
    round_trip(&mut send, &mut recv, b"live").await;
}

/// A client that sends its first handshake packet and nothing more: the same deadline reclaims the
/// lease taken before the handshake, while an established stream keeps moving.
#[tokio::test]
async fn the_request_deadline_reclaims_a_stalled_handshake() {
    let limits = Limits {
        header_timeout_ms: 300,
        ..Limits::default()
    };
    let running = running(limits).await;
    let client = running.client();
    let session = running.session(&client).await;
    let (mut send, mut recv) = running.opened(&session).await;
    let proxy = proxy(running.address(), Duration::ZERO, 1).await;
    let bare = bare_endpoint();
    let connecting = bare
        .connect_with(bare_client_config(), proxy.address, "localhost")
        .unwrap();
    let leases = &running.relay.webtransport.leases;
    until("the handshake never took a lease", || {
        leases.counts().active == 2
    })
    .await;
    until("the stalled handshake kept its lease", || {
        leases.counts().active == 1
    })
    .await;
    round_trip(&mut send, &mut recv, b"live").await;
    drop(connecting);
}

/// A client endpoint for raw QUIC connections.
fn bare_endpoint() -> quinn::Endpoint {
    let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    quinn::Endpoint::new(
        web_transport_quinn::crypto::endpoint_config().unwrap(),
        None,
        socket,
        quinn::default_runtime().unwrap(),
    )
    .unwrap()
}
