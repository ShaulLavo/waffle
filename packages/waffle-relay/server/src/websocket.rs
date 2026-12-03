//! The WebSocket carrier: `GET /v1/tcp` upgrades to one WebSocket per TCP stream.
//!
//! One task owns one WebSocket and, once open, one target socket. It moves through three phases:
//!
//! 1. **Header.** The first message must be the open header, within `headerTimeoutMs`.
//! 2. **Opening.** The effective policy admits the open and the target is dialled, within
//!    `connectTimeoutMs`. Any message from the client in this phase is a protocol error.
//! 3. **Open.** [`Pump`] relays bytes under the credit ledger until graceful close or a reset.
//!
//! Every exit path ends in exactly one terminal log event: a `denied` event when the open was
//! refused with a reply, otherwise one `close` event. Once the target is dialled, the stream's
//! global and subject admissions are held until its carrier has closed: the close handshake
//! settles, or the drain deadline ends it and the socket is dropped. They are released once, by
//! dropping them after the socket. The connection's lease is held until its socket is gone.
//!
//! Bounds: the target is read only with send credit, into one buffer of at most 64 KiB; at most one
//! outbound frame is in the carrier's write path, and the next is queued only after it flushed;
//! the upload store holds at most the server's receive window, enforced on receipt.

use std::future::{Future, poll_fn};
use std::io::{self, IoSlice};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::task::{Context, Poll, ready};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{Sink, SinkExt, Stream, StreamExt};
use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::upgrade::Upgraded;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use socket2::{SockRef, TcpKeepalive};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::time::Sleep;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_util::sync::WaitForCancellationFutureOwned;

use crate::admission::{Lease, StreamAdmission};
use crate::destination::Target;
use crate::error::TcpErrorCode;
use crate::flows::FlowCounters;
use crate::issuer::allowed_origin;
use crate::log::{Carrier, Denied, Event, Logger, StreamEvent};
use crate::policy::{self, Authorized, OpenRequest};
use crate::protocol::{
    self, DRAIN, FIN_FRAME, FlowState, Frame, MAX_DATA_BYTES, MAX_OPEN_BYTES, OpenHeader,
};
use crate::server::Relay;

/// The carrier's socket read size. Incoming messages accumulate up to [`MAX_MESSAGE_BYTES`].
pub const READ_BUFFER_BYTES: usize = 16 * 1024;
/// One DATA message: the type byte and 64 KiB of payload.
pub const MAX_MESSAGE_BYTES: usize = MAX_DATA_BYTES + 1;
/// A WebSocket frame header is at most 14 bytes.
const FRAME_HEADER_BYTES: usize = 14;
/// What the pinned tungstenite 0.30 decoder can hold for one carrier under [`config`]:
///
/// - The frame buffer reserves a whole declared frame on top of up to one read of buffered bytes,
///   and a frame's payload can keep that buffer alive while the next one is reserved: two buffers
///   of one read, one frame header and one maximum frame.
/// - The fragment collector is a `Vec` that doubles. The message limit is checked only after the
///   next frame is read, and while the collector grows to the power of two above the limit its old
///   half-size buffer is still live.
///
/// `tests/websocket_memory.rs` measures the decoder against this bound.
pub const INBOUND_BYTES: usize = 2 * (READ_BUFFER_BYTES + FRAME_HEADER_BYTES + MAX_MESSAGE_BYTES)
    + 3 * MAX_MESSAGE_BYTES.next_power_of_two() / 2;
/// The library's write buffer: one outbound frame plus one control frame (a pong or the close).
pub const WRITE_BUFFER_BYTES: usize = MAX_MESSAGE_BYTES + 2 * FRAME_HEADER_BYTES + 128;

type Ws = WebSocketStream<TokioIo<Upgraded>>;

/// The byte stream under a carrier: the upgraded connection, or an in-memory pipe in tests.
trait Io: AsyncRead + AsyncWrite + Unpin {}

impl<S> Io for S where S: AsyncRead + AsyncWrite + Unpin {}

/// The carrier's WebSocket limits. [`INBOUND_BYTES`] bounds what the decoder can hold under them.
pub fn config() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(READ_BUFFER_BYTES)
        .write_buffer_size(0)
        .max_write_buffer_size(WRITE_BUFFER_BYTES)
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES))
}

/// Answers `GET /v1/tcp`. A valid handshake from a disallowed Origin, or one that finds every
/// stream slot taken, is still upgraded so the client receives a refusal reply, as before.
pub fn upgrade(
    relay: &Arc<Relay>,
    logger: &Logger,
    lease: Arc<Lease>,
    mut request: Request<Incoming>,
) -> Response<Full<Bytes>> {
    if request.method() != Method::GET {
        return status(StatusCode::NOT_FOUND);
    }
    let Some(accept) = accept_key(request.headers()) else {
        return status(StatusCode::BAD_REQUEST);
    };
    let origin_allowed = allowed_origin(request.headers(), &relay.policy).is_some();
    if origin_allowed && !relay.ready() {
        return status(StatusCode::SERVICE_UNAVAILABLE);
    }
    let admitted = match origin_allowed {
        true => relay.admissions.reserve().map_err(|_| TcpErrorCode::Limit),
        false => Err(TcpErrorCode::RelayOrigin),
    };
    let upgrading = hyper::upgrade::on(&mut request);
    let (relay_task, logger) = (relay.clone(), logger.clone());
    relay.spawn(async move {
        let Ok(upgraded) = upgrading.await else {
            return;
        };
        let ws =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config()))
                .await;
        let id = relay_task.next_id();
        match admitted {
            Ok(reservation) => serve(ws, &relay_task, &logger, reservation, id).await,
            Err(code) => refuse_upgrade(ws, &logger, code, id).await,
        }
        drop(lease);
    });
    switching(accept)
}

/// The `Sec-WebSocket-Accept` value for a valid RFC 6455 version 13 handshake.
fn accept_key(headers: &HeaderMap) -> Option<HeaderValue> {
    let has_token = |name: header::HeaderName, token: &str| {
        headers.get_all(name).iter().any(|value| {
            value.to_str().is_ok_and(|text| {
                text.split(',')
                    .any(|part| part.trim().eq_ignore_ascii_case(token))
            })
        })
    };
    if !has_token(header::CONNECTION, "upgrade") || !has_token(header::UPGRADE, "websocket") {
        return None;
    }
    if headers.get(header::SEC_WEBSOCKET_VERSION)? != "13" {
        return None;
    }
    let key = headers.get(header::SEC_WEBSOCKET_KEY)?;
    let valid = key.len() == 24
        && base64::Engine::decode(&base64::engine::general_purpose::STANDARD, key.as_bytes())
            .is_ok_and(|bytes| bytes.len() == 16);
    if !valid {
        return None;
    }
    HeaderValue::from_str(&derive_accept_key(key.as_bytes())).ok()
}

