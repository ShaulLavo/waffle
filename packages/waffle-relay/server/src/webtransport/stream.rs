//! One WebTransport bidirectional stream: its open header, the length-framed data path on the
//! shared stream core, and its end.
//!
//! - **Header.** A two-byte big-endian length, then that many bytes of UTF-8 JSON, within
//!   `headerTimeoutMs`. A zero or oversized length, a stream that ends inside the header, bytes
//!   already waiting behind it, or a header that does not parse is refused with `protocol`.
//! - **Data.** DATA is `0x00`, a four-byte length (1 to 65536) and the payload; FIN is `0x01`;
//!   CREDIT is `0x02` and a nonzero four-byte increment. The decoder charges each declared DATA
//!   length before it stores any payload, so payload moves from the QUIC buffer into the upload
//!   store in pieces through one fixed read buffer.
//! - **End.** A graceful end needs both logical FINs and every byte credited; the relay then
//!   finishes its send direction (the transport FIN) and waits up to [`DRAIN`] for the client's
//!   transport FIN and its acknowledgement of everything sent. The client's transport FIN before its
//!   logical FIN, inside a frame, or while relay data is still uncredited is a protocol error. A
//!   RESET_STREAM or STOP_SENDING from the client is carrier loss, observed whether or not the
//!   relay has output to send, and during the transport drain without waiting for the other
//!   direction. A transport drain that expires stops the client's direction with
//!   code 3 and is logged as `drain-expired`, like the logical drain. Every other end resets the send
//!   direction and stops the receive direction with one code: 1 target reset, 2 idle, 3 relay limit
//!   or protocol violation, 4 shutdown.
//! - **Refusal.** One owner writes the whole length-prefixed refusal reply, finishes the send
//!   direction, waits for the client to acknowledge both, then sends STOP_SENDING(1). The stop never
//!   goes first: Firefox before 160 drops a stream's unread input, the reply included, when it
//!   arrives. A refusal still pending at [`DRAIN`] resets both directions with code 1. It does not
//!   close the session: in quinn the reset and stop take effect at once, so nothing is left for a
//!   session close to bound, and the session's other streams are unaffected.
//!
//! The stream's admissions are released only after its QUIC stream handles are reset, stopped or
//! finished and dropped: [`Carried`] drops the carrier before the record. QUIC resets and stops are
//! local and immediate in quinn, which retransmits them itself, so a teardown never waits on the
//! client. One exception is deliberate, as on WebSocket: a stream refused by policy or by its dial
//! released its admissions at the denial, during the opening phase, before any carrier was
//! established.

use std::future::Future;
use std::sync::{Arc, LazyLock};
use std::task::{Context, Poll, ready};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;

use web_transport_quinn::generic::poll::{RecvStream as _, SendStream as _};
use web_transport_quinn::{RecvStream, SendStream};

use crate::admission::StreamAdmission;
use crate::error::TcpErrorCode;
use crate::log::{Carrier as LogCarrier, Event, Logger};
use crate::policy;
use crate::protocol::{self, DRAIN, MAX_DATA_BYTES, OpenHeader};
use crate::server::Relay;
use crate::stream::{
    self, Carrier, End, HEADER_TIMEOUT, Inbox, Outcome, PROTOCOL, Record, SHUTDOWN, within,
};

/// The bytes in front of a DATA payload: the type byte and a four-byte length.
pub const DATA_PREFIX_BYTES: usize = 5;
/// The fixed read buffer input passes through on its way to the decoder.
pub const READ_BUFFER_BYTES: usize = 16 * 1024;
/// The code a refusal stops the client's direction with, and resets with when it cannot finish.
const REFUSED: u32 = 1;
/// The code a stream reset by cancellation (the shutdown hard stop) carries.
const CANCELLED: u32 = 4;

/// Starts the wait a refusal or graceful close gives the client: [`DRAIN`] in production. Tests
/// substitute a deadline they fire themselves.
pub type Deadline = Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>;

static DRAIN_DEADLINE: LazyLock<Deadline> =
    LazyLock::new(|| Arc::new(|| Box::pin(tokio::time::sleep(DRAIN))));

/// One WebTransport stream as the stream core drives it.
pub struct Wt {
    send: SendStream,
    recv: RecvStream,
    decoder: Decoder,
    read_buffer: Box<[u8]>,
    /// One queued frame and how much of it quinn has taken.
    queued: Option<(Bytes, usize)>,
    /// The client's transport FIN arrived at a frame boundary, after its logical FIN.
    input_ended: bool,
    /// Both directions are finished, reset or stopped; dropping needs nothing more.
    settled: bool,
    drain: Deadline,
}

