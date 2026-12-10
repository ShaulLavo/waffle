//! Listeners, routes, health, readiness, diagnostics and shutdown.
//!
//! Every accepted connection on the relay listener holds one [`Lease`] from accept until its
//! socket closes, including after a WebSocket upgrade. When the budget is full the connection is
//! closed at once, before any allocation. A header deadline bounds how long a peer can hold a lease
//! without a request. The relay reads the head itself ([`crate::head`]), so a partial head holds
//! only its bytes, then Hyper parses and serves it.
//!
//! With `tcp.webtransport`, a QUIC endpoint runs beside the listener; see
//! [`crate::webtransport::endpoint`]. Its connections hold leases from their own pool.
//!
//! Every connection and stream runs as a tracked task. Shutdown stops accepting, asks each task to
//! finish (WebSocket streams close with 4004, WebTransport streams reset with 4 and their sessions
//! close with 4), waits up to [`SHUTDOWN_GRACE`], then stops the rest.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::UPGRADE;
use hyper::rt::{Sleep, Timer};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use crate::admission::{Admissions, Lease, Leases};
use crate::config::{DEV_TOKEN_SECONDS, ServeConfig};
use crate::dns;
use crate::flows::Flows;
use crate::head;
use crate::issuer;
use crate::log::{Budget, Endpoint, Event, LOG_QUEUE, Logger};
use crate::policy::{self, Policy};
use crate::protocol::{
    DNS_PATH, DRAIN, MAX_DATA_BYTES, MAX_OPEN_BYTES, SESSION_PATH, TCP_PATH, TOKEN_PATH,
};
use crate::resolver::SystemResolver;
use crate::udp::{self, UDP_PATH};
use crate::websocket::{self, Route as WsRoute};
use crate::webtransport::{self, endpoint};

/// Relay-listener leases beyond `maxConnections`: room for health checks and refused upgrades
/// while every stream slot is in use.
pub const SPARE_LEASES: usize = 8;
/// Concurrent diagnostics connections. The listener is loopback-only and operator-owned.
pub const DIAGNOSTICS_LEASES: usize = 4;
/// The largest request head the relay listener reads.
pub const MAX_HEAD_BYTES: usize = 16 * 1024;
/// How long shutdown waits for in-flight connections and streams.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
/// The largest DNS response a lookup holds (a TCP answer).
pub const DNS_LOOKUP_BYTES: u64 = 65_535;
/// The largest log event: a 128-character subject, a 253-character name and fixed fields.
pub const LOG_EVENT_BYTES: u64 = 1024;
const ACCEPT_BACKOFF: Duration = Duration::from_millis(50);

/// State shared by every listener and stream task.
pub struct Relay {
    pub policy: Policy,
    pub admissions: Admissions,
    pub leases: Leases,
    pub resolver: SystemResolver,
    pub flows: Arc<Flows>,
    /// Live UDP associations and their summed datagram tally.
    pub udp: udp::Totals,
    /// The WebTransport carrier's leases, sessions and discovery. Empty without the carrier.
    pub webtransport: Arc<endpoint::State>,
    pub listen: SocketAddr,
    /// Cancelled at shutdown: tasks finish their own close.
    pub shutdown: CancellationToken,
    /// Cancelled when the shutdown grace ends: tasks started with [`Relay::spawn`] stop at once.
    hard_stop: CancellationToken,
    tasks: TaskTracker,
    revoked: AtomicBool,
    next_id: AtomicU64,
    epoch: Instant,
}

impl Relay {
    pub fn ready(&self) -> bool {
        !self.revoked.load(Ordering::Acquire)
    }

    pub fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Monotonic milliseconds for the per-minute admission window.
    pub fn monotonic_ms(&self) -> u64 {
        self.epoch.elapsed().as_millis() as u64
    }

