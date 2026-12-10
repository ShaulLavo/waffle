//! The WebSocket carrier: `GET /v1/tcp` upgrades to one WebSocket per TCP stream, and
//! `GET /v1/udp` to one per UDP association ([`crate::udp`]).
//!
//! One task owns one WebSocket. Its first message must be the open header, within
//! `headerTimeoutMs`; [`crate::stream::serve_open`] then admits, dials and relays. Any message from
//! the client while the open is in progress is a protocol error.
//!
//! Every exit path ends in exactly one terminal log event: a `denied` event when the open was
//! refused with a reply, otherwise one `close` event. Once the target is dialled, the stream's
//! global and subject admissions are held until its carrier has closed: the close handshake
//! settles, or the drain deadline ends it and the socket is dropped. They are released once, by
//! dropping them after the socket. The connection's lease is held until its socket is gone.

use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::{Sink, SinkExt, Stream, StreamExt};
use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::upgrade::Upgraded;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::error::ProtocolError;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::admission::{Lease, StreamAdmission};
use crate::error::TcpErrorCode;
use crate::issuer::allowed_origin;
use crate::log::{Carrier as LogCarrier, Denied, Event, Logger};
use crate::policy;
use crate::protocol::{self, DRAIN, MAX_DATA_BYTES, MAX_OPEN_BYTES};
use crate::server::Relay;
use crate::stream::{
    self, Carrier, End, HEADER_TIMEOUT, Inbox, Outcome, PROTOCOL, Record, SHUTDOWN, within,
};
use crate::udp;

/// The carrier's socket read size. Incoming messages accumulate up to the route's message cap.
pub const READ_BUFFER_BYTES: usize = 16 * 1024;
/// One DATA message: the type byte and 64 KiB of payload.
pub const MAX_MESSAGE_BYTES: usize = MAX_DATA_BYTES + 1;
/// A WebSocket frame header is at most 14 bytes.
const FRAME_HEADER_BYTES: usize = 14;

/// The two routes that upgrade, each with its own message cap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    /// `GET /v1/tcp`: one TCP stream, messages of at most [`MAX_MESSAGE_BYTES`].
    Tcp,
    /// `GET /v1/udp`: one UDP association, messages of at most [`udp::MAX_MESSAGE_BYTES`].
    Udp,
}

impl Route {
    pub const fn max_message_bytes(self) -> usize {
        match self {
            Route::Tcp => MAX_MESSAGE_BYTES,
            Route::Udp => udp::MAX_MESSAGE_BYTES,
        }
    }

    /// What the decoder can hold for one carrier of this route; see [`inbound_bytes`].
    pub const fn inbound_bytes(self) -> usize {
        inbound_bytes(self.max_message_bytes())
    }

    /// The library's write buffer: one outbound frame plus one control frame.
    pub const fn write_buffer_bytes(self) -> usize {
        self.max_message_bytes() + 2 * FRAME_HEADER_BYTES + 128
    }
}

/// What the pinned tungstenite 0.30 decoder can hold for one carrier whose messages are at most
/// `max_message` bytes, under [`config`]:
///
/// - The frame buffer reserves a whole declared frame on top of up to one read of buffered bytes,
///   and a frame's payload can keep that buffer alive while the next one is reserved: two buffers
///   of one read, one frame header and one maximum frame.
/// - The fragment collector is a `Vec` that doubles. The message limit is checked only after the
///   next frame is read, and while the collector grows to the power of two above the limit its old
///   half-size buffer is still live.
///
/// `tests/websocket_memory.rs` measures the decoder against this bound for both routes.
pub const fn inbound_bytes(max_message: usize) -> usize {
    2 * (READ_BUFFER_BYTES + FRAME_HEADER_BYTES + max_message)
        + 3 * max_message.next_power_of_two() / 2
}
/// The TCP route's decoder bound.
pub const INBOUND_BYTES: usize = Route::Tcp.inbound_bytes();
/// The TCP route's write buffer: one outbound frame plus one control frame (a pong or the close).
pub const WRITE_BUFFER_BYTES: usize = Route::Tcp.write_buffer_bytes();

type Upgrade = WebSocketStream<TokioIo<Upgraded>>;

/// The byte stream under a carrier: the upgraded connection, or an in-memory pipe in tests.
pub(crate) trait Io: AsyncRead + AsyncWrite + Unpin {}

impl<S> Io for S where S: AsyncRead + AsyncWrite + Unpin {}

