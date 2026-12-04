use std::alloc::{GlobalAlloc, Layout, System};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;
use waffle_relay_server::config::ServeConfig;
use waffle_relay_server::log::Logger;
use waffle_relay_server::policy::{Limits, Policy};
use waffle_relay_server::server;

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static LIVE_8_KIB: AtomicUsize = AtomicUsize::new(0);
static LIVE_16_KIB: AtomicUsize = AtomicUsize::new(0);

fn sized_allocation(size: usize) -> Option<&'static AtomicUsize> {
    match size {
        8192 => Some(&LIVE_8_KIB),
        16384 => Some(&LIVE_16_KIB),
        _ => None,
    }
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            LIVE.fetch_add(layout.size(), Relaxed);
            if let Some(count) = sized_allocation(layout.size()) {
                count.fetch_add(1, Relaxed);
            }
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        if let Some(count) = sized_allocation(layout.size()) {
            count.fetch_sub(1, Relaxed);
        }
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

const CONNECTIONS: usize = 32;
const HEAD_BYTES: usize = 8 * 1024;

async fn health(address: SocketAddr) {
    let mut client = TcpStream::connect(address).await.unwrap();
    client
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .unwrap();
    assert_ok(client).await;
}

async fn assert_ok(mut client: TcpStream) {
    let mut response = Vec::new();
    client.read_to_end(&mut response).await.unwrap();
    assert!(response.starts_with(b"HTTP/1.1 200 "));
}

async fn partial_heads() -> [(usize, usize, usize); 3] {
    let config = ServeConfig {
        listen: "127.0.0.1:0".parse().unwrap(),
        diagnostics: None,
        policy: Policy::new(&[1; 32], Vec::new(), None, Limits::default(), Vec::new()).unwrap(),
        nameservers: vec!["127.0.0.1:9".parse().unwrap()],
        webtransport: None,
        dev_token: None,
    };
    let (output, log) = tokio::io::duplex(4096);
    let (logger, writer) = Logger::start(output);
    let shutdown = CancellationToken::new();
    let relay = tokio::spawn({
        let shutdown = shutdown.clone();
        async move { server::run(config, &logger, shutdown.cancelled()).await }
    });
    let mut lines = BufReader::new(log).lines();
    let ready: serde_json::Value =
        serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    let address = SocketAddr::new(
        ready["listen"]["host"].as_str().unwrap().parse().unwrap(),
        u16::try_from(ready["listen"]["port"].as_u64().unwrap()).unwrap(),
    );
    let mut clients = Vec::with_capacity(CONNECTIONS);
    let prefix = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Fill: ";
    let mut head = [b'a'; HEAD_BYTES];
    head[..prefix.len()].copy_from_slice(prefix);

    // A completed request on the same listener lets the preceding connections be accepted and
    // polled. The clients stay open through both samples, then prove their partial heads survive.
    health(address).await;
    let base = snapshot();
    for _ in 0..CONNECTIONS {
        clients.push(TcpStream::connect(address).await.unwrap());
    }
    health(address).await;
    let idle = snapshot();
    for client in &mut clients {
        client.write_all(&head).await.unwrap();
    }
    health(address).await;
    let partial = snapshot();
    for mut client in clients {
        client.write_all(b"\r\n\r\n").await.unwrap();
        assert_ok(client).await;
    }
    shutdown.cancel();
    relay.await.unwrap().unwrap();
    writer.await.unwrap();
    [base, idle, partial]
}

fn snapshot() -> (usize, usize, usize) {
    (
        LIVE.load(Relaxed),
        LIVE_8_KIB.load(Relaxed),
        LIVE_16_KIB.load(Relaxed),
    )
}

#[tokio::test(flavor = "current_thread")]
async fn partial_heads_only_hold_received_bytes_and_connection_state() {
    let [base, idle, partial] = tokio::time::timeout(Duration::from_secs(20), partial_heads())
        .await
        .expect("relay did not complete the pre-auth fixture");
    let idle_bytes = (idle.0 - base.0) / CONNECTIONS;
    let partial_bytes = (partial.0 - base.0) / CONNECTIONS;
    println!("base={base:?} idle={idle:?} partial={partial:?} bytes/connection={partial_bytes}");
    // Leave room for the TCP handles, Tokio tasks, lease and the header timer.
    assert!(
        idle_bytes < HEAD_BYTES,
        "idle connection retained {idle_bytes} bytes"
    );
    assert!(
        (HEAD_BYTES..2 * HEAD_BYTES).contains(&partial_bytes),
        "partial head retained {partial_bytes} bytes per connection"
    );
}
