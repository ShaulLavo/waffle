//! Listeners, routes, health, readiness, diagnostics and shutdown.
//!
//! Every accepted connection on the relay listener holds one [`Lease`] from accept until its
//! socket closes, including after a WebSocket upgrade. When the budget is full the connection is
//! closed at once, before any allocation. A header deadline bounds how long a peer can hold a lease
//! without a request.
//!
//! Every connection and stream runs as a tracked task. Shutdown stops accepting, asks each task to
//! finish (streams close with 4004), waits up to [`SHUTDOWN_GRACE`], then stops the rest.

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::UPGRADE;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use crate::admission::{Admissions, Lease, Leases};
use crate::config::ServeConfig;
use crate::flows::Flows;
use crate::issuer;
use crate::log::{Budget, Endpoint, Event, LOG_QUEUE, Logger};
use crate::policy::Policy;
use crate::protocol::{MAX_DATA_BYTES, MAX_OPEN_BYTES, SESSION_PATH, TCP_PATH, TOKEN_PATH};
use crate::resolver::SystemResolver;
use crate::token;
use crate::websocket;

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
const DEV_TOKEN_SECONDS: i64 = 3600;
const ACCEPT_BACKOFF: Duration = Duration::from_millis(50);

/// State shared by every listener and stream task.
pub struct Relay {
    pub policy: Policy,
    pub admissions: Admissions,
    pub leases: Leases,
    pub resolver: SystemResolver,
    pub flows: Arc<Flows>,
    pub listen: SocketAddr,
    /// Cancelled at shutdown: tasks finish their own close.
    pub shutdown: CancellationToken,
    /// Cancelled when the shutdown grace ends: remaining tasks stop at once.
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

    /// The conformance contract's `GET /diagnostics` shape. `activeStreams` and `activeLeases` are
    /// read by gates A2/A3 and groups 1 and 4, `flows` by group 6, `ready` by the launcher. This
    /// build has no WebTransport sessions.
    fn diagnostics(&self) -> serde_json::Value {
        json!({
            "ready": self.ready(),
            "activeStreams": self.admissions.counts().active,
            "activeSessions": null,
            "activeLeases": self.leases.counts().active,
            "flows": self.flows.snapshot(),
        })
    }
}

/// Runs the relay until `shutdown` resolves, then closes listeners and waits up to
/// [`SHUTDOWN_GRACE`] for open connections and streams.
pub async fn run<S>(config: ServeConfig, logger: &Logger, shutdown: S) -> Result<(), String>
where
    S: Future<Output = ()>,
{
    if config.webtransport.is_some() {
        return Err(
            "the WebTransport carrier is not in this build yet; remove tcp.webtransport".into(),
        );
    }
    let resolver = SystemResolver::new(&config.nameservers)?;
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
    });
    logger.emit(Event::Budget(budget(&relay.policy)));
    if config.dev {
        print_dev_token(&relay.policy);
    }
    let diagnostics_leases = Leases::new(DIAGNOSTICS_LEASES);
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            accepted = listener.accept() => {
                serve(accepted, &relay.leases, &relay, logger, Route::Relay).await;
            }
            accepted = accept(diagnostics.as_ref()) => {
                serve(accepted, &diagnostics_leases, &relay, logger, Route::Diagnostics).await;
            }
        }
    }
    relay.revoked.store(true, Ordering::Release);
    drop(listener);
    drop(diagnostics);
    relay.shutdown.cancel();
    relay.tasks.close();
    if tokio::time::timeout(SHUTDOWN_GRACE, relay.tasks.wait())
        .await
        .is_err()
    {
        relay.hard_stop.cancel();
        relay.tasks.wait().await;
    }
    logger.emit(Event::Stopped);
    Ok(())
}