/// The carrier's WebSocket limits for `route`. [`Route::inbound_bytes`] bounds what the decoder
/// can hold under them.
pub fn config(route: Route) -> WebSocketConfig {
    let maximum = route.max_message_bytes();
    WebSocketConfig::default()
        .read_buffer_size(READ_BUFFER_BYTES)
        .write_buffer_size(0)
        .max_write_buffer_size(route.write_buffer_bytes())
        .max_message_size(Some(maximum))
        .max_frame_size(Some(maximum))
}

/// Answers `GET /v1/tcp` and `GET /v1/udp`. A valid handshake from a disallowed Origin, or one
/// that finds every stream slot taken, is still upgraded so the client receives a refusal reply,
/// as before. A UDP association takes one stream slot.
pub fn upgrade(
    relay: &Arc<Relay>,
    logger: &Logger,
    lease: Arc<Lease>,
    route: Route,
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
        let io = TokioIo::new(upgraded);
        let ws = WebSocketStream::from_raw_socket(io, Role::Server, Some(config(route))).await;
        let id = relay_task.next_id();
        match (admitted, route) {
            (Ok(reservation), Route::Tcp) => serve(ws, &relay_task, &logger, reservation, id).await,
            (Ok(reservation), Route::Udp) => {
                udp::serve(ws, &relay_task, &logger, reservation, id).await
            }
            (Err(code), _) => refuse_upgrade(ws, &logger, code, id).await,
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
async fn refuse_upgrade(mut ws: Upgrade, logger: &Logger, code: TcpErrorCode, id: u64) {
    logger.emit(Event::Denied(Denied {
        id,
        sub: None,
        destination: None,
        carrier: LogCarrier::WebSocket,
        reason: code.as_str(),
        duration_ms: 0,
    }));
    refuse(&mut ws, code, CloseCode::Normal).await;
}

/// Sends a refusal reply and closes with `close_code`, waiting at most [`DRAIN`] for the client. A
/// refused upgrade closes with 1000; a refused open closes with the target-reset code, 4001, the
/// WebSocket twin of the WebTransport denial's code 1.
pub(crate) async fn refuse<S: Io>(
    ws: &mut WebSocketStream<S>,
    code: TcpErrorCode,
    close_code: CloseCode,
) {
    let reply = Message::text(protocol::refusal_reply(code));
    let _ = tokio::time::timeout(DRAIN, async {
        if ws.send(reply).await.is_ok() {
            close(ws, close_code).await;
        }
    })
    .await;
}

/// Relay close codes are this base plus a relay code: 4001 through 4004.
pub const RELAY_CLOSE_BASE: u16 = 4000;
/// The target-reset close code, also sent after an open's refusal reply.
pub(crate) const OPEN_REFUSED: u16 = RELAY_CLOSE_BASE + 1;

/// One WebSocket as the stream core drives it.
struct Ws<C>(C);

/// The WebSocket carrier as the stream core uses it: messages in, messages out.
trait Messages:
    Stream<Item = Result<Message, WsError>> + Sink<Message, Error = WsError> + Unpin
{
}

impl<C> Messages for C where
    C: Stream<Item = Result<Message, WsError>> + Sink<Message, Error = WsError> + Unpin
{
}

impl<C: Messages> Carrier for Ws<C> {
    const KIND: LogCarrier = LogCarrier::WebSocket;
    const DATA_PREFIX: usize = 1;

    fn seal_data(frame: &mut [u8]) {
        frame[0] = 0;
    }

    /// The relay close code minus 4000, for 4001 through 4004. A protocol close (1008) has none.
    fn reset_code(end: End) -> Option<u16> {
        match end {
            End::Reset(code, _) => Some(code),
            _ => None,
        }
    }

    /// Pings and pongs are allowed; anything else ends the open.
    fn poll_opening_input(&mut self, cx: &mut Context<'_>) -> Poll<End> {
        loop {
            match self.0.poll_next_unpin(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
                Poll::Ready(Some(Ok(Message::Close(_)))) => {
                    return Poll::Ready(End::PeerClosed("carrier-loss"));
                }
                Poll::Ready(other) => return Poll::Ready(carrier_failure(other)),
            }
        }
    }

    fn poll_input(&mut self, cx: &mut Context<'_>, inbox: &mut Inbox) -> Poll<Result<(), End>> {
        loop {
            let bytes = match std::task::ready!(self.0.poll_next_unpin(cx)) {
                Some(Ok(Message::Binary(bytes))) => bytes,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                Some(Ok(Message::Close(frame))) => {
                    return Poll::Ready(Err(peer_closed(frame, inbox)));
                }
                other => return Poll::Ready(Err(carrier_failure(other))),
            };
            return Poll::Ready(inbox.frame(&bytes));
        }
    }

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), End>> {
        self.0.poll_ready_unpin(cx).map_err(|_| End::Lost)
    }

    fn start_reply(&mut self, reply: String) -> Result<(), End> {
        self.0
            .start_send_unpin(Message::text(reply))
            .map_err(|_| End::Lost)
    }

    fn start_frame(&mut self, frame: Bytes) -> Result<(), End> {
        self.0
            .start_send_unpin(Message::Binary(frame))
            .map_err(|_| End::Lost)
    }

    fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), End>> {
        self.0.poll_flush_unpin(cx).map_err(|_| End::Lost)
    }
}

