//! The relay reads each request head before Hyper does. Oversized, malformed, slow and truncated
//! heads keep the refusals Hyper gave them, and a WebSocket upgrade still receives the bytes the
//! client sent with its head. Every wait has a hang cap; none asserts a duration.

use std::net::SocketAddr;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use waffle_relay_server::config::ServeConfig;
use waffle_relay_server::log::Logger;
use waffle_relay_server::policy::{Limits, Policy};
use waffle_relay_server::server::{self, MAX_HEAD_BYTES};

const HANG_CAP: Duration = Duration::from_secs(20);
const ORIGIN: &str = "https://app.example";
/// A pause between fragments, so the relay reads each one on its own.
const PAUSE: Duration = Duration::from_millis(30);

struct Relay {
    address: SocketAddr,
    shutdown: CancellationToken,
    task: JoinHandle<Result<(), String>>,
    writer: JoinHandle<()>,
    log: JoinHandle<()>,
}

impl Relay {
    async fn start(header_timeout_ms: u32) -> Relay {
        let limits = Limits {
            header_timeout_ms,
            ..Limits::default()
        };
        let policy =
            Policy::new(&[1; 32], Vec::new(), None, limits, vec![ORIGIN.to_owned()]).unwrap();
        let config = ServeConfig {
            listen: "127.0.0.1:0".parse().unwrap(),
            diagnostics: None,
            policy,
            nameservers: vec!["127.0.0.1:9".parse().unwrap()],
            webtransport: None,
            dev_token: None,
        };
        let (output, log) = tokio::io::duplex(4096);
        let (logger, writer) = Logger::start(output);
        let shutdown = CancellationToken::new();
        let task = tokio::spawn({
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
        // Keep draining the log so the relay never blocks on it.
        let log = tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        Relay {
            address,
            shutdown,
            task,
            writer,
            log,
        }
    }

    async fn stop(self) {
        self.shutdown.cancel();
        self.task.await.unwrap().unwrap();
        self.writer.await.unwrap();
        self.log.await.unwrap();
    }
}

/// Everything the relay sends until it closes the connection.
async fn reply(client: &mut TcpStream) -> Vec<u8> {
    let mut reply = Vec::new();
    tokio::time::timeout(HANG_CAP, client.read_to_end(&mut reply))
        .await
        .expect("the relay did not close the connection")
        .unwrap();
    reply
}

async fn send(relay: &Relay, bytes: &[u8]) -> TcpStream {
    let mut client = TcpStream::connect(relay.address).await.unwrap();
    client.write_all(bytes).await.unwrap();
    client
}

fn status_line(reply: &[u8]) -> &[u8] {
    let end = reply
        .iter()
        .position(|&byte| byte == b'\r')
        .unwrap_or(reply.len());
    &reply[..end]
}

#[tokio::test]
async fn a_head_that_reaches_the_limit_is_refused_with_431() {
    let relay = Relay::start(5000).await;
    let mut head = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Fill: ".to_vec();
    head.resize(MAX_HEAD_BYTES, b'a');
    let mut client = send(&relay, &head).await;
    let reply = reply(&mut client).await;
    assert_eq!(
        status_line(&reply),
        b"HTTP/1.1 431 Request Header Fields Too Large"
    );
    relay.stop().await;
}

#[tokio::test]
async fn a_head_just_under_the_limit_is_served() {
    let relay = Relay::start(5000).await;
    let mut head = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Fill: ".to_vec();
    head.resize(MAX_HEAD_BYTES - 4, b'a');
    head.extend(b"\r\n\r\n");
    let mut client = send(&relay, &head).await;
    assert_eq!(status_line(&reply(&mut client).await), b"HTTP/1.1 200 OK");
    relay.stop().await;
}

#[tokio::test]
async fn a_malformed_head_is_refused_with_400() {
    let relay = Relay::start(5000).await;
    let mut client = send(&relay, b"GET /healthz HTTP/1.1\r\nBad Header: a\r\n\r\n").await;
    assert_eq!(
        status_line(&reply(&mut client).await),
        b"HTTP/1.1 400 Bad Request"
    );
    relay.stop().await;
}

/// Like Hyper, the relay parses a fragment after the first only once it holds a blank line. A
/// malformed header in a later fragment, then EOF, closes without a reply; the same header followed
/// by the blank line gets 400. A malformed first read gets 400 even when EOF follows it.
#[tokio::test]
async fn a_malformed_later_fragment_is_judged_only_at_the_blank_line() {
    let relay = Relay::start(5000).await;
    let cases: [(&[u8], &[u8]); 2] = [(b"", b""), (b"\r\n", b"HTTP/1.1 400 Bad Request")];
    for (end, expected) in cases {
        let mut client = send(&relay, b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n").await;
        tokio::time::sleep(PAUSE).await;
        client.write_all(b"Bad Header: x\r\n").await.unwrap();
        tokio::time::sleep(PAUSE).await;
        client.write_all(end).await.unwrap();
        if end.is_empty() {
            client.shutdown().await.unwrap();
        }
        assert_eq!(status_line(&reply(&mut client).await), expected);
    }
    let mut client = send(&relay, b"GET /healthz HTTP/1.1\r\nBad Header: x\r\n").await;
    client.shutdown().await.unwrap();
    assert_eq!(
        status_line(&reply(&mut client).await),
        b"HTTP/1.1 400 Bad Request"
    );
    relay.stop().await;
}

#[tokio::test]
async fn a_head_cut_off_by_eof_closes_without_a_reply() {
    let relay = Relay::start(5000).await;
    let mut client = send(&relay, b"GET /healthz HTTP/1.1\r\nHost: local").await;
    client.shutdown().await.unwrap();
    assert_eq!(reply(&mut client).await, b"");
    relay.stop().await;
}

#[tokio::test]
async fn a_head_still_partial_at_the_deadline_closes_without_a_reply() {
    let relay = Relay::start(200).await;
    let mut client = send(&relay, b"GET /healthz HTTP/1.1\r\nHost: local").await;
    assert_eq!(reply(&mut client).await, b"");
    relay.stop().await;
}

/// The head arrives in pieces and the client's first WebSocket frame arrives in the same write as
/// its end. The relay answers that frame (a malformed open) with a `protocol` refusal, which it can
/// only do if the frame reached the WebSocket after the head was replayed to Hyper.
#[tokio::test]
async fn an_upgrade_receives_the_bytes_sent_with_its_head() {
    let relay = Relay::start(5000).await;
    let head = format!(
        "GET /v1/tcp HTTP/1.1\r\nHost: localhost\r\nOrigin: {ORIGIN}\r\nConnection: Upgrade\r\n\
         Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    );
    let (start, end) = head.as_bytes().split_at(40);
    let mut client = send(&relay, start).await;
    tokio::time::sleep(PAUSE).await;
    // A masked text frame holding `{}`, with a zero mask.
    let mut rest = end.to_vec();
    rest.extend([0x81, 0x82, 0, 0, 0, 0, b'{', b'}']);
    client.write_all(&rest).await.unwrap();

    let expected = br#""code":"protocol""#;
    let mut received = Vec::new();
    let found = tokio::time::timeout(HANG_CAP, async {
        let mut chunk = [0; 1024];
        while !contains(&received, expected) {
            let count = client.read(&mut chunk).await.unwrap();
            assert_ne!(count, 0, "closed before the refusal: {received:?}");
            received.extend(&chunk[..count]);
        }
    })
    .await;
    assert!(found.is_ok(), "no refusal reply: {received:?}");
    assert_eq!(status_line(&received), b"HTTP/1.1 101 Switching Protocols");
    assert!(contains(&received, br#""ok":false"#));
    assert!(contains(
        &received,
        b"sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n"
    ));
    drop(client);
    relay.stop().await;
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}
