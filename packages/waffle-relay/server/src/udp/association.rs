//! One UDP association: the datagrams of one guest UDP socket over one WebSocket (ADR 008).
//!
//! Three parts run in the association's task until one ends it:
//!
//! - **Outbound** reads one message at a time. A datagram to a peer with a live lease is sent at
//!   once. A new peer first needs room in the lease table and an attempt against the subject's
//!   `attemptsPerMinute`, admitted or denied, then pinned admission with transport `udp` under the
//!   resolution deadline (`connectTimeoutMs`). An admission whose lease bound has already passed
//!   when it finishes is not used. Only a successful send installs the lease. While an admission
//!   runs, the next message waits in the WebSocket, so the carrier's own flow control holds the
//!   client back.
//! - **Inbound** receives from the association's socket and keeps only datagrams from a live lease.
//! - **Delivery** writes inbound frames to the client from a queue bounded by bytes and records.
//!   A frame stays charged to the queue until the carrier has taken it, and the bound is checked
//!   before a frame is built, so no frame lives outside the bound.
//!
//! Admissions run one at a time, so a slow one (up to `connectTimeoutMs`) also holds back
//! datagrams to peers that already have a lease, and the client's close is read after it.
//!
//! Every outbound datagram counts against the subject's per-second datagram and byte windows.
//! Whatever UDP would drop (a denied, unleased, rate-limited or overflowing datagram) is dropped
//! whole and counted in [`Tally`]; only a malformed message ends the association.

use std::collections::VecDeque;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::Serialize;
use tokio::sync::Notify;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_util::sync::CancellationToken;

use crate::admission::Admissions;
use crate::destination::canonical_destination;
use crate::error::TcpErrorCode;
use crate::policy::Policy;
use crate::resolver::Resolve;
use crate::stream::{End, IDLE_TIMEOUT, PROTOCOL, SHUTDOWN, TARGET_RESET};
use crate::token::Claims;
use crate::websocket::RELAY_CLOSE_BASE;

use super::leases::{self, Leases};
use super::wire::{self, Family};

/// Inbound frames one association holds for its client, by count and by bytes, the frame being
/// written included. Each frame is charged the buffer it is built in. Past either bound, a
/// datagram is dropped whole before its frame is built.
pub const TO_CLIENT_RECORDS: usize = 256;
pub const TO_CLIENT_BYTES: usize = 262_144;
/// The socket read buffer: one whole datagram of any family.
pub const RECEIVE_BUFFER_BYTES: usize = 65_536;
/// A generous bound on one lease table entry, map overhead included.
const LEASE_ENTRY_BYTES: usize = 128;
/// The queue's own slot for one frame: its `Bytes` handle and charge.
const RECORD_SLOT_BYTES: usize = std::mem::size_of::<(Bytes, usize)>();
/// What one association holds beside its WebSocket: the to-client frames with their queue slots,
/// the read buffer and the lease table. The outbound message held through an admission is the
/// decoder's last message, which the WebSocket's inbound charge already covers.
pub const ASSOCIATION_BYTES: usize = TO_CLIENT_BYTES
    + TO_CLIENT_RECORDS * RECORD_SLOT_BYTES
    + RECEIVE_BUFFER_BYTES
    + leases::MAX_LEASES * LEASE_ENTRY_BYTES;

/// The association's peer socket. [`tokio::net::UdpSocket`] in the server; tests substitute it.
pub trait PeerSocket: Send + Sync {
    fn send_to(
        &self,
        payload: &[u8],
        peer: SocketAddr,
    ) -> impl Future<Output = io::Result<usize>> + Send;
    fn recv_from(
        &self,
        buffer: &mut [u8],
    ) -> impl Future<Output = io::Result<(usize, SocketAddr)>> + Send;
}

impl PeerSocket for tokio::net::UdpSocket {
    fn send_to(
        &self,
        payload: &[u8],
        peer: SocketAddr,
    ) -> impl Future<Output = io::Result<usize>> + Send {
        tokio::net::UdpSocket::send_to(self, payload, peer)
    }