/// The client closed first. With 1000 after both FINs and every byte credited, that is the
/// graceful end; anything else is carrier loss.
fn peer_closed(frame: Option<CloseFrame>, inbox: &Inbox) -> End {
    let normal = frame.is_some_and(|frame| frame.code == CloseCode::Normal);
    if normal && inbox.state.drained() {
        return End::PeerClosed("fin");
    }
    End::PeerClosed("carrier-loss")
}

/// A failed read, as [`carrier_failure`] judges it.
pub(crate) fn read_failure(error: WsError) -> End {
    carrier_failure(Some(Err(error)))
}

/// A message that is not allowed in its phase, or a failed read. A carrier that ends without a
/// close frame (EOF, a reset, or tungstenite's `ResetWithoutClosingHandshake`) is carrier loss,
/// not a protocol violation.
fn carrier_failure(message: Option<Result<Message, WsError>>) -> End {
    match message {
        Some(Err(WsError::Protocol(ProtocolError::ResetWithoutClosingHandshake))) => End::Lost,
        Some(Ok(_)) | Some(Err(WsError::Capacity(_) | WsError::Protocol(_) | WsError::Utf8(_))) => {
            PROTOCOL
        }
        _ => End::Lost,
    }
}

/// The close code for a relay end: 1000 after both FINs, 4000 plus a relay code, 1008 for a
/// protocol violation.
fn close_code(end: End) -> Option<CloseCode> {
    match end {
        End::Fin => Some(CloseCode::Normal),
        End::Reset(code, _) => Some(CloseCode::Library(RELAY_CLOSE_BASE + code)),
        End::Protocol(_) => Some(CloseCode::Policy),
        End::PeerClosed(_) | End::Lost => None,
    }
}

/// One stream's carrier and its record, in one owner. Fields drop in declaration order, so however
/// the task ends, including cancellation at the hard stop, the socket is gone before the record
/// releases its admissions.
struct Carried<S: Io> {
    ws: Ws<WebSocketStream<S>>,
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
    let record = Record::new(id, LogCarrier::WebSocket, reservation);
    let mut carried = Carried { ws: Ws(ws), record };
    let Carried { ws, record } = &mut carried;
    let outcome = match read_header(&mut ws.0, relay).await {
        Ok(header) => stream::serve_open(ws, relay, logger, record, header, || {}).await,
        Err(outcome) => outcome,
    };
    match outcome {
        Outcome::Refused(code) => {
            logger.emit(record.denied(code));
            refuse(&mut ws.0, code, CloseCode::Library(OPEN_REFUSED)).await;
        }
        Outcome::Ended(end) => {
            finish(&mut ws.0, end).await;
            let reset_code = <Ws<WebSocketStream<S>> as Carrier>::reset_code(end);
            logger.emit(Event::Close(record.event(Some(end.reason()), reset_code)));
        }
    }
}

/// Waits up to `headerTimeoutMs` for the first message, which must be text of at most 8 KiB, and
/// parses it. A header that arrives at or after the deadline is late.
async fn read_header<S: Io>(
    ws: &mut WebSocketStream<S>,
    relay: &Relay,
) -> Result<protocol::OpenHeader, Outcome> {
    let text = read_open_text(ws, relay).await?;
    protocol::parse_open(&text, relay.policy.limits.max_open_bytes as usize)
        .map_err(|_| Outcome::Refused(TcpErrorCode::Protocol))
}

