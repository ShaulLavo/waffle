//! The QUIC endpoint: connection leases, the per-connection request, sessions, discovery and
//! certificate rotation.
//!
//! - **Leases.** quinn queues incoming connection attempts within [`MAX_INCOMING`] attempts of at
//!   most [`INCOMING_BUFFER_BYTES`] each. The relay takes one lease from its own pool
//!   ([`MAX_SESSIONS`] plus [`SPARE_LEASES`]) when quinn hands over an attempt, before the
//!   handshake, and refuses the attempt when the pool is empty. The lease is held until the
//!   connection and every stream on it are gone, including the library's close task, which owns
//!   the connection until its close settles.
//! - **Request.** The relay drives each connection's handshake, HTTP/3 SETTINGS and CONNECT request
//!   itself, within `headerTimeoutMs`. Before accepting it checks the raw `:path` (the decoder's URL
//!   normalizes it) and exactly one allowed Origin, then readiness and the session cap. A wrong
//!   route or Origin is answered 403; not ready or at the cap, 503.
//! - **Sessions.** At most [`MAX_SESSIONS`]. A session must hand a success reply on one stream
//!   within [`AUTH_DEADLINE`], or it is closed with code 3; the deadline is disarmed the moment one
//!   does. Streams opened before that are bounded by
//!   the transport's stream limits and receive windows. Each bidirectional stream takes a global
//!   admission on arrival, or is reset and stopped with code 3. Unidirectional streams are stopped
//!   with code 3 and datagrams are discarded. An authenticated session closes with code 2
//!   after `sessionIdleTimeoutMs` without streams.
//! - **Certificates.** A replacement is built into a server config before it is installed, and the
//!   listener and discovery switch together under one lock. quinn applies a new server config to
//!   new connections only, so live sessions keep working across a rotation. A rotation that fails
//!   keeps the current certificate and is retried after [`ROTATION_RETRY`].
//! - **Shutdown.** Each stream resets with code 4, then its session closes with code 4. The hard
//!   stop drops a session's streams but never the session's own task: the session still closes
//!   with code 4 and keeps its slot and lease until the close settles. A close still unsettled at
//!   the end of the server's bounded wait is finished by the endpoint's close, with the same code.

use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use futures_util::FutureExt;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use web_transport_quinn::http::StatusCode;
use web_transport_quinn::quinn::{self, VarInt};
use web_transport_quinn::{Request, Session, SessionError, WebTransportError};

use crate::admission::{Lease, Leases};
use crate::issuer::allowed_origin;
use crate::log::{self, Event, Logger};
use crate::protocol::DRAIN;
use crate::server::Relay;

use super::certificate::{self, EXPIRY_GUARD, Material};
use super::stream::{self as wt_stream, Wt};
use super::{Certificate, WEBTRANSPORT_PATH, WebTransport};

/// Live sessions, as the TypeScript server capped them.
pub const MAX_SESSIONS: usize = 64;
/// Connection leases beyond [`MAX_SESSIONS`], for handshakes and refusals while every session is
/// taken.
pub const SPARE_LEASES: usize = 8;
/// A session must complete a token-authenticated stream within this time.
pub const AUTH_DEADLINE: Duration = Duration::from_secs(10);
/// Bidirectional streams one session can have open: 64 relay streams and the CONNECT stream.
pub const MAX_BIDI_STREAMS: u32 = 65;
/// Unidirectional streams: the client's HTTP/3 control and QPACK streams, and a few it may open.
pub const MAX_UNI_STREAMS: u32 = 8;
/// Bytes quinn holds sent and unacknowledged on one connection.
pub const SEND_WINDOW: u64 = 1 << 20;
/// Received datagrams quinn holds before dropping the oldest; the relay discards them.
pub const DATAGRAM_BUFFER_BYTES: usize = 64 * 1024;
/// Connection attempts quinn queues before the relay sees them, and their bytes.
pub const MAX_INCOMING: usize = 2 * (MAX_SESSIONS + SPARE_LEASES);
pub const INCOMING_BUFFER_BYTES: u64 = 64 * 1024;
/// quinn's TLS handshake buffer and one CONNECT request frame.
pub const HANDSHAKE_BYTES: u64 = 16 * 1024 + 64 * 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const KEEP_ALIVE: Duration = Duration::from_secs(10);
/// How often the wall clock is checked against the certificate.
const CHECK_INTERVAL: Duration = Duration::from_secs(60);
/// The operator is warned this long before an operator certificate expires.
const EXPIRY_WARNING: Duration = Duration::from_secs(7 * 86_400);
/// The wait before retrying a rotation that failed.
const ROTATION_RETRY: Duration = Duration::from_secs(60);
/// The default rotation period for generated certificates.
const DEFAULT_ROTATION: Duration = Duration::from_secs(7 * 86_400);

