//! A UDP association whose client stops reading stays within what the startup budget charges it:
//! [`ASSOCIATION_BYTES`] beside its WebSocket's write buffer and read buffer. A counting allocator
//! measures the peak while a leased peer floods the association.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures_util::SinkExt;
use serde_json::json;
use tokio::time::Instant;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::Role;
use tokio_util::sync::CancellationToken;
use waffle_relay_server::admission::Admissions;
use waffle_relay_server::destination::Target;
use waffle_relay_server::policy::{DestinationEntry, Limits, Policy};
use waffle_relay_server::resolver::{Answer, Family as DnsFamily, Resolve};
use waffle_relay_server::token::{self, TokenKey};
use waffle_relay_server::udp::ASSOCIATION_BYTES;
use waffle_relay_server::udp::association::{self, Context, PeerSocket, Session, Tallies, Tally};
use waffle_relay_server::udp::wire::{DATAGRAM, FAMILY_V4, Family, MAX_PAYLOAD_BYTES};
use waffle_relay_server::websocket::{self, READ_BUFFER_BYTES, Route};

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), Ordering::SeqCst) + layout.size();
        PEAK.fetch_max(live, Ordering::SeqCst);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::SeqCst);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

const SECRET: [u8; 32] = [9; 32];
const NOW: i64 = 1_000;
const SUBJECT: &str = "udp-memory";
const PEER: [u8; 4] = [8, 8, 8, 8];
const PORT: u16 = 53;
/// The in-memory carrier between the association and a client that never reads: small, so the
/// association's own queue fills, and counted against the budget below.
const CARRIER_BYTES: usize = 4_096;

/// A leased peer sending `remaining` datagrams of `size` bytes, written into the association's
/// read buffer without allocating; then silence.
struct Flood {
    size: usize,
    remaining: AtomicUsize,
}

impl PeerSocket for Flood {
    async fn send_to(&self, payload: &[u8], _peer: SocketAddr) -> io::Result<usize> {
        Ok(payload.len())
    }

    async fn recv_from(&self, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        // Every datagram lets delivery run, so one frame is always being written.
        tokio::task::yield_now().await;
        if self.remaining.load(Ordering::SeqCst) == 0 {
            return std::future::pending().await;
        }
        self.remaining.fetch_sub(1, Ordering::SeqCst);
        buffer[..self.size].fill(7);
        Ok((self.size, SocketAddr::from((PEER, PORT))))
    }
}

/// Literal peers only.
struct NoNames;

impl Resolve for NoNames {
    async fn lookup(&self, _name: &str, _family: DnsFamily) -> Answer {
        Answer::lasting(Vec::new(), 0)
    }
}

fn policy() -> Policy {
    let entry = DestinationEntry {
        target: Target {
            host: "8.8.8.8".into(),
            port: PORT,
        },
        connect: None,
        allow_mail: false,
        udp: true,
    };
    Policy::new(&SECRET, vec![entry], None, Limits::default(), Vec::new()).unwrap()
}

fn session() -> Session {
    let key = TokenKey::new(&SECRET).unwrap();
    let claims =
        json!({ "exp": NOW + 600, "sub": SUBJECT, "udp": [{ "host": "8.8.8.8", "port": PORT }] });
    let minted = token::mint(&key, &claims, NOW).unwrap();
    Session {
        subject: SUBJECT.into(),
        claims: token::verify(&key, &minted, NOW).unwrap(),
        token_expires: Instant::now() + Duration::from_secs(600),
        family: Family::V4,
    }
}

/// The client's one datagram to the peer, which leases it.
fn datagram() -> Message {
    let mut message = vec![DATAGRAM];
    message.extend_from_slice(&PORT.to_be_bytes());
    message.push(FAMILY_V4);
    message.extend_from_slice(&PEER);
    message.push(0);
    message.extend_from_slice(b"q");
    Message::binary(message)
}

/// Runs one association while `flood` fills it, and returns its peak memory above what was live
/// before it started, with the datagrams it dropped for the full queue.
async fn peak(flood: Flood) -> (usize, u64) {
    let policy = policy();
    let admissions = Admissions::new(&policy.limits);
    let _held = admissions.subject(SUBJECT, 0).unwrap();
    let shutdown = CancellationToken::new();
    let session = session();
    let (local, total) = (Tally::default(), Tally::default());
    let now_ms = || 0;
    let cx = Context {
        policy: &policy,
        admissions: &admissions,
        resolver: &NoNames,
        now_ms: &now_ms,
        shutdown: &shutdown,
    };
    let tallies = Tallies {
        local: &local,
        total: &total,
    };
    let message = datagram();
    let baseline = LIVE.load(Ordering::SeqCst);
    PEAK.store(baseline, Ordering::SeqCst);
    let (server, client) = tokio::io::duplex(CARRIER_BYTES);
    let config = websocket::config(Route::Udp);
    let server = WebSocketStream::from_raw_socket(server, Role::Server, Some(config)).await;
    let mut client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let running = association::run(server, &cx, &session, &flood, tallies);
    let driving = async {
        client.send(message).await.unwrap();
        // The client never reads: wait for the flood to end against the full queue.
        while flood.remaining.load(Ordering::SeqCst) > 0 {
            tokio::task::yield_now().await;
        }
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
        shutdown.cancel();
    };
    let ((_end, server), ()) = tokio::join!(running, driving);
    let peak = PEAK.load(Ordering::SeqCst) - baseline;
    drop((server, client));
    (peak, local.snapshot().to_client_dropped)
}

/// One test for both floods: the allocator's counters are process-wide, so measurements must not
/// overlap.
#[tokio::test(flavor = "current_thread")]
async fn a_blocked_client_holds_the_association_within_its_budget() {
    // The client sends one small message, so its decoder holds only its read buffer: the decoder's
    // full inbound share is measured in websocket_memory.rs, and counting it here would hide a
    // frame held outside the queue's bound.
    let charge =
        ASSOCIATION_BYTES + Route::Udp.write_buffer_bytes() + READ_BUFFER_BYTES + 2 * CARRIER_BYTES;
    // Maximum datagrams fill the queue's bytes; single-byte ones fill its records.
    for (name, size, count) in [("maximum", MAX_PAYLOAD_BYTES, 64), ("small", 1, 1_024)] {
        let flood = Flood {
            size,
            remaining: AtomicUsize::new(count),
        };
        let (peak, dropped) = peak(flood).await;
        println!("{name}: peak {peak} of {charge}, {dropped} dropped");
        assert!(dropped > 0, "{name}: the queue never filled");
        assert!(peak <= charge, "{name}: peak {peak} over {charge}");
    }
}