impl Wt {
    pub fn new(send: SendStream, recv: RecvStream) -> Wt {
        Wt::with_drain(send, recv, DRAIN_DEADLINE.clone())
    }

    fn with_drain(send: SendStream, recv: RecvStream, drain: Deadline) -> Wt {
        Wt {
            send,
            recv,
            decoder: Decoder::default(),
            read_buffer: vec![0; READ_BUFFER_BYTES].into_boxed_slice(),
            queued: None,
            input_ended: false,
            settled: false,
            drain,
        }
    }

    /// Runs `future` until the drain deadline; `None` when the deadline came first.
    async fn before_drain<T>(drain: &Deadline, future: impl Future<Output = T>) -> Option<T> {
        let expiry = drain();
        tokio::select! {
            biased;
            value = future => Some(value),
            () = expiry => None,
        }
    }

    /// Reads and parses the open header. See the module documentation.
    async fn header(&mut self, maximum: usize) -> Result<OpenHeader, Outcome> {
        let refused = Outcome::Refused(TcpErrorCode::Protocol);
        let mut prefix = [0; 2];
        self.read_exact(&mut prefix).await?;
        let length = usize::from(u16::from_be_bytes(prefix));
        if length == 0 || length > maximum {
            return Err(refused);
        }
        let mut text = vec![0; length];
        self.read_exact(&mut text).await?;
        if self.rest_waiting() {
            return Err(Outcome::Refused(TcpErrorCode::Protocol));
        }
        let text = String::from_utf8(text).map_err(|_| Outcome::Refused(TcpErrorCode::Protocol))?;
        protocol::parse_open(&text, maximum).map_err(|_| Outcome::Refused(TcpErrorCode::Protocol))
    }

    /// Fills `buffer`. A stream that ends first is refused; a reset is carrier loss.
    async fn read_exact(&mut self, buffer: &mut [u8]) -> Result<(), Outcome> {
        let mut filled = 0;
        while filled < buffer.len() {
            match self.recv.read(&mut buffer[filled..]).await {
                Ok(Some(read)) => filled += read,
                Ok(None) => return Err(Outcome::Refused(TcpErrorCode::Protocol)),
                Err(_) => return Err(Outcome::Ended(End::Lost)),
            }
        }
        Ok(())
    }

    /// Whether bytes already wait behind the header: a client sends nothing until the reply.
    fn rest_waiting(&mut self) -> bool {
        let mut cx = Context::from_waker(futures_util::task::noop_waker_ref());
        let mut one = [0; 1];
        matches!(
            self.recv.poll_read(&mut cx, &mut one),
            Poll::Ready(Ok(Some(_)))
        )
    }

    /// A stream that arrived with every admission taken: reset and stopped with code 3.
    pub fn refuse_on_arrival(&mut self) {
        self.reset(3);
    }

    /// Resets the send direction and stops the receive direction with `code`.
    fn reset(&mut self, code: u32) {
        let _ = self.send.reset(code);
        let _ = self.recv.stop(code);
        self.settled = true;
    }

    /// Ends the stream for `end` and returns how it actually ended: a graceful end can still
    /// become a drain expiry, a protocol error or carrier loss while the relay waits for the client.
    async fn finish(&mut self, end: End) -> End {
        let code = match end {
            End::Fin => return self.close().await,
            End::Reset(code, _) => u32::from(code),
            End::Protocol(_) => 3,
            End::PeerClosed(_) | End::Lost => 1,
        };
        self.reset(code);
        end
    }

    /// The graceful end: the transport FIN, then the client's transport FIN and its acknowledgement
    /// of everything sent, within [`DRAIN`]. Anything else resets with the end's code.
    async fn close(&mut self) -> End {
        let ended = self.closing().await;
        match ended {
            End::Fin => self.settled = true,
            End::Reset(code, _) => self.reset(u32::from(code)),
            End::Protocol(_) => self.reset(3),
            End::PeerClosed(_) | End::Lost => self.reset(1),
        }
        ended
    }

    async fn closing(&mut self) -> End {
        if self.send.finish().is_err() {
            return End::Lost;
        }
        let drain = self.drain.clone();
        let stopped = self.send.stopped();
        let acknowledged = async {
            match stopped.await {
                Ok(None) => Ok(()),
                _ => Err(End::Lost),
            }
        };
        // Either direction ending abnormally ends the drain at once; the other is not awaited.
        let settled = Wt::before_drain(&drain, async {
            tokio::try_join!(self.drain_input(), acknowledged)
        })
        .await;
        match settled {
            None => stream::DRAIN_EXPIRED,
            Some(Err(end)) => end,
            Some(Ok(_)) => End::Fin,
        }
    }