    /// Runs `task` as a tracked task that ends early when the shutdown grace runs out.
    pub fn spawn<F>(&self, task: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let hard_stop = self.hard_stop.clone();
        self.tasks.spawn(async move {
            tokio::select! {
                () = hard_stop.cancelled() => {}
                () = task => {}
            }
        });
    }

    /// Runs `task` as a tracked task that the hard stop does not drop. The task ends on its own,
    /// within a bound of its own, once shutdown starts.
    pub fn track<F>(&self, task: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.tasks.spawn(task);
    }

    /// The conformance contract's `GET /diagnostics` shape. `activeStreams`, `activeSessions` and
    /// `activeLeases` (both carriers' pools) are read by gates A2/A3 and groups 1 and 4, `flows` by
    /// group 6, `ready` by the launcher, and `udp` (live associations and the datagram tally) by
    /// the UDP rows.
    fn diagnostics(&self) -> serde_json::Value {
        let leases = self.leases.counts().active + self.webtransport.leases.counts().active;
        json!({
            "ready": self.ready(),
            "activeStreams": self.admissions.counts().active,
            "activeSessions": self.webtransport.active_sessions(),
            "activeLeases": leases,
            "flows": self.flows.snapshot(),
            "udp": self.udp.snapshot(),
        })
    }
}

#[cfg(test)]
impl Relay {
    /// A relay for unit tests: `policy`, no listeners, and a resolver that is never asked.
    pub fn for_tests(policy: Policy) -> Relay {
        let unused = SocketAddr::from(([127, 0, 0, 1], 9));
        Relay {
            admissions: Admissions::new(&policy.limits),
            leases: Leases::new(policy.limits.max_connections as usize + SPARE_LEASES),
            policy,
            resolver: SystemResolver::with(vec![unused], crate::resolver::Retry::DEFAULT),
            flows: Arc::default(),
            udp: udp::Totals::default(),
            webtransport: Arc::default(),
            listen: unused,
            shutdown: CancellationToken::new(),
            hard_stop: CancellationToken::new(),
            tasks: TaskTracker::new(),
            revoked: AtomicBool::new(false),
            next_id: AtomicU64::new(0),
            epoch: Instant::now(),
        }
    }
}

/// Runs the relay until `shutdown` resolves, then closes listeners and waits up to
/// [`SHUTDOWN_GRACE`] for open connections and streams.
pub async fn run<S>(config: ServeConfig, logger: &Logger, shutdown: S) -> Result<(), String>
where
    S: Future<Output = ()>,
{
    let resolver = SystemResolver::new(&config.nameservers)?;
    let quic = config
        .webtransport
        .as_ref()
        .map(|webtransport| endpoint::bind(webtransport, config.policy.limits.window_bytes))
        .transpose()?;
    let listener = bind(config.listen).await?;
    let diagnostics = match config.diagnostics {
        Some(address) => Some(bind(address).await?),
        None => None,
    };
    let listen = listener.local_addr().map_err(|error| error.to_string())?;
    let diagnostics_address = diagnostics
        .as_ref()
        .map(|listener| listener.local_addr().map_err(|error| error.to_string()))
        .transpose()?;
    let capacity = config.policy.limits.max_connections as usize + SPARE_LEASES;
    let relay = Arc::new(Relay {
        admissions: Admissions::new(&config.policy.limits),
        leases: Leases::new(capacity),
        policy: config.policy,
        resolver,
        flows: Arc::default(),
        udp: udp::Totals::default(),
        webtransport: Arc::default(),
        listen,
        shutdown: CancellationToken::new(),
        hard_stop: CancellationToken::new(),
        tasks: TaskTracker::new(),
        revoked: AtomicBool::new(false),
        next_id: AtomicU64::new(0),
        epoch: Instant::now(),
    });
    logger.emit(Event::Ready {
        listen: listen.into(),
        diagnostics: diagnostics_address.map(Endpoint::from),
        webtransport: quic.as_ref().map(|listener| listener.address.into()),
    });
    let session_idle_timeout_ms = config
        .webtransport
        .as_ref()
        .map(|config| config.session_idle_timeout_ms);
    logger.emit(Event::Budget(budget(
        &relay.policy,
        session_idle_timeout_ms,
    )));
    let quic = quic.map(|listener| listener.start(&relay, logger));
    if let Some(minted) = &config.dev_token {
        eprintln!(
            "Development token, expires in {DEV_TOKEN_SECONDS} seconds. Do not copy into logs or guest state.\n{minted}"
        );
    }
    let diagnostics_leases = Leases::new(DIAGNOSTICS_LEASES);
    tokio::pin!(shutdown);
    let mut turns = Turns::default();
    loop {
        let next = turns.next(
            &mut shutdown,
            listener.accept(),
            accept(diagnostics.as_ref()),
        );
        let Some((route, accepted)) = next.await else {
            break;
        };
        let leases = match route {
            Route::Relay => &relay.leases,
            Route::Diagnostics => &diagnostics_leases,
        };
        serve(accepted, leases, &relay, logger, route).await;
    }
    relay.revoked.store(true, Ordering::Release);
    drop(listener);
    drop(diagnostics);
    stop(&relay, quic, SHUTDOWN_GRACE).await;
    logger.emit(Event::Stopped);
    Ok(())
}