fn switching(accept: HeaderValue) -> Response<Full<Bytes>> {
    let mut response = status(StatusCode::SWITCHING_PROTOCOLS);
    let headers = response.headers_mut();
    headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    headers.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
    response
}

fn status(status: StatusCode) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = status;
    response
}

/// A refused upgrade: one denial event, the refusal reply, then a normal close.
async fn refuse_upgrade(mut ws: Ws, logger: &Logger, code: TcpErrorCode, id: u64) {
    logger.emit(Event::Denied(Denied {
        id,
        sub: None,
        destination: None,
        carrier: Carrier::WebSocket,
        reason: code.as_str(),
        duration_ms: 0,
    }));
    refuse(&mut ws, code, CloseCode::Normal).await;
}

/// Sends a refusal reply and closes with `close_code`, waiting at most [`DRAIN`] for the client. A
/// refused upgrade closes with 1000; a refused open closes with the target-reset code, 4001, the
/// WebSocket twin of the WebTransport denial's code 1.
async fn refuse<S: Io>(ws: &mut WebSocketStream<S>, code: TcpErrorCode, close_code: CloseCode) {
    let reply = Message::text(protocol::refusal_reply(code));
    let _ = tokio::time::timeout(DRAIN, async {
        if ws.send(reply).await.is_ok() {
            close(ws, close_code).await;
        }
    })
    .await;
}

/// How a stream ended, once it took an admission.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    /// Both FINs, all data credited: the relay closes with 1000.
    Fin,
    /// The client closed first: complete its close handshake.
    PeerClosed(&'static str),
    /// The relay closes the carrier with this code.
    Close(CloseCode, &'static str),
    /// The carrier is gone; there is nothing left to send.
    Lost,
}

impl End {
    fn reason(self) -> &'static str {
        match self {
            End::Fin => "fin",
            End::PeerClosed(reason) | End::Close(_, reason) => reason,
            End::Lost => "carrier-loss",
        }
    }

    /// The relay close code minus 4000, logged as `resetCode` for 4001 through 4004.
    fn reset_code(self) -> Option<u16> {
        let End::Close(code, _) = self else {
            return None;
        };
        let code = u16::from(code);
        (4001..=4004).contains(&code).then(|| code - 4000)
    }
}

const fn relay_close(code: u16, reason: &'static str) -> End {
    End::Close(CloseCode::Library(code), reason)
}

/// The target-reset close code, also sent after an open's refusal reply.
const OPEN_REFUSED: u16 = 4001;
const TARGET_RESET: End = relay_close(OPEN_REFUSED, "target-reset");
const IDLE_TIMEOUT: End = relay_close(4002, "idle-timeout");
const DRAIN_EXPIRED: End = relay_close(4003, "drain-expired");
const SHUTDOWN: End = relay_close(4004, "shutdown");
const PROTOCOL: End = End::Close(CloseCode::Policy, "protocol");
const HEADER_TIMEOUT: End = End::Close(CloseCode::Policy, "header-timeout");

/// What the stream learned, for its terminal log event, and the admissions it holds until its
/// carrier has closed.
struct Record {
    id: u64,
    /// The global stream slot reserved at upgrade, until the open hands it to the policy.
    reservation: Option<StreamAdmission>,
    /// An admitted open: its global and subject admissions.
    authorized: Option<Authorized>,
    started: Instant,
    sub: Option<String>,
    destination: Option<Target>,
    sent: u64,
    received: u64,
}

impl Record {
    fn event(&self, reason: Option<&'static str>, reset_code: Option<u16>) -> StreamEvent {
        StreamEvent {
            id: self.id,
            sub: self
                .sub
                .clone()
                .unwrap_or_else(|| "unauthenticated".to_owned()),
            destination: self.destination.clone(),
            carrier: Carrier::WebSocket,
            sent_bytes: self.sent,
            received_bytes: self.received,
            duration_ms: self.started.elapsed().as_millis() as u64,
            reason,
            reset_code,
        }
    }
}

enum Outcome {
    Refused(TcpErrorCode),
    Ended(End),
}

/// One stream's carrier and its record, in one owner. Fields drop in declaration order, so however
/// the task ends, including cancellation at the hard stop, the socket is gone before the record
/// releases its admissions.
struct Carried<S: Io> {
    ws: WebSocketStream<S>,
    record: Record,
}

/// Runs one admitted stream to its end, then closes the carrier and logs exactly once.
async fn serve<S: Io>(
    ws: WebSocketStream<S>,
    relay: &Relay,
    logger: &Logger,
    reservation: StreamAdmission,
    id: u64,
) {
    let record = Record {
        id,
        reservation: Some(reservation),
        authorized: None,
        started: Instant::now(),
        sub: None,
        destination: None,
        sent: 0,
        received: 0,
    };
    let mut carried = Carried { ws, record };
    let Carried { ws, record } = &mut carried;
    let outcome = stream(ws, relay, logger, record).await;
    match outcome {
        Outcome::Refused(code) => {
            logger.emit(Event::Denied(Denied {
                id,
                sub: record.sub.clone(),
                destination: record.destination.clone(),
                carrier: Carrier::WebSocket,
                reason: code.as_str(),
                duration_ms: record.started.elapsed().as_millis() as u64,
            }));
            refuse(ws, code, CloseCode::Library(OPEN_REFUSED)).await;
        }
        Outcome::Ended(end) => {
            finish(ws, end).await;
            let event = record.event(Some(end.reason()), end.reset_code());
            logger.emit(Event::Close(event));
        }
    }
}