/// The first message, text of at most 8 KiB, within `headerTimeoutMs`. Both routes open with it.
pub(crate) async fn read_open_text<S: Io>(
    ws: &mut WebSocketStream<S>,
    relay: &Relay,
) -> Result<String, Outcome> {
    let timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let deadline = tokio::time::Instant::now() + timeout;
    let text = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => Err(SHUTDOWN),
        header = within(|| policy::remaining(deadline), first_text(ws)) => {
            header.unwrap_or(Err(HEADER_TIMEOUT))
        }
    };
    text.map_err(Outcome::Ended)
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

/// Closes the carrier for `end`, waiting at most [`DRAIN`] for the client's close.
async fn finish<S: Io>(ws: &mut WebSocketStream<S>, end: End) {
    finish_with(ws, end, close_code(end)).await;
}

/// Closes the carrier with `code`, or completes a client's close, waiting at most [`DRAIN`].
pub(crate) async fn finish_with<S: Io>(
    ws: &mut WebSocketStream<S>,
    end: End,
    code: Option<CloseCode>,
) {
    if let Some(code) = code {
        return close(ws, code).await;
    }
    if let End::PeerClosed(_) = end {
        let _ = tokio::time::timeout(DRAIN, async { while ws.next().await.is_some() {} }).await;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::destination::Target;
    use crate::policy::{DestinationEntry, Limits, OpenRequest, Policy};
    use crate::protocol::FIN_FRAME;
    use crate::stream::{DRAIN_EXPIRED, hand_reply};
    use serde_json::json;
    use std::io;
    use std::net::SocketAddr;
    use std::pin::Pin;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::net::TcpStream;
    use tokio_tungstenite::tungstenite::error::CapacityError;

    fn unix_seconds() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs() as i64)
            .unwrap_or_default()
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
    fn ends_close_with_their_websocket_code() {
        type Socket = Ws<Stalled>;
        assert_eq!(close_code(DRAIN_EXPIRED), Some(CloseCode::Library(4003)));
        assert_eq!(Socket::reset_code(DRAIN_EXPIRED), Some(3));
        assert_eq!(Socket::reset_code(SHUTDOWN), Some(4));
        assert_eq!(close_code(PROTOCOL), Some(CloseCode::Policy));
        assert_eq!(Socket::reset_code(PROTOCOL), None);
        assert_eq!(close_code(End::Fin), Some(CloseCode::Normal));
        assert_eq!(close_code(End::Lost), None);
    }

    #[test]
    fn a_carrier_dropped_without_a_close_frame_is_carrier_loss() {
        let lost = [
            None,
            Some(Err(WsError::Protocol(
                ProtocolError::ResetWithoutClosingHandshake,
            ))),
            Some(Err(WsError::ConnectionClosed)),
            Some(Err(WsError::AlreadyClosed)),
            Some(Err(WsError::Io(io::ErrorKind::ConnectionReset.into()))),
            Some(Err(WsError::Io(io::ErrorKind::UnexpectedEof.into()))),
        ];
        for message in lost {
            let label = format!("{message:?}");
            assert_eq!(carrier_failure(message), End::Lost, "{label}");
        }
        let violations = [
            Some(Ok(Message::text("hello"))),
            Some(Ok(Message::Binary(Bytes::from_static(&[0])))),
            Some(Err(WsError::Protocol(ProtocolError::InvalidOpcode(3)))),
            Some(Err(WsError::Protocol(
                ProtocolError::UnmaskedFrameFromClient,
            ))),
            Some(Err(WsError::Capacity(CapacityError::MessageTooLong {
                size: MAX_MESSAGE_BYTES + 1,
                max_size: MAX_MESSAGE_BYTES,
            }))),
            Some(Err(WsError::Utf8(String::from("invalid")))),
        ];
        for message in violations {
            let label = format!("{message:?}");
            assert_eq!(carrier_failure(message), PROTOCOL, "{label}");
        }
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
            udp: false,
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
            names: &[],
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
                let ws = WebSocketStream::from_raw_socket(
                    server,
                    Role::Server,
                    Some(config(Route::Tcp)),
                )
                .await;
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
        let mut carrier = Ws(state.clone());
        let handoff = hand_reply(&mut carrier, "reply".into());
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
            hand_reply(&mut Ws(&mut carrier), "reply".into()).await,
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
            hand_reply(&mut Ws(&mut carrier), "reply".into()).await,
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
            hand_reply(&mut Ws(&mut carrier), "reply".into()).await,
            Ok(())
        );
        assert_eq!(state.0.lock().unwrap().input, [fin]);
    }
}
