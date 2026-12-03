//! Listeners, health, readiness, diagnostics and shutdown.
//!
//! Every accepted connection on the relay listener holds one [`Lease`] from accept until its
//! socket closes. When the budget is full the connection is closed at once, before any
//! allocation. A header deadline bounds how long a peer can hold a lease without a request.

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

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
use crate::config::{DEV_TOKEN_SECONDS, ServeConfig};
use crate::log::{Endpoint, Event, Logger};
use crate::policy::Policy;
use crate::resolver::SystemResolver;

/// Relay-listener leases beyond `maxConnections`: room for health checks and refused upgrades
/// while every stream slot is in use.
pub const SPARE_LEASES: usize = 8;
/// Concurrent diagnostics connections. The listener is loopback-only and operator-owned.
pub const DIAGNOSTICS_LEASES: usize = 4;
/// The largest request head the relay listener reads.
pub const MAX_HEAD_BYTES: usize = 16 * 1024;
/// How long shutdown waits for in-flight connections.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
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
    if let Some(minted) = &config.dev_token {
        eprintln!(
            "Development token, expires in {DEV_TOKEN_SECONDS} seconds. Do not copy into logs or guest state.\n{minted}"
        );
    }
    let graceful = GracefulShutdown::new();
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
        serve(accepted, leases, &relay, &graceful, route).await;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::{pending, ready};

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
        // A turn that prefers diagnostics still serves the relay listener when only it is ready.
        let mut shutdown = pending::<()>();
        let next = turns.next(&mut shutdown, ready(1), pending()).await;
        assert_eq!(next, Some((Route::Relay, 1)));
    }
}