async fn stream<S: Io>(
    ws: &mut WebSocketStream<S>,
    relay: &Relay,
    logger: &Logger,
    record: &mut Record,
) -> Outcome {
    let header = match read_header(ws, relay).await {
        Ok(text) => text,
        Err(end) => return Outcome::Ended(end),
    };
    let header = match protocol::parse_open(&header, relay.policy.limits.max_open_bytes as usize) {
        Ok(header) => header,
        Err(_) => return Outcome::Refused(TcpErrorCode::Protocol),
    };
    let Some(reservation) = record.reservation.take() else {
        return Outcome::Ended(End::Lost);
    };
    let opened = match open(ws, relay, &header, record, reservation).await {
        Ok(opened) => opened,
        Err(outcome) => return outcome,
    };
    let (authorized, target) = opened;
    let (deadline, peer) = (authorized.deadline, authorized.peer);
    // From here the record holds the admissions, so every exit keeps them until the carrier has
    // closed, as `serve` drops the record only after the socket.
    record.authorized = Some(authorized);
    // Input that arrived while the dial finished is still opening-phase input.
    if let Err(end) = no_opening_input(ws) {
        return Outcome::Ended(end);
    }
    if policy::remaining(deadline).is_none() {
        return Outcome::Refused(TcpErrorCode::TargetTimeout);
    }
    let reply = protocol::open_reply(peer, relay.policy.limits.window_bytes);
    let handoff = within(
        || policy::remaining(deadline),
        hand_reply(ws, Message::text(reply)),
    );
    // A reply write that stalls still ends with the shutdown close.
    let handed = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => return Outcome::Ended(SHUTDOWN),
        handed = handoff => handed,
    };
    match handed {
        Some(Ok(())) => {}
        Some(Err(end)) => return Outcome::Ended(end),
        None => return Outcome::Ended(End::Lost),
    }
    let flow = relay.flows.register(record.id);
    logger.emit(Event::Open(record.event(None, None)));
    let state = FlowState::new(relay.policy.limits.window_bytes, header.window);
    let mut pump = Pump::new(ws, target, state, &flow.counters, relay);
    let end = pump.run().await;
    record.sent = pump.state.handed;
    record.received = pump.state.received;
    // The target closes now; the admissions are released after the carrier closes.
    drop(pump);
    Outcome::Ended(end)
}

/// Waits up to `headerTimeoutMs` for the first message, which must be text of at most 8 KiB. A header
/// that arrives at or after the deadline is late.
async fn read_header<S: Io>(ws: &mut WebSocketStream<S>, relay: &Relay) -> Result<String, End> {
    let timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let deadline = tokio::time::Instant::now() + timeout;
    tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => Err(SHUTDOWN),
        header = within(|| policy::remaining(deadline), first_text(ws)) => {
            header.unwrap_or(Err(HEADER_TIMEOUT))
        }
    }
}

async fn first_text<S: Io>(ws: &mut WebSocketStream<S>) -> Result<String, End> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(text))) if text.len() <= MAX_OPEN_BYTES => {
                return Ok(text.as_str().to_owned());
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Close(_))) => return Err(End::PeerClosed("carrier-loss")),
            other => return Err(carrier_failure(other)),
        }
    }
}

/// Reads whatever the carrier has ready without waiting. Before the success reply is handed over,
/// only pings and pongs are allowed.
fn no_opening_input<C: Messages>(carrier: &mut C) -> Result<(), End> {
    let mut cx = Context::from_waker(futures_util::task::noop_waker_ref());
    match opening_input(carrier, &mut cx) {
        Poll::Ready(end) => Err(end),
        Poll::Pending => Ok(()),
    }
}

/// The WebSocket carrier as the opening phase uses it: messages in, messages out.
trait Messages:
    Stream<Item = Result<Message, WsError>> + Sink<Message, Error = WsError> + Unpin
{
}

impl<C> Messages for C where
    C: Stream<Item = Result<Message, WsError>> + Sink<Message, Error = WsError> + Unpin
{
}

/// Reads what the carrier has ready. Pings and pongs are allowed; anything else ends the open, and
/// `Ready` says how.
fn opening_input<C: Messages>(carrier: &mut C, cx: &mut Context<'_>) -> Poll<End> {
    loop {
        match carrier.poll_next_unpin(cx) {
            Poll::Pending => return Poll::Pending,
            Poll::Ready(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Poll::Ready(Some(Ok(Message::Close(_)))) => {
                return Poll::Ready(End::PeerClosed("carrier-loss"));
            }
            Poll::Ready(other) => return Poll::Ready(carrier_failure(other)),
        }
    }
}

/// Writes the success reply out. Until it is fully written the client cannot have read it, so
/// carrier input is still opening-phase input, including while the write waits for the client to
/// read: anything but a ping or pong ends the open. Once the write finishes, the client may answer
/// at once, so input after that belongs to the open stream and is left for the pump.
async fn hand_reply<C: Messages>(carrier: &mut C, reply: Message) -> Result<(), End> {
    let mut reply = Some(reply);
    poll_fn(|cx| {
        if let Poll::Ready(end) = opening_input(carrier, cx) {
            return Poll::Ready(Err(end));
        }
        if reply.is_some() {
            ready!(carrier.poll_ready_unpin(cx)).map_err(|_| End::Lost)?;
            let message = reply.take().expect("checked above");
            carrier.start_send_unpin(message).map_err(|_| End::Lost)?;
        }
        ready!(carrier.poll_flush_unpin(cx)).map_err(|_| End::Lost)?;
        Poll::Ready(Ok(()))
    })
    .await
}

/// A message that is not allowed in its phase, or a failed read.
fn carrier_failure(message: Option<Result<Message, WsError>>) -> End {
    match message {
        Some(Ok(_)) | Some(Err(WsError::Capacity(_) | WsError::Protocol(_) | WsError::Utf8(_))) => {
            PROTOCOL
        }
        _ => End::Lost,
    }
}

/// Admits the open and dials the target within `connectTimeoutMs`, while watching the carrier.
/// The budget is the one [`Policy::authorize`](crate::policy::Policy::authorize) starts: resolution
/// ends at its deadline, and [`Authorized::remaining`] bounds the dial.
async fn open<S: Io>(
    ws: &mut WebSocketStream<S>,
    relay: &Relay,
    header: &OpenHeader,
    record: &mut Record,
    reservation: StreamAdmission,
) -> Result<(Authorized, TcpStream), Outcome> {
    let mut learned = None;
    let mut opening = Box::pin(admit_and_dial(relay, header, reservation, &mut learned));
    let result = loop {
        // Carrier input comes before a ready dial: a client sends nothing until the reply.
        let message = tokio::select! {
            biased;
            () = relay.shutdown.cancelled() => break Err(Outcome::Ended(SHUTDOWN)),
            message = ws.next() => message,
            result = &mut opening => break result.map_err(Outcome::Refused),
        };
        match message {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Close(_))) => {
                break Err(Outcome::Ended(End::PeerClosed("carrier-loss")));
            }
            other => break Err(Outcome::Ended(carrier_failure(other))),
        }
    };
    // Dropping the opening future releases its admissions and closes a pending dial.
    drop(opening);
    if let Some((sub, destination)) = learned {
        record.sub = Some(sub);
        record.destination = destination;
    }
    result
}