/// The stream receive window: the relay's receive window, at least 64 KiB.
pub fn stream_window(window_bytes: u32) -> u64 {
    u64::from(window_bytes).max(64 * 1024)
}

/// The connection receive window: four streams' worth.
pub fn connection_window(window_bytes: u32) -> u64 {
    4 * stream_window(window_bytes)
}

/// The carrier's shared state: its lease pool, live sessions and what discovery advertises.
pub struct State {
    pub leases: Leases,
    sessions: AtomicUsize,
    advertised: Mutex<Option<Advertised>>,
}

struct Advertised {
    value: Value,
    material_window: (SystemTime, SystemTime),
    pinned: bool,
}

impl Default for State {
    fn default() -> State {
        State {
            leases: Leases::new(MAX_SESSIONS + SPARE_LEASES),
            sessions: AtomicUsize::new(0),
            advertised: Mutex::new(None),
        }
    }
}

impl State {
    /// The discovery `webtransport` value: null unless a certificate is being served and, for a
    /// pinned one, is outside its expiry guard.
    pub fn discovery(&self) -> Value {
        let now = SystemTime::now();
        let advertised = lock(&self.advertised);
        let Some(advertised) = advertised.as_ref() else {
            return Value::Null;
        };
        let (starts, expires) = advertised.material_window;
        let guard = if advertised.pinned {
            EXPIRY_GUARD
        } else {
            Duration::ZERO
        };
        if now < starts || now + guard >= expires {
            return Value::Null;
        }
        advertised.value.clone()
    }

    pub fn active_sessions(&self) -> usize {
        self.sessions.load(Ordering::Acquire)
    }

    fn take_session(self: &Arc<State>) -> Option<SessionSlot> {
        self.sessions
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
                (active < MAX_SESSIONS).then_some(active + 1)
            })
            .ok()?;
        Some(SessionSlot(self.clone()))
    }
}

/// One of the [`MAX_SESSIONS`] session places, released on drop.
struct SessionSlot(Arc<State>);

impl Drop for SessionSlot {
    fn drop(&mut self) {
        self.0.sessions.fetch_sub(1, Ordering::AcqRel);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A bound, configured endpoint that is not accepting yet.
pub struct Listener {
    endpoint: quinn::Endpoint,
    pub address: SocketAddr,
    url: String,
    transport: Arc<quinn::TransportConfig>,
    material: Material,
    rotation: Option<Duration>,
    session_idle_timeout: Duration,
}

/// Binds the UDP socket and checks the first certificate, before the ready line.
pub fn bind(config: &WebTransport, window_bytes: u32) -> Result<Listener, String> {
    let host: std::net::IpAddr = config
        .bind_host
        .parse()
        .map_err(|_| "Invalid WebTransport bind host".to_string())?;
    let requested = SocketAddr::new(host, config.bind_port);
    let socket = UdpSocket::bind(requested)
        .map_err(|error| format!("cannot listen on {requested} (UDP): {}", error.kind()))?;
    let address = socket.local_addr().map_err(|error| error.to_string())?;
    let url = config
        .advertised_url
        .clone()
        .unwrap_or_else(|| derived_url(address));
    let hostname = url::Url::parse(&url)
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| host.trim_matches(['[', ']']).to_owned())
        })
        .ok_or_else(|| "Invalid WebTransport advertisedUrl".to_string())?;
    let now = SystemTime::now();
    let (material, rotation) = match &config.certificate {
        Certificate::RotatingHash => {
            let rotation = config
                .rotation_ms
                .map_or(DEFAULT_ROTATION, Duration::from_millis);
            let material = certificate::generate(now)?;
            certificate::check_generated(&material, now, rotation)?;
            (material, Some(rotation))
        }
        Certificate::Files { cert, key } => {
            (certificate::operator(cert, key, &hostname, now)?, None)
        }
    };
    let transport = Arc::new(transport_config(window_bytes));
    let server_config = server_config(&material, &transport)?;
    let runtime =
        quinn::default_runtime().ok_or_else(|| "no async runtime for QUIC".to_string())?;
    let endpoint_config =
        web_transport_quinn::crypto::endpoint_config().map_err(|error| error.to_string())?;
    let endpoint = quinn::Endpoint::new(endpoint_config, Some(server_config), socket, runtime)
        .map_err(|error| format!("cannot start the WebTransport endpoint: {}", error.kind()))?;
    Ok(Listener {
        endpoint,
        address,
        url,
        transport,
        material,
        rotation,
        session_idle_timeout: Duration::from_millis(config.session_idle_timeout_ms.into()),
    })
}