    /// Waits for the client's transport FIN after its logical FIN. A byte before it is a protocol
    /// error; a reset is carrier loss.
    async fn drain_input(&mut self) -> Result<(), End> {
        if self.input_ended {
            return Ok(());
        }
        let mut one = [0; 1];
        match self.recv.read(&mut one).await {
            Ok(None) => Ok(()),
            Ok(Some(_)) => Err(PROTOCOL),
            Err(_) => Err(End::Lost),
        }
    }

    /// The refusal: the whole reply, the transport FIN, the client's acknowledgement, then
    /// STOP_SENDING(1), all within [`DRAIN`].
    async fn refuse(&mut self, code: TcpErrorCode) {
        let reply = framed_reply(&protocol::refusal_reply(code));
        let drain = self.drain.clone();
        let delivered = Wt::before_drain(&drain, async {
            self.send.write_all(&reply).await.ok()?;
            self.send.finish().ok()?;
            self.send.stopped().await.ok()
        })
        .await;
        if !matches!(delivered, Some(Some(_))) {
            return self.reset(REFUSED);
        }
        let _ = self.recv.stop(REFUSED);
        self.settled = true;
    }
}

impl Drop for Wt {
    /// A stream dropped mid-flight (the shutdown hard stop) is reset, never finished: quinn would
    /// otherwise finish an unfinished send direction, which reads as a graceful end.
    fn drop(&mut self) {
        if !self.settled {
            self.reset(CANCELLED);
        }
    }
}

impl Carrier for Wt {
    const KIND: LogCarrier = LogCarrier::WebTransport;
    const DATA_PREFIX: usize = DATA_PREFIX_BYTES;

    fn seal_data(frame: &mut [u8]) {
        let length = (frame.len() - Self::DATA_PREFIX) as u32;
        frame[0] = 0;
        frame[1..5].copy_from_slice(&length.to_be_bytes());
    }

    /// The application code the stream was reset with. A protocol violation resets with 3.
    fn reset_code(end: End) -> Option<u16> {
        match end {
            End::Reset(code, _) => Some(code),
            End::Protocol(_) => Some(3),
            End::Fin | End::PeerClosed(_) | End::Lost => None,
        }
    }

    /// Any byte or the client's transport FIN ends the open as a protocol error; a reset is carrier
    /// loss.
    fn poll_opening_input(&mut self, cx: &mut Context<'_>) -> Poll<End> {
        let mut one = [0; 1];
        match ready!(self.recv.poll_read(cx, &mut one)) {
            Ok(_) => Poll::Ready(PROTOCOL),
            Err(_) => Poll::Ready(End::Lost),
        }
    }

    fn poll_input(&mut self, cx: &mut Context<'_>, inbox: &mut Inbox) -> Poll<Result<(), End>> {
        if self.input_ended {
            return Poll::Pending;
        }
        let read = ready!(self.recv.poll_read(cx, &mut self.read_buffer));
        let result = match read {
            Ok(Some(read)) => self.decoder.push(&self.read_buffer[..read], inbox),
            Ok(None) => self.input_end(inbox),
            Err(_) => Err(End::Lost),
        };
        Poll::Ready(result)
    }

    /// A STOP_SENDING on the relay's send direction, or the session's loss. The relay has not
    /// finished that direction while the stream is open, so any result means the client is gone.
    fn poll_abandoned(&mut self, cx: &mut Context<'_>) -> Poll<End> {
        let _ = ready!(self.send.poll_closed(cx));
        Poll::Ready(End::Lost)
    }

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), End>> {
        self.poll_flush(cx)
    }

    fn start_reply(&mut self, reply: String) -> Result<(), End> {
        self.queued = Some((framed_reply(&reply).into(), 0));
        Ok(())
    }

    fn start_frame(&mut self, frame: Bytes) -> Result<(), End> {
        self.queued = Some((frame, 0));
        Ok(())
    }

    /// Hands the queued frame to quinn, which holds sent bytes until they are acknowledged within
    /// the connection's send window.
    fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), End>> {
        while let Some((frame, taken)) = &mut self.queued {
            let wrote = ready!(self.send.poll_write(cx, &frame[*taken..]));
            *taken += wrote.map_err(|_| End::Lost)?;
            if *taken == frame.len() {
                self.queued = None;
            }
        }
        Poll::Ready(Ok(()))
    }
}

