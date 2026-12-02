//! Listeners, health, readiness, diagnostics and shutdown.
//!
//! Every accepted connection on the relay listener holds one [`Lease`] from accept until its
//! socket closes. When the budget is full the connection is closed at once, before any
//! allocation. A header deadline bounds how long a peer can hold a lease without a request.

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use serde_json::json;
use tokio::net::{TcpListener, TcpStream};

use crate::admission::{Admissions, Leases};
use crate::config::ServeConfig;
use crate::log::{Endpoint, Event, Logger};
use crate::policy::Policy;
use crate::resolver::SystemResolver;
use crate::token;

/// Relay-listener leases beyond `maxConnections`: room for health checks and refused upgrades
/// while every stream slot is in use.
pub const SPARE_LEASES: usize = 8;
/// Concurrent diagnostics connections. The listener is loopback-only and operator-owned.
pub const DIAGNOSTICS_LEASES: usize = 4;
/// The largest request head the relay listener reads.
pub const MAX_HEAD_BYTES: usize = 16 * 1024;
/// How long shutdown waits for in-flight connections.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
const DEV_TOKEN_SECONDS: i64 = 3600;
const ACCEPT_BACKOFF: Duration = Duration::from_millis(50);

/// State shared by every listener.
pub struct Relay {
    pub policy: Policy,
    pub admissions: Admissions,
    pub leases: Leases,
    pub resolver: SystemResolver,
    pub listen: SocketAddr,
    revoked: AtomicBool,
}

impl Relay {
    pub fn ready(&self) -> bool {
        !self.revoked.load(Ordering::Acquire)
    }

    /// The conformance contract's `GET /diagnostics` shape. `activeStreams` and `activeLeases` are
    /// read by gates A2/A3 and groups 1 and 4; `ready` by the launcher. This build has no
    /// WebTransport sessions and no relayed flows yet.
    fn diagnostics(&self) -> serde_json::Value {
        json!({
            "ready": self.ready(),
            "activeStreams": self.admissions.counts().active,
            "activeSessions": null,
            "activeLeases": self.leases.counts().active,
            "flows": [],
        })
    }
}

/// Runs the relay until `shutdown` resolves, then closes listeners and waits up to
/// [`SHUTDOWN_GRACE`] for open connections.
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
        listen,
        revoked: AtomicBool::new(false),
    });
    logger.emit(Event::Ready {
        listen: listen.into(),
        diagnostics: diagnostics_address.map(Endpoint::from),
    });
    if config.dev {
        print_dev_token(&relay.policy);
    }
    let graceful = GracefulShutdown::new();
    let diagnostics_leases = Leases::new(DIAGNOSTICS_LEASES);
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            accepted = listener.accept() => {
                serve(accepted, &relay.leases, &relay, &graceful, Route::Relay).await;
            }
            accepted = accept(diagnostics.as_ref()) => {
                serve(accepted, &diagnostics_leases, &relay, &graceful, Route::Diagnostics).await;
            }
        }
    }
    relay.revoked.store(true, Ordering::Release);
    drop(listener);
    drop(diagnostics);
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, graceful.shutdown()).await;
    logger.emit(Event::Stopped);
    Ok(())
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
    graceful: &GracefulShutdown,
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
    let relay = relay.clone();
    let header_timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let service = service_fn(move |request| {
        let relay = relay.clone();
        async move { Ok::<_, std::convert::Infallible>(respond(&relay, route, &request)) }
    });
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(header_timeout)
        .keep_alive(false)
        .max_buf_size(MAX_HEAD_BYTES)
        .serve_connection(TokioIo::new(stream), service);
    let connection = graceful.watch(connection);
    tokio::spawn(async move {
        let _ = connection.await;
        drop(lease);
    });
}

fn respond(relay: &Relay, route: Route, request: &Request<Incoming>) -> Response<Full<Bytes>> {
    // Match the raw origin-form target exactly, as the TypeScript server compared `request.url`.
    let uri = request.uri();
    let target = if uri.scheme().is_none() {
        uri.path_and_query().map(|value| value.as_str())
    } else {
        None
    };
    match (route, target) {
        (Route::Relay, Some("/healthz")) => json_response(StatusCode::OK, &json!({ "ok": true })),
        (Route::Relay, Some("/readyz")) => readiness(relay),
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
    let mut response = Response::new(Full::new(Bytes::from(value.to_string())));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        "application/json".parse().expect("static header"),
    );
    headers.insert("cache-control", "no-store".parse().expect("static header"));
    response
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