type Learned = Option<(String, Option<Target>)>;

async fn admit_and_dial(
    relay: &Relay,
    header: &OpenHeader,
    reservation: StreamAdmission,
    learned: &mut Learned,
) -> Result<(Authorized, TcpStream), TcpErrorCode> {
    let request = OpenRequest {
        token: &header.token,
        host: &header.host,
        port: header.port,
        now_seconds: unix_seconds(),
        now_ms: relay.monotonic_ms(),
    };
    let authorized = relay
        .policy
        .authorize(reservation, &relay.admissions, &relay.resolver, &request)
        .await;
    let authorized = match authorized {
        Ok(authorized) => authorized,
        Err(denied) => {
            *learned = denied.subject.map(|sub| (sub, denied.destination));
            return Err(denied.code);
        }
    };
    *learned = Some((
        authorized.subject.clone(),
        Some(authorized.destination.clone()),
    ));
    let target = within(|| authorized.remaining(), dial(authorized.peer))
        .await
        .ok_or(TcpErrorCode::TargetTimeout)??;
    Ok((authorized, target))
}

/// Runs `work` within the open's remaining budget. `None` when the budget had run out before it
/// started or by the time it finished: a timer and a ready result can be polled in either order, so
/// a result at or after the deadline is late and is dropped unused.
async fn within<T>(
    remaining: impl Fn() -> Option<Duration>,
    work: impl Future<Output = T>,
) -> Option<T> {
    let left = remaining()?;
    let done = tokio::time::timeout(left, work).await.ok()?;
    remaining().map(|_| done)
}

/// Dials the one admitted numeric peer with `TCP_NODELAY` and keepalive after 60 seconds.
async fn dial(peer: SocketAddr) -> Result<TcpStream, TcpErrorCode> {
    let target = TcpStream::connect(peer)
        .await
        .map_err(|error| TcpErrorCode::from_dial(&error))?;
    let _ = target.set_nodelay(true);
    let keepalive = TcpKeepalive::new().with_time(Duration::from_secs(60));
    let _ = SockRef::from(&target).set_tcp_keepalive(&keepalive);
    Ok(target)
}

fn unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

/// Closes the carrier for `end`, waiting at most [`DRAIN`] for the client's close.
async fn finish<S: Io>(ws: &mut WebSocketStream<S>, end: End) {
    match end {
        End::Fin => close(ws, CloseCode::Normal).await,
        End::Close(code, _) => close(ws, code).await,
        End::PeerClosed(_) => {
            let _ = tokio::time::timeout(DRAIN, async { while ws.next().await.is_some() {} }).await;
        }
        End::Lost => {}
    }
}

async fn close<S: Io>(ws: &mut WebSocketStream<S>, code: CloseCode) {
    let frame = CloseFrame {
        code,
        reason: "".into(),
    };
    let _ = tokio::time::timeout(DRAIN, async {
        if ws.close(Some(frame)).await.is_ok() {
            while ws.next().await.is_some() {}
        }
    })
    .await;
}

/// The upload store: at most one receive window, allocated on the first DATA frame.
struct Upload {
    bytes: Vec<u8>,
    capacity: usize,
    start: usize,
    len: usize,
}

impl Upload {
    fn new(capacity: usize) -> Upload {
        Upload {
            bytes: Vec::new(),
            capacity,
            start: 0,
            len: 0,
        }
    }

    /// The credit ledger has already proved `data` fits.
    fn append(&mut self, data: &[u8]) {
        if self.bytes.is_empty() {
            self.bytes = vec![0; self.capacity];
        }
        let end = (self.start + self.len) % self.capacity;
        let first = data.len().min(self.capacity - end);
        self.bytes[end..end + first].copy_from_slice(&data[..first]);
        self.bytes[..data.len() - first].copy_from_slice(&data[first..]);
        self.len += data.len();
    }

    fn slices(&self) -> (&[u8], &[u8]) {
        let first = self.len.min(self.capacity - self.start);
        (
            &self.bytes[self.start..self.start + first],
            &self.bytes[..self.len - first],
        )
    }

    fn consume(&mut self, bytes: usize) {
        self.start = (self.start + bytes) % self.capacity;
        self.len -= bytes;
    }
}

enum Step {
    Inbound(Option<Result<Message, WsError>>),
    Flushed,
    CarrierFailed,
    TargetWrote(usize),
    UploadShut,
    TargetRead(Vec<u8>),
    TargetEof,
    TargetFailed,
    Idle,
    DrainExpired,
    Shutdown,
}

/// The open phase of one stream, driven by one poll function so every wait is cancel-safe and the
/// stream holds exactly the state the ledger allows.
struct Pump<'a, S: Io> {
    ws: &'a mut WebSocketStream<S>,
    target: TcpStream,
    state: FlowState,
    upload: Upload,
    /// A DATA frame read from the target and not yet handed to the carrier.
    pending: Option<Vec<u8>>,
    flushing: bool,
    target_eof: bool,
    upload_shut: bool,
    target_read: u64,
    turn: usize,
    idle_timeout: Option<Duration>,
    idle: Option<Pin<Box<Sleep>>>,
    drain: Option<Pin<Box<Sleep>>>,
    shutdown: Pin<Box<WaitForCancellationFutureOwned>>,
    counters: &'a FlowCounters,
}