/// Starts shutdown, waits `grace` for every task, then stops the rest. The hard stop drops stream
/// tasks; WebTransport sessions are not dropped but close with code 4, holding their slots and
/// leases while the close reaches the peer (see [`Relay::track`]). The server waits up to the drain
/// for those closes. A close still unsettled then (a peer three round trips away can take longer)
/// is finished by the endpoint's close, which carries the same code 4.
pub async fn stop(
    relay: &Relay,
    quic: Option<web_transport_quinn::quinn::Endpoint>,
    grace: Duration,
) {
    relay.shutdown.cancel();
    relay.tasks.close();
    if tokio::time::timeout(grace, relay.tasks.wait())
        .await
        .is_err()
    {
        relay.hard_stop.cancel();
        let _ = tokio::time::timeout(DRAIN, relay.tasks.wait()).await;
    }
    let Some(quic) = quic else {
        return;
    };
    let shutdown = web_transport_quinn::proto::error_to_http3(SHUTDOWN_CODE);
    let shutdown = web_transport_quinn::quinn::VarInt::from_u64(shutdown).expect("a QUIC varint");
    quic.close(shutdown, b"shutdown");
    let _ = tokio::time::timeout(DRAIN, quic.wait_idle()).await;
}

/// The WebTransport session close code for shutdown, sent by the endpoint as an HTTP/3 code.
const SHUTDOWN_CODE: u32 = 4;

