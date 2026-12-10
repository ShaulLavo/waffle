//! The WebSocket decoder's inbound memory stays within what the startup budget charges a lease for
//! it, for the carrier's configuration on each route. A counting allocator measures the peak while the decoder
//! reads, over a real loopback socket so no in-memory transport buffer is counted.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::Role;
use waffle_relay_server::destination::Target;
use waffle_relay_server::policy::{DestinationEntry, Limits, Policy};
use waffle_relay_server::protocol::MAX_OPEN_BYTES;
use waffle_relay_server::server::{self, MAX_HEAD_BYTES};
use waffle_relay_server::websocket::{self, Route};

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

/// One masked client frame. The mask is zero, so the payload goes out as is.
fn frame(opcode: u8, fin: bool, payload_len: usize, payload: &[u8]) -> Vec<u8> {
    let mut bytes = vec![if fin { 0x80 } else { 0 } | opcode];
    match payload_len {
        0..=125 => bytes.push(0x80 | payload_len as u8),
        126..=65535 => {
            bytes.push(0x80 | 126);
            bytes.extend((payload_len as u16).to_be_bytes());
        }
        _ => {
            bytes.push(0x80 | 127);
            bytes.extend((payload_len as u64).to_be_bytes());
        }
    }
    bytes.extend([0; 4]);
    bytes.extend(payload);
    bytes
}

/// Sends `wire` to a decoder with the carrier's configuration for `route`, reads until it stalls,
/// and returns the decoder's peak memory above what was live before the first byte, with the last
/// message read still held.
async fn peak(route: Route, wire: Vec<u8>) -> usize {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let (server, _) = listener.accept().await.unwrap();
    let mut ws =
        WebSocketStream::from_raw_socket(server, Role::Server, Some(websocket::config(route)))
            .await;
    let mut held = Vec::new();
    let baseline = LIVE.load(Ordering::SeqCst);
    PEAK.store(baseline, Ordering::SeqCst);
    let writing = async {
        client.write_all(&wire).await.unwrap();
        client
    };
    let reading = async {
        while let Ok(Some(message)) =
            tokio::time::timeout(Duration::from_millis(500), ws.next()).await
        {
            held.push(message.map(|message| message.len()));
            if held.last().is_some_and(Result::is_err) {
                break;
            }
        }
    };
    let (client, ()) = tokio::join!(writing, reading);
    let peak = PEAK.load(Ordering::SeqCst) - baseline;
    drop((client, ws));
    peak
}

/// The decoder's share of the pre-auth charge `server::budget` reports for a lease on `route`: the
/// charge less the lease's request head, the route's WebSocket write buffer and open reply. The
/// charge covers the larger route, so the smaller one's share is its own decoder bound.
fn decoder_charge(route: Route) -> usize {
    let entry = DestinationEntry {
        target: Target {
            host: "db.example".into(),
            port: 5432,
        },
        connect: None,
        allow_mail: false,
        udp: false,
    };
    let policy = Policy::new(&[1; 32], vec![entry], None, Limits::default(), Vec::new()).unwrap();
    let pre_auth = server::budget(&policy, None).pre_auth_bytes as usize;
    let charge = pre_auth - MAX_HEAD_BYTES - route.write_buffer_bytes() - MAX_OPEN_BYTES;
    assert!(charge >= route.inbound_bytes());
    route.inbound_bytes()
}

/// One test for both routes: the allocator's counters are process-wide, so measurements must not
/// overlap.
#[tokio::test(flavor = "current_thread")]
async fn the_decoder_stays_within_its_inbound_budget() {
    within_budget(Route::Tcp).await;
    within_budget(Route::Udp).await;
}

async fn within_budget(route: Route) {
    let charge = decoder_charge(route);
    let max_message = route.max_message_bytes();
    let full = vec![7; max_message];
    // One maximum message in one frame.
    let single = frame(0x2, true, max_message, &full);
    // A fragmented message one byte short of the limit, collected one byte at a time so the
    // collector grows through every capacity step, then a maximum continuation frame that is
    // reserved in full and only partly sent while the fragments are still held.
    let mut fragmented = frame(0x2, false, 1, &[7]);
    for _ in 1..max_message - 1 {
        fragmented.extend(frame(0x0, false, 1, &[7]));
    }
    fragmented.extend(&frame(0x0, true, max_message, &full)[..max_message / 2]);
    // A complete fragmented message of the maximum size, collected one byte at a time and held.
    let mut collected = frame(0x2, false, 1, &[7]);
    for _ in 1..max_message - 1 {
        collected.extend(frame(0x0, false, 1, &[7]));
    }
    collected.extend(frame(0x0, true, 1, &[7]));
    for (name, wire) in [
        ("single", single),
        ("fragmented", fragmented),
        ("collected", collected),
    ] {
        let peak = peak(route, wire).await;
        println!("{route:?} {name}: peak {peak} of {charge}");
        assert!(peak <= charge, "{name}: peak {peak} over {charge}");
    }
}