fn derived_url(address: SocketAddr) -> String {
    format!("https://{address}{WEBTRANSPORT_PATH}")
}

/// The transport limits every connection runs under. See the module documentation.
pub fn transport_config(window_bytes: u32) -> quinn::TransportConfig {
    let mut transport = quinn::TransportConfig::default();
    let varint = |value: u64| VarInt::from_u64(value).expect("windows fit a QUIC varint");
    transport
        .max_concurrent_bidi_streams(MAX_BIDI_STREAMS.into())
        .max_concurrent_uni_streams(MAX_UNI_STREAMS.into())
        .stream_receive_window(varint(stream_window(window_bytes)))
        .receive_window(varint(connection_window(window_bytes)))
        .send_window(SEND_WINDOW)
        .datagram_receive_buffer_size(Some(DATAGRAM_BUFFER_BYTES))
        .datagram_send_buffer_size(DATAGRAM_BUFFER_BYTES)
        .keep_alive_interval(Some(KEEP_ALIVE))
        .max_idle_timeout(Some(IDLE_TIMEOUT.try_into().expect("30 s fits")));
    transport
}

fn server_config(
    material: &Material,
    transport: &Arc<quinn::TransportConfig>,
) -> Result<quinn::ServerConfig, String> {
    let mut config = material.server_config()?;
    config
        .transport_config(transport.clone())
        .max_incoming(MAX_INCOMING)
        .incoming_buffer_size(INCOMING_BUFFER_BYTES)
        .incoming_buffer_size_total(MAX_INCOMING as u64 * INCOMING_BUFFER_BYTES)
        .migration(false);
    Ok(config)
}

fn advertised(url: &str, material: &Material) -> Advertised {
    let value = match &material.hash {
        Some(hash) => json!({
            "url": url,
            "certificateHashes": [{ "algorithm": "sha-256", "value": hash }],
        }),
        None => json!({ "url": url }),
    };
    Advertised {
        value,
        material_window: (material.starts, material.expires),
        pinned: material.hash.is_some(),
    }
}

impl Listener {
    /// Publishes discovery and starts accepting and the certificate check. Returns the endpoint,
    /// which the caller closes once every task has finished.
    pub fn start(self, relay: &Arc<Relay>, logger: &Logger) -> quinn::Endpoint {
        let state = &relay.webtransport;
        *lock(&state.advertised) = Some(advertised(&self.url, &self.material));
        log_certificate(logger, "started", &self.material);
        let endpoint = self.endpoint.clone();
        relay.spawn(accept(
            self.endpoint.clone(),
            relay.clone(),
            logger.clone(),
            self.session_idle_timeout,
        ));
        let generate = certificate::generate;
        relay.spawn(check_certificate(
            self,
            relay.clone(),
            logger.clone(),
            generate,
        ));
        endpoint
    }

    /// Builds `material` into a server config, then switches the listener and discovery to it
    /// together. A replacement that fails is never presented or advertised.
    fn install(&mut self, state: &State, material: Material) -> Result<(), String> {
        let config = server_config(&material, &self.transport)?;
        let mut advertised_now = lock(&state.advertised);
        self.endpoint.set_server_config(Some(config));
        *advertised_now = Some(advertised(&self.url, &material));
        self.material = material;
        Ok(())
    }

    /// Installs a generated replacement once it passes [`certificate::check_generated`]. A
    /// replacement that fails is never presented or advertised.
    fn replace(
        &mut self,
        state: &State,
        material: Material,
        now: SystemTime,
        rotation: Duration,
    ) -> Result<(), String> {
        certificate::check_generated(&material, now, rotation)?;
        self.install(state, material)
    }