impl Wt {
    /// The client's transport FIN, valid only after its logical FIN, at a frame boundary, with every
    /// byte the relay sent credited back: credit cannot arrive after it.
    fn input_end(&mut self, inbox: &Inbox) -> Result<(), End> {
        let state = &inbox.state;
        let settled = state.remote_fin && state.handed == state.credit_applied;
        if !settled || !self.decoder.at_boundary() {
            return Err(PROTOCOL);
        }
        self.input_ended = true;
        Ok(())
    }
}

/// The open reply with its two-byte length prefix.
fn framed_reply(reply: &str) -> Vec<u8> {
    let length = reply.len() as u16;
    [length.to_be_bytes().as_slice(), reply.as_bytes()].concat()
}

/// The incremental frame decoder (the TypeScript `StreamFrameDecoder`). Its state is a few
/// integers; payload goes straight to the inbox.
#[derive(Default, Debug)]
struct Decoder {
    /// A DATA (0) or CREDIT (2) type byte whose four-byte field is still arriving.
    kind: Option<u8>,
    field: [u8; 4],
    field_len: usize,
    /// DATA payload bytes still to come.
    remaining: usize,
}

impl Decoder {
    fn push(&mut self, mut bytes: &[u8], inbox: &mut Inbox) -> Result<(), End> {
        while !bytes.is_empty() {
            bytes = match (self.remaining, self.kind) {
                (0, None) => self.begin(bytes, inbox)?,
                (0, Some(kind)) => self.field(kind, bytes, inbox)?,
                (remaining, _) => {
                    let (payload, rest) = bytes.split_at(remaining.min(bytes.len()));
                    inbox.data(payload);
                    self.remaining -= payload.len();
                    rest
                }
            };
        }
        Ok(())
    }

    /// A type byte: FIN completes at once; DATA and CREDIT wait for their field.
    fn begin<'a>(&mut self, bytes: &'a [u8], inbox: &mut Inbox) -> Result<&'a [u8], End> {
        match bytes[0] {
            1 => inbox.fin()?,
            kind @ (0 | 2) => self.kind = Some(kind),
            _ => return Err(PROTOCOL),
        }
        Ok(&bytes[1..])
    }

    fn field<'a>(&mut self, kind: u8, bytes: &'a [u8], inbox: &mut Inbox) -> Result<&'a [u8], End> {
        let take = (4 - self.field_len).min(bytes.len());
        self.field[self.field_len..self.field_len + take].copy_from_slice(&bytes[..take]);
        self.field_len += take;
        if self.field_len < 4 {
            return Ok(&bytes[take..]);
        }
        let value = u32::from_be_bytes(self.field);
        self.kind = None;
        self.field_len = 0;
        if kind == 2 {
            inbox.credit(value)?;
            return Ok(&bytes[take..]);
        }
        let length = value as usize;
        if length == 0 || length > MAX_DATA_BYTES {
            return Err(PROTOCOL);
        }
        inbox.data_start(length)?;
        self.remaining = length;
        Ok(&bytes[take..])
    }

    fn at_boundary(&self) -> bool {
        self.kind.is_none() && self.remaining == 0
    }
}

/// One stream's carrier and its record, in one owner. Fields drop in declaration order, so however
/// the task ends, including cancellation at the hard stop, the QUIC stream is reset and dropped
/// before the record releases its admissions.
struct Carried {
    wt: Wt,
    record: Record,
}

/// Runs one stream, which holds `reservation` from its arrival, to its end, and logs exactly once.
/// `authenticated` runs when the stream's success reply is handed over.
pub async fn serve(
    wt: Wt,
    relay: &Relay,
    logger: &Logger,
    reservation: StreamAdmission,
    id: u64,
    authenticated: impl FnOnce(),
) {
    let record = Record::new(id, LogCarrier::WebTransport, reservation);
    let mut carried = Carried { wt, record };
    let Carried { wt, record } = &mut carried;
    let outcome = match read_header(wt, relay).await {
        Ok(header) => stream::serve_open(wt, relay, logger, record, header, authenticated).await,
        Err(outcome) => outcome,
    };
    match outcome {
        Outcome::Refused(code) => {
            logger.emit(record.denied(code));
            wt.refuse(code).await;
        }
        Outcome::Ended(end) => {
            let end = wt.finish(end).await;
            let event = record.event(Some(end.reason()), Wt::reset_code(end));
            logger.emit(Event::Close(event));
        }
    }
}