    fn recv_from(
        &self,
        buffer: &mut [u8],
    ) -> impl Future<Output = io::Result<(usize, SocketAddr)>> + Send {
        tokio::net::UdpSocket::recv_from(self, buffer)
    }
}

/// An unconnected socket on an ephemeral port: IPv4 for a v4 association, dual-stack IPv6 for a
/// v6 one, so it also reaches IPv4 peers.
pub fn bind(family: Family) -> io::Result<tokio::net::UdpSocket> {
    let (domain, address) = match family {
        Family::V4 => (socket2::Domain::IPV4, SocketAddr::from(([0, 0, 0, 0], 0))),
        Family::V6 => (socket2::Domain::IPV6, SocketAddr::from(([0u16; 8], 0))),
    };
    let socket = socket2::Socket::new(domain, socket2::Type::DGRAM, Some(socket2::Protocol::UDP))?;
    if family == Family::V6 {
        socket.set_only_v6(false)?;
    }
    socket.set_nonblocking(true)?;
    socket.bind(&address.into())?;
    tokio::net::UdpSocket::from_std(socket.into())
}

/// What happened to datagrams, per association and summed over the server.
#[derive(Debug, Default)]
pub struct Tally {
    sent: AtomicU64,
    sent_bytes: AtomicU64,
    received: AtomicU64,
    received_bytes: AtomicU64,
    /// Admissions that refused a new peer.
    denied: AtomicU64,
    /// Datagrams over the subject's per-second windows, and new peers over its attempts.
    rate_limited: AtomicU64,
    /// New peers while every lease was live.
    lease_overflow: AtomicU64,
    /// Admissions whose lease bound had passed when they finished.
    expired: AtomicU64,
    /// Sends the socket refused.
    send_failed: AtomicU64,
    /// Inbound datagrams from a peer without a live lease.
    unleased: AtomicU64,
    /// Inbound datagrams past the to-client queue.
    to_client_dropped: AtomicU64,
}

/// One [`Tally`] read out.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TallySnapshot {
    pub sent: u64,
    pub sent_bytes: u64,
    pub received: u64,
    pub received_bytes: u64,
    pub denied: u64,
    pub rate_limited: u64,
    pub lease_overflow: u64,
    pub expired: u64,
    pub send_failed: u64,
    pub unleased: u64,
    pub to_client_dropped: u64,
}

impl Tally {
    pub fn snapshot(&self) -> TallySnapshot {
        let read = |counter: &AtomicU64| counter.load(Ordering::Relaxed);
        TallySnapshot {
            sent: read(&self.sent),
            sent_bytes: read(&self.sent_bytes),
            received: read(&self.received),
            received_bytes: read(&self.received_bytes),
            denied: read(&self.denied),
            rate_limited: read(&self.rate_limited),
            lease_overflow: read(&self.lease_overflow),
            expired: read(&self.expired),
            send_failed: read(&self.send_failed),
            unleased: read(&self.unleased),
            to_client_dropped: read(&self.to_client_dropped),
        }
    }
}

/// An association's own tally and the server's, counted together.
#[derive(Clone, Copy)]
pub struct Tallies<'a> {
    pub local: &'a Tally,
    pub total: &'a Tally,
}

impl Tallies<'_> {
    fn add(&self, counter: fn(&Tally) -> &AtomicU64, amount: u64) {
        counter(self.local).fetch_add(amount, Ordering::Relaxed);
        counter(self.total).fetch_add(amount, Ordering::Relaxed);
    }

    fn one(&self, counter: fn(&Tally) -> &AtomicU64) {
        self.add(counter, 1);
    }
}

/// What an association shares with the server.
pub struct Context<'a, R> {
    pub policy: &'a Policy,
    pub admissions: &'a Admissions,
    pub resolver: &'a R,
    /// Monotonic milliseconds for the admission windows.
    pub now_ms: &'a (dyn Fn() -> u64 + Sync),
    pub shutdown: &'a CancellationToken,
}