impl<'a, S: Io> Pump<'a, S> {
    fn new(
        ws: &'a mut WebSocketStream<S>,
        target: TcpStream,
        state: FlowState,
        counters: &'a FlowCounters,
        relay: &Relay,
    ) -> Pump<'a, S> {
        let idle_ms = relay.policy.limits.idle_timeout_ms;
        let idle_timeout = (idle_ms > 0).then(|| Duration::from_millis(u64::from(idle_ms)));
        Pump {
            ws,
            target,
            upload: Upload::new(state.receive_window as usize),
            state,
            pending: None,
            flushing: false,
            target_eof: false,
            upload_shut: false,
            target_read: 0,
            turn: 0,
            idle: idle_timeout.map(|timeout| Box::pin(tokio::time::sleep(timeout))),
            idle_timeout,
            drain: None,
            shutdown: Box::pin(relay.shutdown.clone().cancelled_owned()),
            counters,
        }
    }

    async fn run(&mut self) -> End {
        self.publish();
        loop {
            let step = poll_fn(|cx| self.poll_step(cx)).await;
            if let Err(end) = self.handle(step) {
                return end;
            }
            self.publish();
            if self.state.drained() && self.upload_shut && !self.flushing {
                return End::Fin;
            }
        }
    }

    fn poll_step(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if self.shutdown.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Step::Shutdown);
        }
        if poll_timer(&mut self.drain, cx) {
            return Poll::Ready(Step::DrainExpired);
        }
        if poll_timer(&mut self.idle, cx) {
            return Poll::Ready(Step::Idle);
        }
        // Rotate the starting source so a busy direction never starves the other.
        self.turn = (self.turn + 1) % 4;
        for index in 0..4 {
            let step = match (self.turn + index) % 4 {
                0 => self.poll_outbound(cx),
                1 => self.poll_inbound(cx),
                2 => self.poll_target_write(cx),
                _ => self.poll_target_read(cx),
            };
            if step.is_ready() {
                return step;
            }
        }
        Poll::Pending
    }

    fn poll_inbound(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        Pin::new(&mut *self.ws).poll_next(cx).map(Step::Inbound)
    }

    /// Hands the next frame to the carrier once the previous one flushed: credit first, then the
    /// pending DATA frame, then FIN after the target's EOF.
    fn poll_outbound(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if !self.flushing {
            if !self.has_frame() {
                return Poll::Pending;
            }
            if ready!(Pin::new(&mut *self.ws).poll_ready(cx)).is_err() {
                return Poll::Ready(Step::CarrierFailed);
            }
            let message = self.take_frame();
            if Pin::new(&mut *self.ws).start_send(message).is_err() {
                return Poll::Ready(Step::CarrierFailed);
            }
            self.flushing = true;
        }
        let flushed = ready!(Pin::new(&mut *self.ws).poll_flush(cx));
        self.flushing = false;
        Poll::Ready(match flushed {
            Ok(()) => Step::Flushed,
            Err(_) => Step::CarrierFailed,
        })
    }

    fn has_frame(&self) -> bool {
        self.state.due_credit() > 0
            || self.pending.is_some()
            || (self.target_eof && !self.state.local_fin)
    }

    /// Takes the next frame and records its handoff in the ledger.
    fn take_frame(&mut self) -> Message {
        let credit = self.state.due_credit();
        if credit > 0 {
            self.state.hand_credit(credit);
            return Message::binary(Bytes::copy_from_slice(&protocol::credit_frame(credit)));
        }
        if let Some(frame) = self.pending.take() {
            self.state.hand_data(frame.len() - 1);
            self.activity();
            return Message::binary(frame);
        }
        self.state.local_fin = true;
        self.start_drain();
        Message::binary(Bytes::from_static(&FIN_FRAME))
    }

    /// Writes queued upload bytes, then half-closes the target after the client's FIN.
    fn poll_target_write(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if self.upload.len == 0 {
            if !self.state.remote_fin || self.upload_shut {
                return Poll::Pending;
            }
            let shut = ready!(Pin::new(&mut self.target).poll_shutdown(cx));
            return Poll::Ready(shut.map_or(Step::TargetFailed, |()| Step::UploadShut));
        }
        loop {
            if ready!(self.target.poll_write_ready(cx)).is_err() {
                return Poll::Ready(Step::TargetFailed);
            }
            let (first, second) = self.upload.slices();
            let slices = [IoSlice::new(first), IoSlice::new(second)];
            match self.target.try_write_vectored(&slices) {
                Ok(written) => return Poll::Ready(Step::TargetWrote(written)),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => return Poll::Ready(Step::TargetFailed),
            }
        }
    }

    /// Reads from the target only with send credit, at most the credit and 64 KiB, and only when
    /// no read is waiting for the carrier.
    fn poll_target_read(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        let credit = self.state.send_credit();
        if self.target_eof || self.pending.is_some() || self.state.local_fin || credit == 0 {
            return Poll::Pending;
        }
        let limit = credit.min(MAX_DATA_BYTES as u64) as usize;
        loop {
            if ready!(self.target.poll_read_ready(cx)).is_err() {
                return Poll::Ready(Step::TargetFailed);
            }
            let mut frame = vec![0; 1 + limit];
            match self.target.try_read(&mut frame[1..]) {
                Ok(0) => return Poll::Ready(Step::TargetEof),
                Ok(read) => {
                    frame.truncate(1 + read);
                    return Poll::Ready(Step::TargetRead(frame));
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => return Poll::Ready(Step::TargetFailed),
            }
        }
    }

    fn handle(&mut self, step: Step) -> Result<(), End> {
        match step {
            Step::Inbound(message) => self.receive(message),
            Step::Flushed => Ok(()),
            Step::CarrierFailed => Err(End::Lost),
            Step::TargetWrote(written) => {
                self.upload.consume(written);
                self.state.consume(written);
                Ok(())
            }
            Step::UploadShut => {
                self.upload_shut = true;
                Ok(())
            }
            Step::TargetRead(frame) => {
                self.target_read += (frame.len() - 1) as u64;
                self.pending = Some(frame);
                Ok(())
            }
            Step::TargetEof => {
                self.target_eof = true;
                Ok(())
            }
            Step::TargetFailed => Err(TARGET_RESET),
            Step::Idle => Err(IDLE_TIMEOUT),
            Step::DrainExpired => Err(DRAIN_EXPIRED),
            Step::Shutdown => Err(SHUTDOWN),
        }
    }

    fn receive(&mut self, message: Option<Result<Message, WsError>>) -> Result<(), End> {
        let bytes = match message {
            Some(Ok(Message::Binary(bytes))) => bytes,
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => return Ok(()),
            Some(Ok(Message::Close(frame))) => return Err(self.peer_closed(frame)),
            other => return Err(carrier_failure(other)),
        };
        match protocol::parse_frame(&bytes).map_err(|_| PROTOCOL)? {
            Frame::Data(payload) => {
                self.state
                    .receive_data(payload.len())
                    .map_err(|_| PROTOCOL)?;
                self.upload.append(payload);
                self.activity();
            }
            Frame::Fin => {
                self.state.receive_fin().map_err(|_| PROTOCOL)?;
                self.start_drain();
            }
            Frame::Credit(credit) => self.state.apply_credit(credit).map_err(|_| PROTOCOL)?,
        }
        Ok(())
    }

    /// The client closed first. With 1000 after both FINs and every byte credited, that is the
    /// graceful end; anything else is carrier loss.
    fn peer_closed(&self, frame: Option<CloseFrame>) -> End {
        let normal = frame.is_some_and(|frame| frame.code == CloseCode::Normal);
        if normal && self.state.drained() {
            return End::PeerClosed("fin");
        }
        End::PeerClosed("carrier-loss")
    }

    fn activity(&mut self) {
        let (Some(idle), Some(timeout)) = (self.idle.as_mut(), self.idle_timeout) else {
            return;
        };
        idle.as_mut().reset(tokio::time::Instant::now() + timeout);
    }

    /// The drain deadline starts once both FINs are handed.
    fn start_drain(&mut self) {
        if self.drain.is_none() && self.state.local_fin && self.state.remote_fin {
            self.drain = Some(Box::pin(tokio::time::sleep(DRAIN)));
        }
    }

    fn publish(&self) {
        let counters = self.counters;
        let state = &self.state;
        let set = |counter: &std::sync::atomic::AtomicU64, value: u64| {
            counter.store(value, Ordering::Relaxed);
        };
        set(&counters.to_target, state.queued());
        set(&counters.to_client, state.handed - state.credit_applied);
        let buffered = self.pending.as_ref().map_or(0, |frame| frame.len() - 1);
        set(&counters.server_buffered, buffered as u64);
        set(&counters.target_read, self.target_read);
        set(&counters.payload_handed, state.handed);
        set(&counters.credit_handed, state.credit_handed);
        set(&counters.credit_applied, state.credit_applied);
    }
}