    /// Stops accepting new connections and advertises nothing. Live sessions keep running.
    fn withdraw(&self, state: &State) {
        let mut advertised_now = lock(&state.advertised);
        self.endpoint.set_server_config(None);
        *advertised_now = None;
    }
}

fn log_certificate(logger: &Logger, result: &'static str, material: &Material) {
    logger.emit(Event::WebTransport(log::EndpointEvent {
        result,
        certificate_sha256: material.hash.clone(),
        not_after: Some(log::timestamp(material.expires)),
        manual_action_required: material.hash.is_none() && result != "started",
    }));
}

/// Hands each connection attempt to its own task with a lease, or refuses it.
async fn accept(
    endpoint: quinn::Endpoint,
    relay: Arc<Relay>,
    logger: Logger,
    session_idle_timeout: Duration,
) {
    loop {
        let incoming = tokio::select! {
            biased;
            () = relay.shutdown.cancelled() => return,
            incoming = endpoint.accept() => incoming,
        };
        let Some(incoming) = incoming else {
            return;
        };
        let Some(lease) = relay.webtransport.leases.try_take() else {
            incoming.refuse();
            continue;
        };
        // Not dropped by the hard stop: the session closes itself with code 4. See `server::stop`.
        relay.track(connection(
            incoming,
            lease,
            relay.clone(),
            logger.clone(),
            session_idle_timeout,
        ));
    }
}

/// One connection: handshake, request, decision, then its session.
async fn connection(
    incoming: quinn::Incoming,
    lease: Lease,
    relay: Arc<Relay>,
    logger: Logger,
    session_idle_timeout: Duration,
) {
    let deadline = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let handshake = async {
        let connection = incoming.accept().ok()?.await.ok()?;
        Request::accept(connection).await.ok()
    };
    let request = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => None,
        request = tokio::time::timeout(deadline, handshake) => request.ok().flatten(),
    };
    let Some(request) = request else {
        return;
    };
    let slot = match decide(&request, &relay) {
        Ok(slot) => slot,
        Err(status) => {
            // The answer waits for delivery; the drain deadline bounds a client that never reads.
            let _ = tokio::time::timeout(DRAIN, request.reject(status)).await;
            return;
        }
    };
    let accepted = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => None,
        session = tokio::time::timeout(DRAIN, request.ok()) => session.ok().and_then(Result::ok),
    };
    if let Some(session) = accepted {
        run_session(session, &relay, &logger, session_idle_timeout).await;
    }
    drop(slot);
    drop(lease);
}

/// The route, then exactly one allowed Origin, then readiness and the session cap.
fn decide(request: &Request, relay: &Relay) -> Result<SessionSlot, StatusCode> {
    if request.raw_path.as_deref() != Some(WEBTRANSPORT_PATH) {
        return Err(StatusCode::FORBIDDEN);
    }
    if allowed_origin(&request.headers, &relay.policy).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    if !relay.ready() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    relay
        .webtransport
        .take_session()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)
}