/// The application's worst case, from the configured caps and the libraries' configured limits.
///
/// - A relay connection (one lease) holds at most its request head, the WebSocket read buffer, one
///   incoming message, the WebSocket write buffer and one reply.
/// - An admitted stream adds its upload store (one receive window), one target read and one
///   outbound frame.
/// - Each opening stream runs at most two DNS lookups.
pub fn budget(policy: &Policy) -> Budget {
    let streams = u64::from(policy.limits.max_connections);
    let leases = streams + (SPARE_LEASES + DIAGNOSTICS_LEASES) as u64;
    let pre_auth_bytes = (MAX_HEAD_BYTES
        + websocket::READ_BUFFER_BYTES
        + websocket::MAX_MESSAGE_BYTES
        + websocket::WRITE_BUFFER_BYTES
        + MAX_OPEN_BYTES) as u64;
    let stream_bytes = u64::from(policy.limits.window_bytes) + 2 * (MAX_DATA_BYTES as u64 + 1);
    let dns_lookups = 2 * streams;
    let log_events = LOG_QUEUE as u64;
    Budget {
        leases,
        pre_auth_bytes,
        streams,
        stream_bytes,
        dns_lookups,
        dns_bytes: DNS_LOOKUP_BYTES,
        log_events,
        log_event_bytes: LOG_EVENT_BYTES,
        total_bytes: leases * pre_auth_bytes
            + streams * stream_bytes
            + dns_lookups * DNS_LOOKUP_BYTES
            + log_events * LOG_EVENT_BYTES,
    }
}

async fn bind(address: SocketAddr) -> Result<TcpListener, String> {
    TcpListener::bind(address)
        .await
        .map_err(|error| format!("cannot listen on {address}: {}", error.kind()))
}

/// Accepts on an optional listener; a missing listener never yields.
async fn accept(listener: Option<&TcpListener>) -> std::io::Result<(TcpStream, SocketAddr)> {
    match listener {
        Some(listener) => listener.accept().await,
        None => std::future::pending().await,
    }
}

#[derive(Clone, Copy)]
enum Route {
    Relay,
    Diagnostics,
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
    let lease = Arc::new(lease);
    let header_timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let (service_relay, service_logger) = (relay.clone(), logger.clone());
    let service = service_fn(move |request| {
        let (relay, logger, lease) = (service_relay.clone(), service_logger.clone(), lease.clone());
        async move {
            let response = respond(&relay, &logger, route, lease, request).await;
            Ok::<_, std::convert::Infallible>(response)
        }
    });
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(header_timeout)
        .keep_alive(false)
        .max_buf_size(MAX_HEAD_BYTES)
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades();
    let shutdown = relay.shutdown.clone();
    relay.spawn(async move {
        tokio::pin!(connection);
        tokio::select! {
            _ = connection.as_mut() => {}
            () = shutdown.cancelled() => {
                connection.as_mut().graceful_shutdown();
                let _ = connection.await;
            }
        }
    });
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
            websocket::upgrade(relay, logger, lease, request)
        }
        (Route::Relay, Some(path @ (TOKEN_PATH | SESSION_PATH))) => {
            issuer::respond(&relay.policy, request, path, &|| !relay.ready()).await
        }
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

/// Development mode prints one short-lived token for every configured destination to stderr,
/// never to the structured log.
fn print_dev_token(policy: &Policy) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default();
    let scope: Vec<_> = policy.destinations.keys().collect();
    let claims = json!({
        "exp": now + DEV_TOKEN_SECONDS,
        "sub": "local-development",
        "dst": scope,
    });
    let Ok(minted) = token::mint(&policy.key, &claims, now) else {
        return;
    };
    eprintln!(
        "Development token, expires in {DEV_TOKEN_SECONDS} seconds. Do not copy into logs or guest state.\n{minted}"
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::Limits;

    #[test]
    fn budget_sums_every_phase() {
        let policy = Policy::new(&[7; 32], vec![], None, Limits::default(), vec![]).unwrap();
        let budget = budget(&policy);
        assert_eq!(budget.leases, 64 + 12);
        assert_eq!(budget.dns_lookups, 128);
        assert_eq!(
            budget.total_bytes,
            budget.leases * budget.pre_auth_bytes
                + budget.streams * budget.stream_bytes
                + budget.dns_lookups * budget.dns_bytes
                + budget.log_events * budget.log_event_bytes
        );
    }
}