/// The authenticated open.
pub struct Session {
    pub subject: String,
    pub claims: Claims,
    /// The token's `exp` as an instant: no lease outlives it.
    pub token_expires: Instant,
    pub family: Family,
}

/// The WebSocket as the association uses it.
pub trait Messages:
    Stream<Item = Result<Message, WsError>> + Sink<Message, Error = WsError> + Unpin + Send
{
}

impl<C> Messages for C where
    C: Stream<Item = Result<Message, WsError>> + Sink<Message, Error = WsError> + Unpin + Send
{
}

/// Runs the association until the client closes, the socket fails, shutdown or the idle timeout,
/// and returns how it ended with the WebSocket, for the caller's close.
pub async fn run<M: Messages, R: Resolve, P: PeerSocket>(
    ws: M,
    cx: &Context<'_, R>,
    session: &Session,
    socket: &P,
    tallies: Tallies<'_>,
) -> (End, M) {
    let (mut sink, mut stream) = ws.split();
    let leases = Mutex::new(Leases::default());
    let queue = ToClient::default();
    let activity = Activity::new();
    let idle_timeout = Duration::from_millis(cx.policy.limits.idle_timeout_ms.into());
    let sender = Sender {
        cx,
        session,
        socket,
        leases: &leases,
        tallies,
    };
    let end = tokio::select! {
        biased;
        () = cx.shutdown.cancelled() => SHUTDOWN,
        end = outbound(&mut stream, &sender, &activity) => end,
        end = inbound(socket, &leases, &queue, tallies, &activity) => end,
        end = deliver(&mut sink, &queue) => end,
        end = activity.idle(idle_timeout) => end,
    };
    let ws = sink.reunite(stream).expect("both halves of one WebSocket");
    (end, ws)
}

/// The close code for a relay end: a relay code above [`RELAY_CLOSE_BASE`], or 1008 for a
/// protocol violation.
pub fn close_code(end: End) -> Option<CloseCode> {
    match end {
        End::Reset(code, _) => Some(CloseCode::Library(RELAY_CLOSE_BASE + code)),
        End::Protocol(_) => Some(CloseCode::Policy),
        End::Fin | End::PeerClosed(_) | End::Lost => None,
    }
}

/// Reads client messages until the client closes or breaks the protocol.
async fn outbound<S, R: Resolve, P: PeerSocket>(
    stream: &mut S,
    sender: &Sender<'_, R, P>,
    activity: &Activity,
) -> End
where
    S: Stream<Item = Result<Message, WsError>> + Unpin,
{
    loop {
        let bytes = match stream.next().await {
            Some(Ok(Message::Binary(bytes))) => bytes,
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(frame))) => return peer_closed(frame.map(|f| f.code)),
            Some(Ok(_)) => return PROTOCOL,
            Some(Err(error)) => return crate::websocket::read_failure(error),
            None => return End::Lost,
        };
        activity.touch();
        if let Err(end) = sender.send(&bytes).await {
            return end;
        }
    }
}

/// A client close with 1000 is the association's normal end; any other is carrier loss.
fn peer_closed(code: Option<CloseCode>) -> End {
    match code {
        Some(CloseCode::Normal) => End::PeerClosed("client-close"),
        _ => End::PeerClosed("carrier-loss"),
    }
}

struct Sender<'a, R, P> {
    cx: &'a Context<'a, R>,
    session: &'a Session,
    socket: &'a P,
    leases: &'a Mutex<Leases>,
    tallies: Tallies<'a>,
}