/// Why a session's loop ended.
enum Ending {
    /// The relay closes the session with this code once its streams have ended.
    Close(u32, &'static [u8]),
    Idle,
    /// The session is already gone.
    Gone,
}

/// Accepts the session's streams until it ends, then closes it once its streams have, and returns
/// once the library's close task has let go of the connection.
async fn run_session(
    session: Session,
    relay: &Arc<Relay>,
    logger: &Logger,
    idle_timeout: Duration,
) {
    let streams = TaskTracker::new();
    // Closing enables wait() to observe an empty tracker. It still accepts new tasks.
    streams.close();
    let authenticated = CancellationToken::new();
    let unauthenticated = expires_unless(&authenticated, AUTH_DEADLINE);
    let idle = session_idle(&authenticated, &streams, idle_timeout);
    tokio::pin!(unauthenticated, idle);
    let ending = loop {
        tokio::select! {
            biased;
            () = relay.shutdown.cancelled() => break Ending::Close(4, b"shutdown"),
            () = &mut unauthenticated => break Ending::Close(3, b"authentication-timeout"),
            // A queued bidirectional stream can claim the session at the idle boundary.
            accepted = session.accept_bi() => {
                let Ok((send, recv)) = accepted else { break Ending::Gone };
                let started = spawn_stream(Wt::new(send, recv), relay, logger, &streams, &authenticated);
                if started {
                    idle.set(session_idle(&authenticated, &streams, idle_timeout));
                    continue;
                }
                // A refused stream does not postpone expiry, even if more are queued.
                if idle.as_mut().now_or_never().is_some() {
                    break Ending::Idle;
                }
            }
            () = &mut idle => break Ending::Idle,
            accepted = session.accept_uni() => {
                let Ok(mut recv) = accepted else { break Ending::Gone };
                let _ = recv.stop(3);
            }
            datagram = session.read_datagram() => match datagram {
                // Datagrams are discarded. One naming another session is no reason to stop
                // accepting streams: the library reports it as an error on a live connection.
                Ok(_) | Err(SessionError::WebTransportError(WebTransportError::UnknownSession)) => {}
                Err(_) => break Ending::Gone,
            },
        }
    };
    // An unauthenticated session's streams hold nothing worth delivering: close first, so they end
    // at once. On shutdown each stream resets with 4 before the session closes.
    if let Ending::Close(3, reason) = ending {
        session.close(3, reason);
    }
    streams.wait().await;
    match ending {
        Ending::Close(code, reason) => session.close(code, reason),
        Ending::Idle => {
            logger.emit(Event::SessionIdle);
            session.close(2, b"session-idle");
        }
        Ending::Gone => {}
    }
    // The library's close task delivers the capsule, then closes the connection. It bounds its own
    // wait, and the connection is the session's, so the slot and lease are held until it is done.
    session.closed().await;
}

/// Completes after `deadline` unless `done` is cancelled first; once it is, never.
async fn expires_unless(done: &CancellationToken, deadline: Duration) {
    tokio::select! {
        biased;
        () = done.cancelled() => std::future::pending().await,
        () = tokio::time::sleep(deadline) => {}
    }
}

/// Waits for authentication and the last stream's cleanup, then gives the client time to reuse
/// the session. The accept loop replaces this future when it starts another stream.
async fn session_idle(authenticated: &CancellationToken, streams: &TaskTracker, timeout: Duration) {
    authenticated.cancelled().await;
    streams.wait().await;
    tokio::time::sleep(timeout).await;
}

/// Starts one stream's task with a global admission, or resets it with code 3 when every
/// admission is taken.
fn spawn_stream(
    mut wt: Wt,
    relay: &Arc<Relay>,
    logger: &Logger,
    streams: &TaskTracker,
    authenticated: &CancellationToken,
) -> bool {
    let id = relay.next_id();
    let Ok(reservation) = relay.admissions.reserve() else {
        wt.refuse_on_arrival();
        logger.emit(Event::Denied(log::Denied {
            id,
            sub: None,
            destination: None,
            carrier: log::Carrier::WebTransport,
            reason: crate::error::TcpErrorCode::Limit.as_str(),
            duration_ms: 0,
        }));
        return false;
    };
    let (relay_task, logger, authenticated) =
        (relay.clone(), logger.clone(), authenticated.clone());
    relay.spawn(streams.track_future(async move {
        let authenticated = move || authenticated.cancel();
        wt_stream::serve(wt, &relay_task, &logger, reservation, id, authenticated).await;
    }));
    true
}

/// Checks the wall clock against the certificate every minute, and at a generated certificate's
/// rotation time. A generated certificate is replaced at its rotation time, after a clock
/// rollback, or within an hour of expiry. An operator certificate stops being served at expiry.
/// A failed rotation leaves the rotation due; the next attempt waits [`ROTATION_RETRY`].
async fn check_certificate(
    mut listener: Listener,
    relay: Arc<Relay>,
    logger: Logger,
    generate: impl Fn(SystemTime) -> Result<Material, String>,
) {
    let mut last = SystemTime::now();
    let mut warned = false;
    loop {
        let wait = next_check(&listener, SystemTime::now());
        tokio::select! {
            biased;
            () = relay.shutdown.cancelled() => return,
            () = tokio::time::sleep(wait) => {}
        }
        let now = SystemTime::now();
        let backwards = now < last;
        last = now;
        let Some(rotation) = listener.rotation else {
            if !operator_check(&listener, &relay, &logger, now, &mut warned) {
                return;
            }
            continue;
        };
        if !backwards && !rotation_due(&listener.material, rotation, now) {
            continue;
        }
        let replaced = generate(now)
            .and_then(|material| listener.replace(&relay.webtransport, material, now, rotation));
        if replaced.is_ok() {
            log_certificate(&logger, "rotated", &listener.material);
            continue;
        }
        log_certificate(&logger, "rotation-failed", &listener.material);
        tokio::select! {
            biased;
            () = relay.shutdown.cancelled() => return,
            () = tokio::time::sleep(ROTATION_RETRY) => {}
        }
    }
}

/// An operator certificate: warns once a week before expiry, and withdraws the endpoint at expiry.
/// Returns false once withdrawn: a new certificate needs new files and a restart.
fn operator_check(
    listener: &Listener,
    relay: &Relay,
    logger: &Logger,
    now: SystemTime,
    warned: &mut bool,
) -> bool {
    let material = &listener.material;
    if now < material.starts || now >= material.expires {
        listener.withdraw(&relay.webtransport);
        log_certificate(logger, "certificate-expired", material);
        return false;
    }
    if !*warned && now + EXPIRY_WARNING >= material.expires {
        *warned = true;
        log_certificate(logger, "certificate-soon-expiring", material);
    }
    true
}

fn rotation_due(material: &Material, rotation: Duration, now: SystemTime) -> bool {
    now >= material.starts + rotation || !material.current(now)
}

/// The next wall-clock check: at most a minute away, sooner when a generated certificate's rotation
/// time comes first.
fn next_check(listener: &Listener, now: SystemTime) -> Duration {
    let Some(rotation) = listener.rotation else {
        return CHECK_INTERVAL;
    };
    let due = listener.material.starts + rotation;
    due.duration_since(now)
        .unwrap_or(Duration::ZERO)
        .min(CHECK_INTERVAL)
}

#[cfg(test)]
#[path = "endpoint_tests.rs"]
mod session_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_is_due_at_its_time_or_near_expiry() {
        let now = SystemTime::now();
        let material = certificate::generate(now).unwrap();
        let week = Duration::from_secs(7 * 86_400);
        assert!(!rotation_due(&material, week, now));
        assert!(rotation_due(&material, week, now + week));
        assert!(rotation_due(&material, week, now - Duration::from_secs(1)));
        // A rotation period longer than the guard allows still replaces the certificate an hour
        // before it expires.
        let thirteen_days = Duration::from_secs(13 * 86_400);
        let near_expiry = material.expires - EXPIRY_GUARD;
        assert!(rotation_due(&material, thirteen_days, near_expiry));
        assert!(!rotation_due(
            &material,
            thirteen_days,
            near_expiry - Duration::from_secs(1)
        ));
    }