fn poll_timer(timer: &mut Option<Pin<Box<Sleep>>>, cx: &mut Context<'_>) -> bool {
    timer
        .as_mut()
        .is_some_and(|sleep| sleep.as_mut().poll(cx).is_ready())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::admission::Admissions;
    use crate::policy::{DestinationEntry, Limits, OpenRequest, Policy};
    use crate::resolver::{Answer, Family, Resolve};
    use serde_json::json;

    /// Never consulted: the destination below has a numeric connect override.
    struct NoLookups;

    impl Resolve for NoLookups {
        async fn lookup(&self, _: &str, _: Family) -> Answer {
            unreachable!("a numeric override skips resolution")
        }
    }

    /// An open admitted at time zero of a paused clock, with a one-second budget.
    async fn admitted(policy: &Policy, admissions: &Admissions) -> Authorized {
        let token =
            crate::token::mint(&policy.key, &json!({ "exp": 200, "sub": "s" }), 100).unwrap();
        let request = OpenRequest {
            token: &token,
            host: "db.example",
            port: Some(5432),
            now_seconds: 100,
            now_ms: 0,
        };
        let stream = admissions.reserve().unwrap();
        policy
            .authorize(stream, admissions, &NoLookups, &request)
            .await
            .unwrap()
    }

    /// A dial whose connection is ready only once `after` has passed, raced against the budget the
    /// way `admit_and_dial` races it.
    async fn dial_ready_after(after: Duration) -> Option<&'static str> {
        let target = |host: &str| Target {
            host: host.into(),
            port: 5432,
        };
        let entry = DestinationEntry {
            target: target("db.example"),
            connect: Some(target("192.0.2.10")),
            allow_mail: false,
        };
        let limits = Limits {
            connect_timeout_ms: 1000,
            ..Limits::default()
        };
        let policy = Policy::new(&[3; 32], vec![entry], None, limits, Vec::new()).unwrap();
        let admissions = Admissions::new(&policy.limits);
        let authorized = admitted(&policy, &admissions).await;
        let (connect, connected) = tokio::sync::oneshot::channel::<()>();
        let dial = within(|| authorized.remaining(), async {
            connected.await.unwrap();
            "connection"
        });
        tokio::pin!(dial);
        tokio::select! {
            biased;
            _ = &mut dial => panic!("the gated dial cannot finish yet"),
            () = tokio::task::yield_now() => {}
        }
        // The clock reaches `after`, and the connection becomes ready before the next poll.
        tokio::time::advance(after).await;
        connect.send(()).unwrap();
        dial.await
    }

    #[tokio::test(start_paused = true)]
    async fn a_dial_completing_at_the_deadline_is_late() {
        assert_eq!(
            dial_ready_after(Duration::from_millis(999)).await,
            Some("connection")
        );
        assert_eq!(dial_ready_after(Duration::from_millis(1000)).await, None);
    }

    #[test]
    fn handshakes_need_version_13_and_a_16_byte_key() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONNECTION,
            HeaderValue::from_static("keep-alive, Upgrade"),
        );
        headers.insert(header::UPGRADE, HeaderValue::from_static("WebSocket"));
        headers.insert(
            header::SEC_WEBSOCKET_VERSION,
            HeaderValue::from_static("13"),
        );
        headers.insert(
            header::SEC_WEBSOCKET_KEY,
            HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ=="),
        );
        assert_eq!(
            accept_key(&headers).unwrap(),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        let mut old = headers.clone();
        old.insert(header::SEC_WEBSOCKET_VERSION, HeaderValue::from_static("8"));
        assert!(accept_key(&old).is_none());
        let mut short = headers.clone();
        short.insert(
            header::SEC_WEBSOCKET_KEY,
            HeaderValue::from_static("c2hvcnQ="),
        );
        assert!(accept_key(&short).is_none());
        let mut plain = headers;
        plain.remove(header::UPGRADE);
        assert!(accept_key(&plain).is_none());
    }

    #[test]
    fn upload_store_wraps() {
        let mut upload = Upload::new(8);
        upload.append(&[1, 2, 3, 4, 5, 6]);
        upload.consume(5);
        upload.append(&[7, 8, 9, 10, 11]);
        let (first, second) = upload.slices();
        assert_eq!([first, second].concat(), vec![6, 7, 8, 9, 10, 11]);
        upload.consume(6);
        assert_eq!(upload.len, 0);
    }

    #[test]
    fn ends_log_their_reason_and_reset_code() {
        assert_eq!(DRAIN_EXPIRED.reason(), "drain-expired");
        assert_eq!(DRAIN_EXPIRED.reset_code(), Some(3));
        assert_eq!(SHUTDOWN.reset_code(), Some(4));
        assert_eq!(PROTOCOL.reset_code(), None);
        assert_eq!(End::Lost.reason(), "carrier-loss");
    }

    /// A relay whose one destination dials `target`, with one stream per subject.
    fn relay_to(target: SocketAddr) -> Arc<Relay> {
        let entry = DestinationEntry {
            target: Target {
                host: "db.example".into(),
                port: 5432,
            },
            connect: Some(Target {
                host: target.ip().to_string(),
                port: target.port(),
            }),
            allow_mail: false,
        };
        // A long connect budget, so it never decides a test.
        let limits = Limits {
            max_connections_per_subject: 1,
            connect_timeout_ms: 30_000,
            ..Limits::default()
        };
        let policy = Policy::new(&[5; 32], vec![entry], None, limits, Vec::new()).unwrap();
        Arc::new(Relay::for_tests(policy))
    }

    fn token(relay: &Relay) -> String {
        let now = unix_seconds();
        crate::token::mint(
            &relay.policy.key,
            &json!({ "exp": now + 600, "sub": "s" }),
            now,
        )
        .unwrap()
    }

    /// A masked client frame (RFC 6455 section 5.2) with a zero mask key, so the payload is sent
    /// as is.
    fn client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mut frame = vec![0x80 | opcode];
        if payload.len() < 126 {
            frame.push(0x80 | payload.len() as u8);
        } else {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        frame.extend_from_slice(&[0; 4]);
        frame.extend_from_slice(payload);
        frame
    }

    /// Whether the subject's next open would find its global and subject admissions free.
    async fn admissions_free(relay: &Relay) -> bool {
        if relay.admissions.counts().active > 0 {
            return false;
        }
        let request = OpenRequest {
            token: &token(relay),
            host: "db.example",
            port: Some(5432),
            now_seconds: unix_seconds(),
            now_ms: relay.monotonic_ms(),
        };
        let stream = relay.admissions.reserve().unwrap();
        let authorized = relay
            .policy
            .authorize(stream, &relay.admissions, &relay.resolver, &request)
            .await;
        authorized.is_ok()
    }

    /// Whether the stream's global and subject admissions are held. The test relay has no other
    /// stream, and the subject allows one.
    fn slots_held(relay: &Relay) -> (bool, bool) {
        let global = relay.admissions.counts().active > 0;
        let subject = relay.admissions.subject("s", relay.monotonic_ms()).is_err();
        (global, subject)
    }

    /// The relay's end of the test pipe. When it is dropped, it records which admissions were
    /// still held.
    struct Watched {
        pipe: tokio::io::DuplexStream,
        relay: Arc<Relay>,
        held_at_drop: Arc<std::sync::Mutex<Option<(bool, bool)>>>,
    }

    impl AsyncRead for Watched {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Pin::new(&mut self.pipe).poll_read(cx, buf)
        }
    }

    impl AsyncWrite for Watched {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            Pin::new(&mut self.pipe).poll_write(cx, buf)
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Pin::new(&mut self.pipe).poll_flush(cx)
        }

        fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Pin::new(&mut self.pipe).poll_shutdown(cx)
        }
    }

    impl Drop for Watched {
        fn drop(&mut self) {
            *self.held_at_drop.lock().unwrap() = Some(slots_held(&self.relay));
        }
    }

    /// One admitted, dialled stream: `serve` running over an 8-byte pipe, so the relay's writes
    /// wait until the client reads.
    struct Harness {
        task: tokio::task::JoinHandle<()>,
        client: tokio::io::DuplexStream,
        relay: Arc<Relay>,
        _dialled: TcpStream,
        held_at_drop: Arc<std::sync::Mutex<Option<(bool, bool)>>>,
        /// The stream's log lines, readable to the end once `serve` has returned.
        logs: tokio::io::DuplexStream,
    }

    impl Harness {
        /// Reads until the relay's close frame with `code` and no reason.
        async fn read_close(&mut self, code: u16) {
            use tokio::io::AsyncReadExt;
            let close = [[0x88, 0x02], code.to_be_bytes()].concat();
            let mut seen = Vec::new();
            while !seen.ends_with(&close) {
                seen.push(self.client.read_u8().await.unwrap());
            }
        }

        /// Answers the relay's close, hangs up and waits for `serve` to return.
        async fn settle_close(self, code: u16) {
            use tokio::io::AsyncWriteExt;
            let mut client = self.client;
            client
                .write_all(&client_frame(0x8, &code.to_be_bytes()))
                .await
                .unwrap();
            drop(client);
            self.task.await.unwrap();
        }
    }

    /// Returns once the dial has finished and the success reply is being written: the client has
    /// read its first byte and reads no more.
    async fn stalled_reply() -> Harness {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = relay_to(target.local_addr().unwrap());
        let (pipe, mut client) = tokio::io::duplex(8);
        let held_at_drop = Arc::default();
        let server = Watched {
            pipe,
            relay: relay.clone(),
            held_at_drop: Arc::clone(&held_at_drop),
        };
        let reservation = relay.admissions.reserve().unwrap();
        let (log_output, logs) = tokio::io::duplex(1 << 16);
        let task = tokio::spawn({
            let relay = relay.clone();
            async move {
                let (logger, _writer) = Logger::start(log_output);
                let ws =
                    WebSocketStream::from_raw_socket(server, Role::Server, Some(config())).await;
                serve(ws, &relay, &logger, reservation, 1).await;
            }
        });
        let header = json!({
            "v": 1,
            "token": token(&relay),
            "host": "db.example",
            "port": 5432,
            "window": protocol::MIN_WINDOW,
        });
        let header = client_frame(0x1, header.to_string().as_bytes());
        client.write_all(&header).await.unwrap();
        let (dialled, _) = target.accept().await.unwrap();
        assert_eq!(client.read_u8().await.unwrap(), 0x81);
        Harness {
            task,
            client,
            relay,
            _dialled: dialled,
            held_at_drop,
            logs,
        }
    }

    /// The client sends DATA while the success reply is still being written, so the stream ends
    /// with 1008. Returns once the client has read the relay's close, with `serve` waiting for the
    /// client's.
    async fn ended_before_its_reply() -> Harness {
        use tokio::io::AsyncWriteExt;
        let mut harness = stalled_reply().await;
        harness
            .client
            .write_all(&client_frame(0x2, &[0, 7]))
            .await
            .unwrap();
        harness.read_close(1008).await;
        harness
    }

    #[tokio::test]
    async fn a_stream_ended_before_its_reply_keeps_its_admissions_until_its_close_settles() {
        let harness = ended_before_its_reply().await;
        assert!(!harness.task.is_finished());
        assert_eq!(slots_held(&harness.relay), (true, true));
        let (relay, held_at_drop) = (harness.relay.clone(), harness.held_at_drop.clone());
        harness.settle_close(1008).await;
        assert_eq!(*held_at_drop.lock().unwrap(), Some((true, true)));
        assert!(admissions_free(&relay).await);
    }

    #[tokio::test]
    async fn a_close_that_never_settles_releases_the_admissions_once_at_the_drain_deadline() {
        let harness = ended_before_its_reply().await;
        assert_eq!(slots_held(&harness.relay), (true, true));
        // The client never answers. The drain deadline ends the close and the socket is dropped,
        // which is the teardown; the admissions are released after it, once. The deadline was set
        // a few real milliseconds before the clock paused, hence the 1 s margin.
        tokio::time::pause();
        tokio::time::advance(DRAIN - Duration::from_secs(1)).await;
        assert!(!harness.task.is_finished());
        assert_eq!(slots_held(&harness.relay), (true, true));
        tokio::time::advance(Duration::from_secs(1)).await;
        let relay = harness.relay.clone();
        let held_at_drop = harness.held_at_drop.clone();
        harness.task.await.unwrap();
        assert_eq!(*held_at_drop.lock().unwrap(), Some((true, true)));
        assert_eq!(relay.admissions.counts().active, 0);
        assert!(admissions_free(&relay).await);
    }

    #[tokio::test]
    async fn a_cancelled_stream_releases_its_admissions_after_its_socket() {
        // The hard stop drops the stream's task while it waits for the client's close.
        let harness = ended_before_its_reply().await;
        harness.task.abort();
        let held_at_drop = harness.held_at_drop.clone();
        let relay = harness.relay.clone();
        assert!(harness.task.await.unwrap_err().is_cancelled());
        assert_eq!(*held_at_drop.lock().unwrap(), Some((true, true)));
        assert!(admissions_free(&relay).await);
    }

    #[tokio::test]
    async fn shutdown_during_a_stalled_reply_write_ends_with_the_shutdown_close() {
        use tokio::io::AsyncReadExt;
        // The client reads nothing more, so the reply write stays stalled.
        let harness = stalled_reply().await;
        let Harness {
            task,
            relay,
            held_at_drop,
            mut logs,
            client,
            ..
        } = harness;
        tokio::time::pause();
        relay.shutdown.cancel();
        // The stream leaves the stalled reply for the shutdown close, which waits out its drain
        // deadline. Without that, it would wait for the 30 s connect budget.
        let ended = tokio::time::timeout(DRAIN + Duration::from_secs(2), task).await;
        assert!(ended.is_ok(), "the stalled reply ignored the shutdown");
        assert_eq!(*held_at_drop.lock().unwrap(), Some((true, true)));
        assert!(admissions_free(&relay).await);
        let mut text = String::new();
        logs.read_to_string(&mut text).await.unwrap();
        assert!(!text.contains(r#""event":"open""#), "{text}");
        assert!(text.contains(r#""reason":"shutdown""#), "{text}");
        drop(client);
    }

    /// A carrier whose reads come from `input` and whose writes stay unflushed until `writable`.
    #[derive(Clone, Default)]
    struct Stalled(Arc<std::sync::Mutex<StalledState>>);

    #[derive(Default)]
    struct StalledState {
        input: std::collections::VecDeque<Message>,
        writable: bool,
        written: Vec<Message>,
        /// What the client sends as soon as the reply has been written.
        answer: Option<Message>,
    }

    impl Stream for Stalled {
        type Item = Result<Message, WsError>;

        fn poll_next(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            match self.0.lock().unwrap().input.pop_front() {
                Some(message) => Poll::Ready(Some(Ok(message))),
                None => Poll::Pending,
            }
        }
    }

    impl Sink<Message> for Stalled {
        type Error = WsError;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), WsError>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(self: Pin<&mut Self>, message: Message) -> Result<(), WsError> {
            self.0.lock().unwrap().written.push(message);
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), WsError>> {
            let mut state = self.0.lock().unwrap();
            if !state.writable {
                return Poll::Pending;
            }
            if let Some(answer) = state.answer.take() {
                state.input.push_back(answer);
            }
            Poll::Ready(Ok(()))
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), WsError>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn data_ready_while_the_reply_write_waits_is_a_protocol_violation() {
        let state = Stalled::default();
        let mut carrier = state.clone();
        let handoff = hand_reply(&mut carrier, Message::text("reply"));
        tokio::pin!(handoff);
        assert!(futures_util::poll!(&mut handoff).is_pending());
        // A ping is allowed while the reply waits; a DATA message is not.
        state
            .0
            .lock()
            .unwrap()
            .input
            .push_back(Message::Ping(Bytes::new()));
        assert!(futures_util::poll!(&mut handoff).is_pending());
        let data = Message::Binary(Bytes::from_static(&[0, 1, 2, 3]));
        state.0.lock().unwrap().input.push_back(data);
        assert_eq!(
            futures_util::poll!(&mut handoff),
            Poll::Ready(Err(PROTOCOL))
        );
        assert_eq!(
            state.0.lock().unwrap().written,
            vec![Message::text("reply")]
        );
    }

    #[tokio::test]
    async fn the_reply_is_handed_over_once_written() {
        let state = Stalled::default();
        state.0.lock().unwrap().writable = true;
        let mut carrier = state.clone();
        assert_eq!(
            hand_reply(&mut carrier, Message::text("reply")).await,
            Ok(())
        );
        // Input already readable at the handoff ends the open before anything is written.
        let late = Stalled::default();
        late.0.lock().unwrap().writable = true;
        late.0
            .lock()
            .unwrap()
            .input
            .push_back(Message::Binary(Bytes::from_static(&[1])));
        let mut carrier = late.clone();
        assert_eq!(
            hand_reply(&mut carrier, Message::text("reply")).await,
            Err(PROTOCOL)
        );
    }

    #[tokio::test]
    async fn an_answer_to_the_written_reply_is_left_for_the_stream() {
        let state = Stalled::default();
        let fin = Message::Binary(Bytes::from_static(&FIN_FRAME));
        {
            let mut inner = state.0.lock().unwrap();
            inner.writable = true;
            inner.answer = Some(fin.clone());
        }
        let mut carrier = state.clone();
        assert_eq!(
            hand_reply(&mut carrier, Message::text("reply")).await,
            Ok(())
        );
        assert_eq!(state.0.lock().unwrap().input, [fin]);
    }
}