impl<R: Resolve, P: PeerSocket> Sender<'_, R, P> {
    /// Sends one outbound message, or drops it. Only a malformed message is an error.
    async fn send(&self, message: &[u8]) -> Result<(), End> {
        let frame = wire::parse_outbound(message).map_err(|_| PROTOCOL)?;
        if !self.session.family.reaches(frame.peer.ip()) {
            return Err(PROTOCOL);
        }
        let peer = canonical(frame.peer);
        let subject = &self.session.subject;
        let window = self
            .cx
            .admissions
            .datagram(subject, frame.payload.len(), (self.cx.now_ms)());
        if window.is_err() {
            self.tallies.one(|tally| &tally.rate_limited);
            return Ok(());
        }
        if lock(self.leases).live(peer, Instant::now()) {
            let sent = self.socket.send_to(frame.payload, peer).await;
            self.sent(peer, frame.payload.len(), sent, None);
            return Ok(());
        }
        let names: Vec<String> = frame.names.iter().map(|name| (*name).to_owned()).collect();
        self.admit(peer, &names, frame.payload).await
    }

    /// The first datagram to `peer` while it holds no live lease. Past the token's expiry no lease
    /// can be installed, so the datagram is dropped before any lookup or attempt.
    async fn admit(&self, peer: SocketAddr, names: &[String], payload: &[u8]) -> Result<(), End> {
        if self.session.token_expires <= Instant::now() {
            self.tallies.one(|tally| &tally.expired);
            return Ok(());
        }
        if lock(self.leases).full(Instant::now()) {
            self.tallies.one(|tally| &tally.lease_overflow);
            return Ok(());
        }
        let subject = &self.session.subject;
        if self
            .cx
            .admissions
            .attempt(subject, (self.cx.now_ms)())
            .is_err()
        {
            self.tallies.one(|tally| &tally.rate_limited);
            return Ok(());
        }
        let Ok(requested) = canonical_destination(&peer.ip().to_string(), Some(peer.port().into()))
        else {
            self.tallies.one(|tally| &tally.denied);
            return Ok(());
        };
        let limits = &self.cx.policy.limits;
        let deadline = Instant::now() + Duration::from_millis(limits.connect_timeout_ms.into());
        let admission = self
            .cx
            .policy
            .admit_datagram(
                &self.session.claims,
                &requested,
                names,
                self.cx.resolver,
                deadline,
            )
            .await;
        let admitted = match admission {
            Ok(admitted) => admitted,
            Err(TcpErrorCode::Protocol) => return Err(PROTOCOL),
            Err(_) => {
                self.tallies.one(|tally| &tally.denied);
                return Ok(());
            }
        };
        let now = Instant::now();
        let expires = leases::expiry(self.session.token_expires, admitted.expires, now);
        if expires <= now {
            self.tallies.one(|tally| &tally.expired);
            return Ok(());
        }
        let sent = self.socket.send_to(payload, admitted.peer).await;
        self.sent(admitted.peer, payload.len(), sent, Some(expires));
        Ok(())
    }

    /// Counts a send. A successful one installs the lease of a new peer (`expires`) or restarts the
    /// idle bound of a leased one; a failed one installs nothing.
    fn sent(
        &self,
        peer: SocketAddr,
        bytes: usize,
        sent: io::Result<usize>,
        expires: Option<Instant>,
    ) {
        if sent.is_err() {
            self.tallies.one(|tally| &tally.send_failed);
            return;
        }
        let now = Instant::now();
        let mut leases = lock(self.leases);
        match expires {
            Some(expires) => leases.install(peer, expires, now),
            None => leases.sent(peer, now),
        }
        drop(leases);
        self.tallies.one(|tally| &tally.sent);
        self.tallies.add(|tally| &tally.sent_bytes, bytes as u64);
    }
}

/// Receives from the socket and queues what a live lease admits.
async fn inbound<P: PeerSocket>(
    socket: &P,
    leases: &Mutex<Leases>,
    queue: &ToClient,
    tallies: Tallies<'_>,
    activity: &Activity,
) -> End {
    let mut buffer = vec![0; RECEIVE_BUFFER_BYTES];
    loop {
        let (length, from) = match socket.recv_from(&mut buffer).await {
            Ok(received) => received,
            Err(error) if transient(&error) => continue,
            Err(_) => return TARGET_RESET,
        };
        let from = canonical(from);
        // No UDP socket delivers more than its peer family's maximum; the length check only keeps
        // the frame within what the client accepts, so it shares the unleased count.
        if length > wire::max_payload(from.ip()) || !lock(leases).live(from, Instant::now()) {
            tallies.one(|tally| &tally.unleased);
            continue;
        }
        activity.touch();
        if !queue.push(wire::inbound_capacity(length), || {
            wire::inbound(from, &buffer[..length])
        }) {
            tallies.one(|tally| &tally.to_client_dropped);
            continue;
        }
        tallies.one(|tally| &tally.received);
        tallies.add(|tally| &tally.received_bytes, length as u64);
    }
}