/// The application's worst case, from the configured caps and the libraries' configured limits.
///
/// - A relay connection (one lease) holds at most its request head, the WebSocket decoder's inbound
///   buffers ([`WsRoute::inbound_bytes`]), the WebSocket write buffer and one reply, for the route
///   with the larger message cap (`/v1/udp`).
/// - An admitted stream adds its upload store (one receive window), one target read and one
///   outbound frame. A UDP association takes the same slot and adds
///   [`udp::ASSOCIATION_BYTES`]: its to-client queue (the frame being written included), socket
///   read buffer and lease table. The outbound message held through an admission is the decoder's
///   last message, inside the lease's inbound share. A slot is charged the larger of the two.
/// - Each opening stream, and each UDP association admitting a new peer (one admission at a
///   time), runs at most [`policy::LOOKUPS_PER_OPEN`] DNS lookups: A and AAAA for each candidate
///   name of a pinned open.
/// - A `/v1/dns` request holds its lease, its head, a body of at most
///   [`dns::MAX_MESSAGE_BYTES`] and the rebuilt reply, and runs one lookup. Every relay lease
///   (not the diagnostics ones) can hold one, so a lease holds the larger of the WebSocket and DNS
///   figures.
/// - A WebTransport connection (one QUIC lease) holds its share of quinn's incoming queue, its
///   handshake and CONNECT request, the connection receive window (which also bounds what streams
///   opened before authentication can hold), the send window and both datagram buffers. A
///   WebTransport stream adds its fixed read buffer.
pub fn budget(policy: &Policy, session_idle_timeout_ms: Option<u32>) -> Budget {
    let webtransport = session_idle_timeout_ms.is_some();
    let window = policy.limits.window_bytes;
    let streams = u64::from(policy.limits.max_connections);
    let leases = streams + (SPARE_LEASES + DIAGNOSTICS_LEASES) as u64;
    let websocket_bytes = |route: WsRoute| {
        (MAX_HEAD_BYTES + route.inbound_bytes() + route.write_buffer_bytes() + MAX_OPEN_BYTES)
            as u64
    };
    let websocket_bytes = websocket_bytes(WsRoute::Tcp).max(websocket_bytes(WsRoute::Udp));
    let dns_request_bytes = (MAX_HEAD_BYTES + dns::MAX_MESSAGE_BYTES) as u64 + DNS_LOOKUP_BYTES;
    let pre_auth_bytes = websocket_bytes.max(dns_request_bytes);
    let relay_leases = streams + SPARE_LEASES as u64;
    let frame = (MAX_DATA_BYTES + webtransport::stream::DATA_PREFIX_BYTES) as u64;
    let read_buffer = match webtransport {
        true => webtransport::stream::READ_BUFFER_BYTES as u64,
        false => 0,
    };
    let stream_bytes =
        (u64::from(window) + 2 * frame + read_buffer).max(udp::ASSOCIATION_BYTES as u64);
    let dns_lookups = policy::LOOKUPS_PER_OPEN * streams + relay_leases;
    let log_events = LOG_QUEUE as u64;
    let quic_leases = match webtransport {
        true => (endpoint::MAX_SESSIONS + endpoint::SPARE_LEASES) as u64,
        false => 0,
    };
    let quic_lease_bytes = 2 * endpoint::INCOMING_BUFFER_BYTES
        + endpoint::HANDSHAKE_BYTES
        + endpoint::connection_window(window)
        + endpoint::SEND_WINDOW
        + 2 * endpoint::DATAGRAM_BUFFER_BYTES as u64;
    Budget {
        leases,
        pre_auth_bytes,
        streams,
        stream_bytes,
        dns_lookups,
        dns_bytes: DNS_LOOKUP_BYTES,
        log_events,
        log_event_bytes: LOG_EVENT_BYTES,
        quic_leases,
        quic_lease_bytes,
        session_idle_timeout_ms,
        total_bytes: leases * pre_auth_bytes
            + streams * stream_bytes
            + dns_lookups * DNS_LOOKUP_BYTES
            + log_events * LOG_EVENT_BYTES
            + quic_leases * quic_lease_bytes,
    }
}

/// Connections the kernel queues before they are accepted, clamped by `net.core.somaxconn`. The
/// Rust standard library's 128 overflows in an open burst, and every dropped SYN costs its client a
/// one-second retransmit; Node listens with 511.
const LISTEN_BACKLOG: u32 = 1024;

async fn bind(address: SocketAddr) -> Result<TcpListener, String> {
    let failed = |error: std::io::Error| format!("cannot listen on {address}: {}", error.kind());
    let socket = match address {
        SocketAddr::V4(_) => TcpSocket::new_v4(),
        SocketAddr::V6(_) => TcpSocket::new_v6(),
    }
    .map_err(failed)?;
    socket.set_reuseaddr(true).map_err(failed)?;
    socket.bind(address).map_err(failed)?;
    socket.listen(LISTEN_BACKLOG).map_err(failed)
}

