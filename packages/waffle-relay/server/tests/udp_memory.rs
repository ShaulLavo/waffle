//! A UDP association whose client stops reading stays within what the startup budget charges it:
//! [`ASSOCIATION_BYTES`] beside its WebSocket's write buffer and read buffer. A counting allocator
//! measures the peak while a leased peer floods the association. The test's own client is built
//! before the measurement starts: its decoder is the browser's memory, not the relay's.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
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
use waffle_relay_server::udp::association::{
    self, Context, PeerSocket, Session, TO_CLIENT_BYTES, Tallies, Tally,
};
use waffle_relay_server::udp::wire::{
    self, DATAGRAM, FAMILY_V4, FAMILY_V6, Family, MAX_IPV4_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES,
};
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
const PEER_V4: IpAddr = IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8));
const PEER_V6: IpAddr = IpAddr::V6(Ipv6Addr::new(0x2001, 0x4860, 0x4860, 0, 0, 0, 0, 0x8888));
const PORT: u16 = 53;
/// The in-memory carrier between the association and a client that never reads: small, so the
/// association's own queue fills, and counted against the budget below.
const CARRIER_BYTES: usize = 4_096;

/// A leased peer `from` sending `remaining` datagrams of `size` bytes, written into the
/// association's read buffer without allocating; then silence.
struct Flood {
    from: IpAddr,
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
        Ok((self.size, SocketAddr::new(self.from, PORT)))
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
    let entry = |peer: IpAddr| DestinationEntry {
        target: Target {
            host: peer.to_string(),
            port: PORT,
        },
        connect: None,
        allow_mail: false,
        udp: true,
    };
    let entries = vec![entry(PEER_V4), entry(PEER_V6)];
    Policy::new(&SECRET, entries, None, Limits::default(), Vec::new()).unwrap()
}

/// A session reaching `peer`'s family.
fn session(peer: IpAddr) -> Session {
    let key = TokenKey::new(&SECRET).unwrap();
    let udp = json!([
        { "host": PEER_V4.to_string(), "port": PORT },
        { "host": PEER_V6.to_string(), "port": PORT },
    ]);
    let claims = json!({ "exp": NOW + 600, "sub": SUBJECT, "udp": udp });
    let minted = token::mint(&key, &claims, NOW).unwrap();
    Session {
        subject: SUBJECT.into(),
        claims: token::verify(&key, &minted, NOW).unwrap(),
        token_expires: Instant::now() + Duration::from_secs(600),
        family: if peer.is_ipv4() {
            Family::V4
        } else {
            Family::V6
        },
    }
}

/// The client's one datagram to `peer`, which leases it.
fn datagram(peer: IpAddr) -> Message {
    let mut message = vec![DATAGRAM];
    message.extend_from_slice(&PORT.to_be_bytes());
    match peer {
        IpAddr::V4(v4) => {
            message.push(FAMILY_V4);
            message.extend_from_slice(&v4.octets());
        }
        IpAddr::V6(v6) => {
            message.push(FAMILY_V6);
            message.extend_from_slice(&v6.octets());
        }
    }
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
    let session = session(flood.from);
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
    let message = datagram(flood.from);
    let (server, client) = tokio::io::duplex(CARRIER_BYTES);
    // The client's decoder takes tungstenite's default 128 KiB read buffer when it is built.
    let mut client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let baseline = LIVE.load(Ordering::SeqCst);
    PEAK.store(baseline, Ordering::SeqCst);
    let config = websocket::config(Route::Udp);
    let server = WebSocketStream::from_raw_socket(server, Role::Server, Some(config)).await;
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

/// The largest payload whose frames fill the to-client queue's bytes `frames` at a time, within
/// what a peer can send. Each fill level peaks with its largest frames.
fn filling(frames: usize) -> usize {
    (TO_CLIENT_BYTES / frames - wire::inbound_capacity(0)).min(MAX_PAYLOAD_BYTES)
}

/// The peer that can send `size` bytes: IPv4 within its limit, IPv6 past it.
fn sender(size: usize) -> IpAddr {
    if size > wire::max_payload(PEER_V4) {
        PEER_V6
    } else {
        PEER_V4
    }
}

/// Floods the association from `from` with `count` datagrams of `size` bytes, checks its peak
/// against `charge`, and returns the datagrams it dropped for the full queue.
async fn within(charge: usize, from: IpAddr, size: usize, count: usize) -> u64 {
    let flood = Flood {
        from,
        size,
        remaining: AtomicUsize::new(count),
    };
    let (peak, dropped) = peak(flood).await;
    println!("{size} B from {from}: peak {peak} of {charge}, {dropped} dropped");
    assert!(peak <= charge, "{size} B: peak {peak} over {charge}");
    dropped
}

/// One test for every flood: the allocator's counters are process-wide, so measurements must not
/// overlap.
#[tokio::test(flavor = "current_thread")]
async fn a_blocked_client_holds_the_association_within_its_budget() {
    // The client sends one small message, so its decoder holds only its read buffer: the decoder's
    // full inbound share is measured in websocket_memory.rs, and counting it here would hide a
    // frame held outside the queue's bound.
    let charge =
        ASSOCIATION_BYTES + Route::Udp.write_buffer_bytes() + READ_BUFFER_BYTES + 2 * CARRIER_BYTES;
    // Large datagrams fill the queue's bytes, three to eight frames at a time, the first at the
    // maximum payload, which only an IPv6 peer can send, and one at IPv4's maximum. The charge
    // counts the frame being written twice, in the queue and as its copy in the write buffer, and
    // a client that never reads leaves only the copy alive, so the peak cannot tell whether that
    // frame stays charged until the carrier takes it. The drop count can: the carrier is smaller
    // than one frame, so the first frame stays in flight and the queue admits exactly `fit`
    // frames, that one included.
    let count = 64;
    let sizes = (3..=8).map(filling).chain([MAX_IPV4_PAYLOAD_BYTES]);
    for size in sizes {
        let fit = TO_CLIENT_BYTES / wire::inbound_capacity(size);
        let dropped = within(charge, sender(size), size, count).await;
        let expected = (count - fit) as u64;
        assert_eq!(
            dropped, expected,
            "{size} B: the in-flight frame was not charged"
        );
    }
    // Single-byte datagrams fill its records. How many the carrier and the write buffer absorb
    // first decides the exact count.
    let dropped = within(charge, PEER_V4, 1, 1_024).await;
    assert!(dropped > 0, "1 B: the queue never filled");
}