/// Waits up to `headerTimeoutMs` for the open header. A header that completes at or after the
/// deadline is late and resets the stream with code 3.
async fn read_header(wt: &mut Wt, relay: &Relay) -> Result<OpenHeader, Outcome> {
    let timeout = Duration::from_millis(u64::from(relay.policy.limits.header_timeout_ms));
    let deadline = tokio::time::Instant::now() + timeout;
    let maximum = relay.policy.limits.max_open_bytes as usize;
    tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => Err(Outcome::Ended(SHUTDOWN)),
        header = within(|| policy::remaining(deadline), wt.header(maximum)) => {
            header.unwrap_or(Err(Outcome::Ended(HEADER_TIMEOUT)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::FlowState;

    fn inbox() -> Inbox {
        stream::tests_inbox(FlowState::new(16_384, 16_384))
    }

    fn data(payload: &[u8]) -> Vec<u8> {
        let mut frame = vec![0; 5];
        frame.extend_from_slice(payload);
        Wt::seal_data(&mut frame);
        frame
    }

    #[test]
    fn frames_decode_from_any_fragmentation() {
        let mut wire = data(b"hello");
        wire.extend_from_slice(&[2, 0, 0, 0, 0]);
        wire.extend_from_slice(&data(b"world!"));
        wire.push(1);
        for split in 1..wire.len() {
            let mut inbox = inbox();
            inbox.state.handed = 100;
            let mut decoder = Decoder::default();
            // The CREDIT of zero is a violation wherever the bytes split.
            let mut result = Ok(());
            for piece in wire.chunks(split) {
                result = result.and_then(|()| decoder.push(piece, &mut inbox));
            }
            assert_eq!(result, Err(PROTOCOL), "split {split}");
        }
        let mut wire = data(b"hello");
        wire.extend_from_slice(&[2, 0, 0, 0, 40]);
        wire.extend_from_slice(&data(b"world!"));
        wire.push(1);
        for split in 1..=wire.len() {
            let mut inbox = inbox();
            inbox.state.handed = 100;
            let mut decoder = Decoder::default();
            for piece in wire.chunks(split) {
                decoder.push(piece, &mut inbox).unwrap();
            }
            assert!(decoder.at_boundary());
            assert_eq!(inbox.state.received, 11, "split {split}");
            assert_eq!(inbox.state.credit_applied, 40);
            assert!(inbox.state.remote_fin);
            assert_eq!(stream::tests_upload(&inbox), b"helloworld!");
        }
    }

    #[test]
    fn malformed_frames_are_protocol_errors() {
        let cases: [&[u8]; 4] = [&[3], &[0, 0, 0, 0, 0], &[0, 0, 1, 0, 1], &[1, 1]];
        for wire in cases {
            let mut inbox = inbox();
            let mut decoder = Decoder::default();
            assert_eq!(decoder.push(wire, &mut inbox), Err(PROTOCOL), "{wire:?}");
        }
        // A declared length past the receive credit fails before any payload arrives.
        let mut inbox = inbox();
        let mut decoder = Decoder::default();
        let over = (16_385u32).to_be_bytes();
        let header = [0, over[0], over[1], over[2], over[3]];
        assert_eq!(decoder.push(&header, &mut inbox), Err(PROTOCOL));
    }

    #[test]
    fn a_partial_frame_is_not_a_boundary() {
        let mut inbox = inbox();
        let mut decoder = Decoder::default();
        decoder.push(&[0, 0, 0], &mut inbox).unwrap();
        assert!(!decoder.at_boundary());
        decoder.push(&[0, 2, 9], &mut inbox).unwrap();
        assert!(!decoder.at_boundary());
        decoder.push(&[9], &mut inbox).unwrap();
        assert!(decoder.at_boundary());
    }

    #[test]
    fn replies_carry_a_two_byte_length() {
        assert_eq!(framed_reply("{}"), vec![0, 2, b'{', b'}']);
        assert_eq!(Wt::reset_code(PROTOCOL), Some(3));
        assert_eq!(Wt::reset_code(HEADER_TIMEOUT), Some(3));
        assert_eq!(Wt::reset_code(stream::DRAIN_EXPIRED), Some(3));
        assert_eq!(Wt::reset_code(SHUTDOWN), Some(4));
        assert_eq!(Wt::reset_code(End::Lost), None);
    }

    /// Refusals over a real QUIC session. The client's streams hold 32 unread bytes, less than any
    /// refusal reply, so the reply's write waits until the client reads: the gate. The drain
    /// deadline is one the test fires.
    mod refusals {
        use super::*;
        use crate::destination::Target;
        use crate::policy::{DestinationEntry, Limits, Policy};
        use crate::webtransport::testing::{self, Pair};
        use serde_json::json;
        use std::net::SocketAddr;
        use std::time::UNIX_EPOCH;
        use tokio::io::{AsyncBufReadExt, BufReader, DuplexStream};
        use tokio::sync::watch;
        use web_transport_quinn::ReadError;
        use web_transport_quinn::ReadToEndError;

        #[derive(Clone, Copy)]
        enum Kind {
            /// A zero header length: refused with `protocol` before any policy check.
            Header,
            /// An allowlisted relay token for a destination off the allowlist.
            Destination,
            /// An allowed destination whose dial is refused.
            Dial,
        }

        impl Kind {
            fn code(self) -> TcpErrorCode {
                match self {
                    Kind::Header => TcpErrorCode::Protocol,
                    Kind::Destination => TcpErrorCode::DestinationDenied,
                    Kind::Dial => TcpErrorCode::TargetRefused,
                }
            }

            /// Global admissions the refusal holds. A header refusal still holds the slot reserved
            /// on arrival. A policy or dial refusal released its admissions at the denial, before
            /// the reply, as WebSocket does: the opening phase has no established carrier to wait
            /// for (S3 follow-up, recorded for S4).
            fn held(self) -> u32 {
                match self {
                    Kind::Header => 1,
                    Kind::Destination | Kind::Dial => 0,
                }
            }
        }

        /// A relay whose one destination, `db.example:5432`, dials `connect`.
        fn relay_to(connect: SocketAddr) -> Arc<Relay> {
            let target = |host: String, port| Target { host, port };
            let entry = DestinationEntry {
                target: target("db.example".into(), 5432),
                connect: Some(target(connect.ip().to_string(), connect.port())),
                allow_mail: false,
                udp: false,
            };
            let limits = Limits {
                connect_timeout_ms: 30_000,
                ..Limits::default()
            };
            let policy = Policy::new(&[7; 32], vec![entry], None, limits, Vec::new()).unwrap();
            Arc::new(Relay::for_tests(policy))
        }

        fn header(relay: &Relay, kind: Kind) -> Vec<u8> {
            let now = std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            let claims = json!({ "exp": now + 600, "sub": "s" });
            let token = crate::token::mint(&relay.policy.key, &claims, now).unwrap();
            let host = match kind {
                Kind::Header => return vec![0, 0],
                Kind::Destination => "other.example",
                Kind::Dial => "db.example",
            };
            let open = json!({
                "v": 1, "token": token, "host": host, "port": 5432, "window": protocol::MIN_WINDOW,
            });
            framed_reply(&open.to_string())
        }

        /// A drain deadline that expires when the sender sends `true`.
        fn deadline() -> (Deadline, watch::Sender<bool>) {
            let (fire, fired) = watch::channel(false);
            let deadline: Deadline = Arc::new(move || {
                let mut fired = fired.clone();
                Box::pin(async move {
                    let _ = fired.wait_for(|fired| *fired).await;
                })
            });
            (deadline, fire)
        }

        /// A port nothing listens on.
        async fn refused_port() -> SocketAddr {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap()
        }

        /// One stream being refused, with the reply's write waiting on the client.
        struct Refusing {
            pair: Pair,
            relay: Arc<Relay>,
            send: web_transport_quinn::SendStream,
            recv: web_transport_quinn::RecvStream,
            task: tokio::task::JoinHandle<()>,
            fire: watch::Sender<bool>,
            logs: BufReader<DuplexStream>,
        }

        /// Opens a stream of `kind` and returns once its denial is logged, which `serve` does just
        /// before the refusal starts.
        async fn refusing(kind: Kind) -> Refusing {
            let pair = testing::pair().await;
            let relay = relay_to(refused_port().await);
            let (mut send, recv) = pair.client.open_bi().await.unwrap();
            send.write_all(&header(&relay, kind)).await.unwrap();
            let (server_send, server_recv) = pair.server.accept_bi().await.unwrap();
            let (drain, fire) = deadline();
            let wt = Wt::with_drain(server_send, server_recv, drain);
            let reservation = relay.admissions.reserve().unwrap();
            let (log_output, logs) = tokio::io::duplex(1 << 16);
            let task = tokio::spawn({
                let relay = relay.clone();
                async move {
                    let (logger, _writer) = Logger::start(log_output);
                    serve(wt, &relay, &logger, reservation, 1, || {}).await;
                }
            });
            let mut logs = BufReader::new(logs);
            let mut line = String::new();
            logs.read_line(&mut line).await.unwrap();
            let event: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(event["event"], "denied", "{line}");
            assert_eq!(event["reason"], kind.code().as_str(), "{line}");
            Refusing {
                pair,
                relay,
                send,
                recv,
                task,
                fire,
                logs,
            }
        }

        impl Refusing {
            /// Waits for `serve` to return, then checks it logged nothing more and released the
            /// stream's admission exactly once.
            async fn settle(mut self) -> Pair {
                self.task.await.unwrap();
                let mut rest = String::new();
                tokio::io::AsyncReadExt::read_to_string(&mut self.logs, &mut rest)
                    .await
                    .unwrap();
                assert_eq!(rest, "", "one log line per refused stream");
                assert_eq!(self.relay.admissions.counts().active, 0);
                assert!(self.relay.admissions.reserve().is_ok());
                self.pair
            }
        }

        /// The full refusal: the whole reply and the transport FIN reach the client before the
        /// stop, which comes only once the client has read them; the admission is held until then.
        async fn delivers(kind: Kind) {
            let mut refusing = refusing(kind).await;
            let mut first = [0; 1];
            let read = refusing.recv.read(&mut first).await.unwrap();
            assert_eq!(read, Some(1));
            // The reply has started arriving, and is held at the client's window: no stop yet.
            let stopped = refusing.send.stopped();
            tokio::pin!(stopped);
            assert!(futures_util::poll!(stopped.as_mut()).is_pending());
            assert_eq!(refusing.relay.admissions.counts().active, kind.held());
            assert!(!refusing.task.is_finished());
            let rest = refusing.recv.read_to_end(1024).await.unwrap();
            let reply = protocol::refusal_reply(kind.code());
            assert_eq!([first.as_slice(), &rest].concat(), framed_reply(&reply));
            assert_eq!(stopped.await.unwrap(), Some(REFUSED));
            refusing.settle().await;
        }

        /// The client never reads: the drain deadline resets both directions with code 1, and the
        /// admission is released after that reset, once. With `revoke`, shutdown starts while the
        /// reply waits, and the refusal still ends the same way.
        async fn expires(kind: Kind, revoke: bool) {
            let mut refusing = refusing(kind).await;
            if revoke {
                refusing.relay.shutdown.cancel();
            }
            assert_eq!(refusing.relay.admissions.counts().active, kind.held());
            refusing.fire.send(true).unwrap();
            let stopped = refusing.send.stopped();
            let recv = &mut refusing.recv;
            let read = recv.read_to_end(1024).await;
            assert!(
                matches!(
                    read,
                    Err(ReadToEndError::ReadError(ReadError::Reset(code))) if code == REFUSED
                ),
                "{read:?}"
            );
            assert_eq!(stopped.await.unwrap(), Some(REFUSED));
            refusing.settle().await;
        }

        #[tokio::test]
        async fn a_header_refusal_sends_reply_then_fin_then_stop() {
            delivers(Kind::Header).await;
        }

        #[tokio::test]
        async fn a_destination_refusal_sends_reply_then_fin_then_stop() {
            delivers(Kind::Destination).await;
        }

        #[tokio::test]
        async fn a_refused_dial_sends_reply_then_fin_then_stop() {
            delivers(Kind::Dial).await;
        }

        #[tokio::test]
        async fn a_header_refusal_the_client_never_reads_resets_at_the_deadline() {
            expires(Kind::Header, false).await;
        }

        #[tokio::test]
        async fn a_destination_refusal_the_client_never_reads_resets_at_the_deadline() {
            expires(Kind::Destination, false).await;
        }

        #[tokio::test]
        async fn a_refused_dial_the_client_never_reads_resets_at_the_deadline() {
            expires(Kind::Dial, false).await;
        }

        #[tokio::test]
        async fn a_refusal_pending_at_shutdown_still_resets_at_the_deadline() {
            expires(Kind::Header, true).await;
            expires(Kind::Dial, true).await;
        }

        #[tokio::test]
        async fn a_refusal_pending_at_shutdown_is_still_delivered_whole() {
            let mut refusing = refusing(Kind::Destination).await;
            refusing.relay.shutdown.cancel();
            let reply = refusing.recv.read_to_end(1024).await.unwrap();
            let expected = protocol::refusal_reply(TcpErrorCode::DestinationDenied);
            assert_eq!(reply, framed_reply(&expected));
            assert_eq!(refusing.send.stopped().await.unwrap(), Some(REFUSED));
            refusing.settle().await;
        }

        /// An echo target: what the relay writes comes back, and its FIN ends the echo.
        async fn echo_target() -> SocketAddr {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (mut read, mut write) = socket.split();
                let _ = tokio::io::copy(&mut read, &mut write).await;
                let _ = tokio::io::AsyncWriteExt::shutdown(&mut write).await;
            });
            address
        }

        /// Both logical FINs and all credit, but the client never finishes its QUIC send direction:
        /// the relay's transport drain expires, stops that direction with code 3, and the close is
        /// logged as `drain-expired` with reset code 3, not as a graceful `fin`.
        #[tokio::test]
        async fn a_close_the_client_never_finishes_is_logged_as_drain_expired() {
            let pair = testing::pair().await;
            let relay = relay_to(echo_target().await);
            let (mut send, mut recv) = pair.client.open_bi().await.unwrap();
            send.write_all(&header(&relay, Kind::Dial)).await.unwrap();
            let (server_send, server_recv) = pair.server.accept_bi().await.unwrap();
            let (drain, fire) = deadline();
            let wt = Wt::with_drain(server_send, server_recv, drain);
            let reservation = relay.admissions.reserve().unwrap();
            let (log_output, logs) = tokio::io::duplex(1 << 16);
            let task = tokio::spawn({
                let relay = relay.clone();
                async move {
                    let (logger, _writer) = Logger::start(log_output);
                    serve(wt, &relay, &logger, reservation, 1, || {}).await;
                }
            });
            let mut length = [0; 2];
            recv.read_exact(&mut length).await.unwrap();
            let mut reply = vec![0; usize::from(u16::from_be_bytes(length))];
            recv.read_exact(&mut reply).await.unwrap();
            let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
            assert_eq!(reply["ok"], true, "{reply}");
            // The logical FIN: the target sees EOF and ends, and the relay's FIN frame follows.
            send.write_all(&protocol::FIN_FRAME).await.unwrap();
            let mut fin = [0; 1];
            recv.read_exact(&mut fin).await.unwrap();
            assert_eq!(fin, protocol::FIN_FRAME);
            // Then the relay's transport FIN; the test's own direction stays open.
            assert!(matches!(recv.read(&mut fin).await, Ok(None)));
            fire.send(true).unwrap();
            assert_eq!(send.stopped().await.unwrap(), Some(3));
            task.await.unwrap();
            let mut lines = BufReader::new(logs).lines();
            let mut close = None;
            while let Some(line) = lines.next_line().await.unwrap() {
                let event: serde_json::Value = serde_json::from_str(&line).unwrap();
                if event["event"] == "close" {
                    close = Some(event);
                }
            }
            let close = close.expect("no close event");
            assert_eq!(close["reason"], "drain-expired", "{close}");
            assert_eq!(close["resetCode"], 3, "{close}");
            assert_eq!(relay.admissions.counts().active, 0);
        }

        /// A STOP_SENDING while the relay drains a graceful close ends the close at once as
        /// carrier loss: the drain does not go on waiting for the client's transport FIN.
        #[tokio::test]
        async fn a_stop_during_the_drain_ends_it_at_once() {
            let pair = testing::pair().await;
            let (mut send, mut recv) = pair.client.open_bi().await.unwrap();
            send.write_all(&[0]).await.unwrap();
            let (server_send, server_recv) = pair.server.accept_bi().await.unwrap();
            let (drain, _fire) = deadline();
            let mut wt = Wt::with_drain(server_send, server_recv, drain);
            // The open header's byte is taken, so the drain waits only for the client's FIN.
            let mut first = [0; 1];
            wt.recv.read_exact(&mut first).await.unwrap();
            recv.stop(7).unwrap();
            assert_eq!(wt.send.stopped().await.unwrap(), Some(7));
            let end = tokio::time::timeout(Duration::from_secs(15), wt.finish(End::Fin)).await;
            assert!(matches!(end, Ok(End::Lost)), "{end:?}");
            assert_eq!(send.stopped().await.unwrap(), Some(1));
        }

        #[tokio::test]
        async fn a_refusal_whose_session_is_gone_ends_without_a_panic() {
            let refusing = refusing(Kind::Destination).await;
            refusing.pair.client.close(0, b"gone");
            refusing.pair.server.close(0, b"gone");
            refusing.settle().await;
        }
    }
}