    #[test]
    fn discovery_never_advertises_a_pin_inside_its_expiry_guard() {
        let now = SystemTime::now();
        let material = certificate::generate(now).unwrap();
        let state = State::default();
        assert_eq!(state.discovery(), Value::Null);
        *lock(&state.advertised) = Some(advertised("https://127.0.0.1:1/v1/tcp/wt", &material));
        let value = state.discovery();
        assert_eq!(value["url"], "https://127.0.0.1:1/v1/tcp/wt");
        assert_eq!(value["certificateHashes"][0]["algorithm"], "sha-256");
        assert_eq!(
            value["certificateHashes"][0]["value"],
            material.hash.clone().unwrap()
        );
        assert_eq!(value["certificateHashes"].as_array().unwrap().len(), 1);
        lock(&state.advertised).as_mut().unwrap().material_window = (now, now + EXPIRY_GUARD);
        assert_eq!(state.discovery(), Value::Null);
    }

    #[test]
    fn sessions_are_capped() {
        let state = Arc::new(State::default());
        let slots: Vec<_> = (0..MAX_SESSIONS)
            .map(|_| state.take_session().unwrap())
            .collect();
        assert!(state.take_session().is_none());
        assert_eq!(state.active_sessions(), MAX_SESSIONS);
        drop(slots);
        assert_eq!(state.active_sessions(), 0);
        assert!(state.take_session().is_some());
    }

    #[test]
    fn derived_urls_bracket_ipv6() {
        assert_eq!(
            derived_url("127.0.0.1:4433".parse().unwrap()),
            "https://127.0.0.1:4433/v1/tcp/wt"
        );
        assert_eq!(
            derived_url("[::1]:4433".parse().unwrap()),
            "https://[::1]:4433/v1/tcp/wt"
        );
    }
}