/// Errors a later receive can recover from: an ICMP report for an earlier send, or a signal.
fn transient(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::Interrupted
            | io::ErrorKind::WouldBlock
    )
}

/// Writes queued inbound frames to the client, one at a time. Each stays charged to the queue
/// until the carrier has taken it.
async fn deliver<K>(sink: &mut K, queue: &ToClient) -> End
where
    K: Sink<Message, Error = WsError> + Unpin,
{
    loop {
        let (frame, charge) = queue.pop().await;
        let written = sink.send(Message::Binary(frame)).await;
        queue.release(charge);
        if written.is_err() {
            return End::Lost;
        }
    }
}

/// An IPv4-mapped peer is its IPv4 address: leases and frames name each peer once.
fn canonical(peer: SocketAddr) -> SocketAddr {
    SocketAddr::new(peer.ip().to_canonical(), peer.port())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Inbound frames waiting for the client and the one being written, bounded by
/// [`TO_CLIENT_RECORDS`] and [`TO_CLIENT_BYTES`].
#[derive(Default)]
struct ToClient {
    state: Mutex<Queued>,
    ready: Notify,
}

#[derive(Default)]
struct Queued {
    /// Each frame with the bytes it was charged.
    frames: VecDeque<(Bytes, usize)>,
    /// Records and bytes charged: the queued frames and the one being written.
    records: usize,
    bytes: usize,
}

impl ToClient {
    /// Builds and queues a frame of `charge` bytes, or refuses it whole, unbuilt, when either bound
    /// would be passed. The frame is built outside the lock, already charged.
    fn push(&self, charge: usize, build: impl FnOnce() -> Bytes) -> bool {
        if !self.charge(charge) {
            return false;
        }
        let frame = build();
        lock(&self.state).frames.push_back((frame, charge));
        self.ready.notify_one();
        true
    }

    /// Charges one frame of `charge` bytes, unless either bound would be passed.
    fn charge(&self, charge: usize) -> bool {
        let mut state = lock(&self.state);
        if state.records >= TO_CLIENT_RECORDS || state.bytes + charge > TO_CLIENT_BYTES {
            return false;
        }
        state.records += 1;
        state.bytes += charge;
        true
    }

    /// The next frame and its charge, which stays held until [`ToClient::release`].
    async fn pop(&self) -> (Bytes, usize) {
        loop {
            let notified = self.ready.notified();
            if let Some(next) = lock(&self.state).frames.pop_front() {
                return next;
            }
            notified.await;
        }
    }

    /// The carrier took (or failed) a popped frame.
    fn release(&self, charge: usize) {
        let mut state = lock(&self.state);
        state.records -= 1;
        state.bytes -= charge;
    }
}

/// The last client or accepted peer datagram, for the association's idle timeout.
struct Activity {
    last: Mutex<Instant>,
}

impl Activity {
    fn new() -> Activity {
        Activity {
            last: Mutex::new(Instant::now()),
        }
    }

    fn touch(&self) {
        *lock(&self.last) = Instant::now();
    }

    /// Ends after `timeout` without activity; never with a zero timeout (`idleTimeoutMs: 0`).
    async fn idle(&self, timeout: Duration) -> End {
        if timeout.is_zero() {
            return std::future::pending().await;
        }
        loop {
            let deadline = *lock(&self.last) + timeout;
            tokio::time::sleep_until(deadline).await;
            if *lock(&self.last) + timeout <= Instant::now() {
                return IDLE_TIMEOUT;
            }
        }
    }
}

#[cfg(test)]
#[path = "association_tests.rs"]
mod tests;