/// Accepts on an optional listener; a missing listener never yields.
async fn accept(listener: Option<&TcpListener>) -> std::io::Result<(TcpStream, SocketAddr)> {
    match listener {
        Some(listener) => listener.accept().await,
        None => std::future::pending().await,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Route {
    Relay,
    Diagnostics,
}

/// Picks the next accept. Shutdown always wins, even over an accept ready in the same poll, so no
/// connection is served once shutdown has started. Between the two listeners the first poll
/// alternates each turn, so an always-ready relay listener (for example one whose lease pool is
/// full, closing each socket at once) cannot starve diagnostics.
#[derive(Default)]
struct Turns {
    diagnostics_first: bool,
}

impl Turns {
    async fn next<S, R, D, T>(
        &mut self,
        shutdown: &mut S,
        relay: R,
        diagnostics: D,
    ) -> Option<(Route, T)>
    where
        S: Future<Output = ()> + Unpin,
        R: Future<Output = T>,
        D: Future<Output = T>,
    {
        let diagnostics_first = self.diagnostics_first;
        self.diagnostics_first = !diagnostics_first;
        let relay = async { (Route::Relay, relay.await) };
        let diagnostics = async { (Route::Diagnostics, diagnostics.await) };
        if diagnostics_first {
            return first_ready(shutdown, diagnostics, relay).await;
        }
        first_ready(shutdown, relay, diagnostics).await
    }
}

/// Shutdown, then `first`, then `second`, in that order of preference when several are ready.
async fn first_ready<S, A, B, T>(shutdown: &mut S, first: A, second: B) -> Option<T>
where
    S: Future<Output = ()> + Unpin,
    A: Future<Output = T>,
    B: Future<Output = T>,
{
    tokio::select! {
        biased;
        () = shutdown => None,
        value = first => Some(value),
        value = second => Some(value),
    }
}

/// Serves one HTTP/1.1 request per connection. Without a lease the socket is dropped (closed)
/// before anything is read. A failed accept (for example, out of file descriptors) pauses
/// accepting briefly instead of spinning.
async fn serve(
    accepted: std::io::Result<(TcpStream, SocketAddr)>,
    leases: &Leases,
    relay: &Arc<Relay>,
    logger: &Logger,
    route: Route,
) {
    let Ok((stream, _)) = accepted else {
        tokio::time::sleep(ACCEPT_BACKOFF).await;
        return;
    };
    let Some(lease) = leases.try_take() else {
        return;
    };
    let _ = stream.set_nodelay(true);
    let header_timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let deadline = tokio::time::Instant::now() + header_timeout;
    let (task_relay, logger) = (relay.clone(), logger.clone());
    relay.spawn(async move {
        let relay = task_relay;
        let mut stream = stream;
        let reading = tokio::time::timeout_at(deadline, head::read(&mut stream, MAX_HEAD_BYTES));
        let read = tokio::select! {
            read = reading => read,
            () = relay.shutdown.cancelled() => return,
        };
        // A missed deadline, a read error or a peer that closes first ends the connection without
        // a reply, as Hyper does.
        let Ok(Ok(Some(head))) = read else {
            return;
        };
        let io = head::Replay::new(head, stream);
        Box::pin(respond_once(io, deadline, relay, logger, route, lease)).await;
    });
}

/// Hands the connection and its buffered head to Hyper, which parses, refuses or routes it, and
/// returns the future that serves it. Boxed by the caller so a connection still reading its head
/// does not reserve Hyper's state.
///
/// Hyper keeps its header read timeout, and with it the rules main had: the timeout closes the
/// connection without a reply, Hyper checks it only while the head is incomplete, and a refusal
/// Hyper has decided is written in full. [`HeadTimer`] ends that timeout at `deadline`, the
/// instant set at accept, however late Hyper first polls.
fn respond_once<T>(
    io: T,
    deadline: tokio::time::Instant,
    relay: Arc<Relay>,
    logger: Logger,
    route: Route,
    lease: Lease,
) -> impl Future<Output = ()> + Send
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let lease = Arc::new(lease);
    let shutdown = relay.shutdown.clone();
    let header_timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let service = service_fn(move |request| {
        let (relay, logger, lease) = (relay.clone(), logger.clone(), lease.clone());
        async move {
            let response = respond(&relay, &logger, route, lease, request).await;
            Ok::<_, std::convert::Infallible>(response)
        }
    });
    let timer = HeadTimer {
        deadline: deadline.into_std(),
    };
    let connection = http1::Builder::new()
        .timer(timer)
        .header_read_timeout(header_timeout)
        .keep_alive(false)
        .max_buf_size(MAX_HEAD_BYTES)
        .serve_connection(TokioIo::new(io), service)
        .with_upgrades();
    async move {
        tokio::pin!(connection);
        tokio::select! {
            _ = connection.as_mut() => {}
            () = shutdown.cancelled() => {
                connection.as_mut().graceful_shutdown();
                let _ = connection.await;
            }
        }
    }
}

/// Hyper's timer for one connection: Tokio's, with no sleep running past the head deadline set at
/// accept. With keep-alive off, Hyper's HTTP/1 server sleeps only for its header read timeout,
/// which it starts at its first head poll as that poll's time plus the configured timeout. The
/// deadline is the accept time plus the same timeout, so it is never later and always wins.
#[derive(Clone, Copy)]
struct HeadTimer {
    deadline: Instant,
}

impl Timer for HeadTimer {
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Sleep>> {
        self.sleep_until(self.now() + duration)
    }

    fn sleep_until(&self, deadline: Instant) -> Pin<Box<dyn Sleep>> {
        TokioTimer::new().sleep_until(deadline.min(self.deadline))
    }

    fn now(&self) -> Instant {
        TokioTimer::new().now()
    }

    fn reset(&self, sleep: &mut Pin<Box<dyn Sleep>>, deadline: Instant) {
        TokioTimer::new().reset(sleep, deadline.min(self.deadline));
    }
}

async fn respond(
    relay: &Arc<Relay>,
    logger: &Logger,
    route: Route,
    lease: Arc<Lease>,
    request: Request<Incoming>,
) -> Response<Full<Bytes>> {
    // Match the raw origin-form target exactly, as the TypeScript server compared `request.url`.
    let uri = request.uri();
    let target = match uri.scheme() {
        None => uri.path_and_query().map(|value| value.as_str().to_owned()),
        Some(_) => None,
    };
    match (route, target.as_deref()) {
        (Route::Relay, Some("/healthz")) => json_response(StatusCode::OK, &json!({ "ok": true })),
        (Route::Relay, Some("/readyz")) => readiness(relay),
        (Route::Relay, Some(TCP_PATH)) if request.headers().contains_key(UPGRADE) => {
            websocket::upgrade(relay, logger, lease, WsRoute::Tcp, request)
        }
        (Route::Relay, Some(UDP_PATH)) if request.headers().contains_key(UPGRADE) => {
            websocket::upgrade(relay, logger, lease, WsRoute::Udp, request)
        }
        (Route::Relay, Some(path @ (TOKEN_PATH | SESSION_PATH))) => {
            let discovery = || relay.webtransport.discovery();
            issuer::respond(&relay.policy, request, path, &|| !relay.ready(), &discovery).await
        }
        (Route::Relay, Some(DNS_PATH)) => dns::respond(relay, request).await,
        (Route::Diagnostics, Some("/diagnostics")) if request.method() == Method::GET => {
            json_response(StatusCode::OK, &relay.diagnostics())
        }
        _ => empty(StatusCode::NOT_FOUND),
    }
}

fn readiness(relay: &Relay) -> Response<Full<Bytes>> {
    let ready = relay.ready();
    let status = if ready {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    json_response(status, &json!({ "ok": ready }))
}

fn json_response(status: StatusCode, value: &serde_json::Value) -> Response<Full<Bytes>> {
    issuer::json(status, value)
}

fn empty(status: StatusCode) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = status;
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::Limits;
    use std::future::{pending, ready};

    use futures_util::FutureExt;

    /// Hyper's stage for `io`, with a head deadline five seconds from now: the default header
    /// timeout, as if the connection had just been accepted. The stage is built before it returns.
    fn stage<T>(io: T) -> impl Future<Output = ()>
    where
        T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let limits = Limits::default();
        assert_eq!(limits.header_timeout_ms, 5000);
        let policy = Policy::new(&[7; 32], vec![], None, limits, vec![]).unwrap();
        let relay = Arc::new(Relay::for_tests(policy));
        let lease = relay.leases.try_take().unwrap();
        let (logger, _writer) = Logger::start(tokio::io::sink());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        respond_once(io, deadline, relay, logger, Route::Relay, lease)
    }

    /// Builds Hyper's stage with `head` already sent, advances the clock by `advance`, and only
    /// then polls the stage. Returns the virtual time from that first poll to the close, and the
    /// reply.
    async fn handed_over(head: &[u8], advance: Duration) -> (Duration, Vec<u8>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut client, server) = tokio::io::duplex(4096);
        client.write_all(head).await.unwrap();
        let stage = stage(server);
        tokio::time::advance(advance).await;
        let start = tokio::time::Instant::now();
        stage.await;
        let took = start.elapsed();
        let mut reply = Vec::new();
        client.read_to_end(&mut reply).await.unwrap();
        (took, reply)
    }

    #[tokio::test(start_paused = true)]
    async fn the_head_deadline_stays_the_instant_set_at_accept() {
        let partial = b"GET /healthz HTTP/1.1\r\nHost: a\r\n";
        // Hyper waits for the rest of the head until the original deadline, however late it
        // first polls, not for a fresh budget.
        let (took, reply) = handed_over(partial, Duration::from_secs(2)).await;
        assert_eq!((took, reply.as_slice()), (Duration::from_secs(3), &b""[..]));
        // A first poll past the deadline closes at once.
        let (took, reply) = handed_over(partial, Duration::from_secs(6)).await;
        assert_eq!((took, reply.as_slice()), (Duration::ZERO, &b""[..]));
        // A head Hyper already holds in full is still answered, as Hyper's timer allowed.
        let complete = b"GET /healthz HTTP/1.1\r\nHost: a\r\n\r\n";
        let (_, reply) = handed_over(complete, Duration::from_secs(6)).await;
        assert!(reply.starts_with(b"HTTP/1.1 200 OK\r\n"));
    }

    /// A refusal Hyper has decided is written in full, even when the client takes it only after
    /// the head deadline.
    #[tokio::test(start_paused = true)]
    async fn a_refusal_is_written_in_full_after_the_head_deadline() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // The pipe holds the malformed head but not the 400, so Hyper's write waits for the client.
        let head = b"GET / HTTP/1.1\r\nA B\r\n\r\n";
        let (mut client, server) = tokio::io::duplex(head.len());
        client.write_all(head).await.unwrap();
        let stage = tokio::spawn(stage(server));
        // The clock moves only once Hyper waits on the full pipe, and moves past the deadline.
        tokio::time::sleep(Duration::from_secs(6)).await;
        let mut reply = Vec::new();
        client.read_to_end(&mut reply).await.unwrap();
        stage.await.unwrap();
        let reply = String::from_utf8(reply).unwrap();
        assert!(reply.len() > head.len(), "{reply:?}");
        assert!(
            reply.starts_with("HTTP/1.1 400 Bad Request\r\n"),
            "{reply:?}"
        );
        assert!(reply.contains("\r\ncontent-length: 0\r\n"), "{reply:?}");
        assert!(reply.ends_with("\r\n\r\n"), "{reply:?}");
    }

    #[test]
    fn budget_sums_every_phase() {
        let policy = Policy::new(&[7; 32], vec![], None, Limits::default(), vec![]).unwrap();
        let budget = budget(&policy, Some(2000));
        assert_eq!(budget.session_idle_timeout_ms, Some(2000));
        assert_eq!(budget.leases, 64 + 12);
        assert_eq!(budget.dns_lookups, 4 * 64 + 72);
        assert_eq!(budget.quic_leases, 72);
        assert_eq!(
            budget.total_bytes,
            budget.leases * budget.pre_auth_bytes
                + budget.streams * budget.stream_bytes
                + budget.dns_lookups * budget.dns_bytes
                + budget.log_events * budget.log_event_bytes
                + budget.quic_leases * budget.quic_lease_bytes
        );
        assert_eq!(super::budget(&policy, None).quic_leases, 0);
    }

    /// The pre-auth charge covers a lease on either upgrade route, and the stream charge either a
    /// TCP stream or a UDP association.
    #[test]
    fn budget_covers_both_routes() {
        let limits = Limits {
            window_bytes: crate::policy::MIN_WINDOW_BYTES,
            ..Limits::default()
        };
        let policy = Policy::new(&[7; 32], vec![], None, limits, vec![]).unwrap();
        let budget = budget(&policy, None);
        for route in [WsRoute::Tcp, WsRoute::Udp] {
            let lease = MAX_HEAD_BYTES + route.inbound_bytes() + route.write_buffer_bytes();
            assert!(
                budget.pre_auth_bytes >= (lease + MAX_OPEN_BYTES) as u64,
                "{route:?}"
            );
        }
        assert!(WsRoute::Udp.inbound_bytes() > WsRoute::Tcp.inbound_bytes());
        assert!(budget.stream_bytes >= udp::ASSOCIATION_BYTES as u64);
    }

    /// An open burst larger than the standard library's backlog of 128 connects without anyone
    /// accepting. Nothing drains the queue, so a connect whose SYN was dropped never completes.
    #[tokio::test]
    async fn the_listener_queues_an_open_burst() {
        let listener = bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
        let address = listener.local_addr().unwrap();
        let connects = (0..300)
            .map(|_| tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(address)));
        let results = futures_util::future::join_all(connects).await;
        let connected = results
            .iter()
            .filter(|result| matches!(result, Ok(Ok(_))))
            .count();
        assert_eq!(connected, 300);
        drop(listener);
    }

    #[tokio::test]
    async fn shutdown_wins_over_ready_accepts() {
        let mut turns = Turns::default();
        for _ in 0..2 {
            let mut shutdown = ready(());
            let next = turns.next(&mut shutdown, ready(1), ready(2)).await;
            assert_eq!(next, None);
        }
    }

    #[tokio::test]
    async fn an_always_ready_relay_listener_does_not_starve_diagnostics() {
        let mut turns = Turns::default();
        let mut served = Vec::new();
        for _ in 0..4 {
            let mut shutdown = pending::<()>();
            served.push(turns.next(&mut shutdown, ready(1), ready(2)).await);
        }
        assert_eq!(
            served,
            [
                Some((Route::Relay, 1)),
                Some((Route::Diagnostics, 2)),
                Some((Route::Relay, 1)),
                Some((Route::Diagnostics, 2)),
            ]
        );
        // Turn five prefers the relay listener and still serves diagnostics when only they are
        // ready; turn six prefers diagnostics and still serves the relay listener.
        let mut shutdown = pending::<()>();
        let fifth = turns
            .next(&mut shutdown, pending(), ready(2))
            .now_or_never();
        assert_eq!(fifth, Some(Some((Route::Diagnostics, 2))));
        let sixth = turns
            .next(&mut shutdown, ready(1), pending())
            .now_or_never();
        assert_eq!(sixth, Some(Some((Route::Relay, 1))));
    }
}
