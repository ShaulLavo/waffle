//! One association over a real WebSocket pipe, with a fake peer socket and a stub resolver, so
//! public peers, failed sends and TTLs are under the test's control. Time is paused.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicUsize};

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::io::DuplexStream;
use tokio::sync::mpsc;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role};

use super::*;
use crate::destination::Target;
use crate::policy::{DestinationEntry, Limits};
use crate::resolver::{Answer, Family as DnsFamily};
use crate::token::{self, TokenKey};
use crate::udp::wire::{MAX_INBOUND_HEADER, MAX_PAYLOAD_BYTES};
use crate::websocket::{self, Route};

const SECRET: [u8; 32] = [9; 32];
const NOW: i64 = 1_000;
const SUBJECT: &str = "udp-test";
const DNS: u16 = 53;
const GRANTED: &str = "8.8.8.8";
const NAMED: &str = "dns.example";
const NAMED_PEER: &str = "8.8.4.4";
const V6: &str = "2001:4860:4860::8888";

type Client = WebSocketStream<DuplexStream>;

/// Records every send and fails them while `failing` is set; inbound datagrams come from `inbound`.
struct FakeSocket {
    sent: Mutex<Vec<(SocketAddr, usize)>>,
    sends: Notify,
    failing: AtomicBool,
    inbound: tokio::sync::Mutex<mpsc::UnboundedReceiver<(SocketAddr, Vec<u8>)>>,
}

impl FakeSocket {
    fn new() -> (FakeSocket, mpsc::UnboundedSender<(SocketAddr, Vec<u8>)>) {
        let (sender, receiver) = mpsc::unbounded_channel();
        let socket = FakeSocket {
            sent: Mutex::default(),
            sends: Notify::new(),
            failing: AtomicBool::new(false),
            inbound: tokio::sync::Mutex::new(receiver),
        };
        (socket, sender)
    }

    fn sent(&self) -> Vec<(SocketAddr, usize)> {
        lock(&self.sent).clone()
    }
}

impl PeerSocket for FakeSocket {
    async fn send_to(&self, payload: &[u8], peer: SocketAddr) -> io::Result<usize> {
        if self.failing.load(Ordering::SeqCst) {
            return Err(io::ErrorKind::HostUnreachable.into());
        }
        lock(&self.sent).push((peer, payload.len()));
        self.sends.notify_one();
        Ok(payload.len())
    }

    async fn recv_from(&self, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        let mut inbound = self.inbound.lock().await;
        let Some((from, bytes)) = inbound.recv().await else {
            return std::future::pending().await;
        };
        buffer[..bytes.len()].copy_from_slice(&bytes);
        Ok((bytes.len(), from))
    }
}

/// A name answering one IPv4 address with a TTL at once, and no IPv6 address after a delay (with
/// the same TTL); counts lookups.
#[derive(Default)]
struct Zone {
    names: HashMap<&'static str, (&'static str, u32, Duration)>,
    lookups: AtomicUsize,
}

impl Resolve for Zone {
    async fn lookup(&self, name: &str, family: DnsFamily) -> Answer {
        self.lookups.fetch_add(1, Ordering::SeqCst);
        let Some(&(address, ttl, delay)) = self.names.get(name) else {
            return Answer::lasting(Vec::new(), 0);
        };
        let list = match family {
            DnsFamily::V4 => vec![address.parse::<IpAddr>().unwrap()],
            DnsFamily::V6 => {
                tokio::time::sleep(delay).await;
                Vec::new()
            }
        };
        Answer::lasting(list, ttl)
    }
}

fn entry(host: &str, port: u16, udp: bool) -> DestinationEntry {
    DestinationEntry {
        target: Target {
            host: host.into(),
            port,
        },
        connect: None,
        allow_mail: false,
        udp,
    }
}

fn policy(limits: Limits, extra: Vec<DestinationEntry>) -> Policy {
    let mut entries = vec![
        entry(GRANTED, DNS, true),
        entry(NAMED, DNS, true),
        entry(V6, DNS, true),
        entry("9.9.9.9", DNS, false),
    ];
    entries.extend(extra);
    Policy::new(&SECRET, entries, None, limits, Vec::new()).unwrap()
}

fn claims(udp: serde_json::Value) -> Claims {
    let key = TokenKey::new(&SECRET).unwrap();
    let minted = token::mint(
        &key,
        &json!({ "exp": NOW + 600, "sub": SUBJECT, "udp": udp }),
        NOW,
    );
    token::verify(&key, &minted.unwrap(), NOW).unwrap()
}

fn default_claims() -> Claims {
    claims(json!([
        { "host": GRANTED, "port": DNS },
        { "host": NAMED, "port": DNS },
        { "host": V6, "port": DNS },
        { "host": "9.9.9.9", "port": DNS },
    ]))
}

fn session(claims: Claims, family: Family, lifetime: Duration) -> Session {
    Session {
        subject: SUBJECT.into(),
        claims,
        token_expires: Instant::now() + lifetime,
        family,
    }
}

/// One outbound message.
fn datagram(peer: &str, port: u16, names: &[&str], payload: &[u8]) -> Message {
    let address: IpAddr = peer.parse().unwrap();
    let mut message = vec![wire::DATAGRAM];
    message.extend_from_slice(&port.to_be_bytes());
    match address {
        IpAddr::V4(v4) => {
            message.push(wire::FAMILY_V4);
            message.extend_from_slice(&v4.octets());
        }
        IpAddr::V6(v6) => {
            message.push(wire::FAMILY_V6);
            message.extend_from_slice(&v6.octets());
        }
    }
    message.push(names.len() as u8);
    for name in names {
        message.push(name.len() as u8);
        message.extend_from_slice(name.as_bytes());
    }
    message.extend_from_slice(payload);
    Message::binary(message)
}

fn peer(text: &str, port: u16) -> SocketAddr {
    SocketAddr::new(text.parse().unwrap(), port)
}

/// A WebSocket pair: the association's server end and the test's client end.
async fn pipe() -> (Client, Client) {
    let (client, server) = tokio::io::duplex(1 << 20);
    let config = websocket::config(Route::Udp);
    let server = WebSocketStream::from_raw_socket(server, Role::Server, Some(config)).await;
    let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    (server, client)
}

/// Everything one association needs, owned by the test.
struct World {
    policy: Policy,
    admissions: Admissions,
    resolver: Zone,
    shutdown: CancellationToken,
    local: Tally,
    total: Tally,
    socket: FakeSocket,
    peers: mpsc::UnboundedSender<(SocketAddr, Vec<u8>)>,
    /// Time zero of the admission windows.
    start: Instant,
    _held: crate::admission::SubjectAdmission,
}

impl World {
    fn new(limits: Limits, extra: Vec<DestinationEntry>, resolver: Zone) -> World {
        let admissions = Admissions::new(&limits);
        // The open's own attempt and concurrent slot, as `udp::serve` takes them.
        let held = admissions.subject(SUBJECT, 0).unwrap();
        let (socket, peers) = FakeSocket::new();
        World {
            policy: policy(limits, extra),
            admissions,
            resolver,
            shutdown: CancellationToken::new(),
            local: Tally::default(),
            total: Tally::default(),
            socket,
            peers,
            start: Instant::now(),
            _held: held,
        }
    }

    fn plain() -> World {
        World::new(Limits::default(), Vec::new(), Zone::default())
    }

    /// Runs the association while `drive` talks to it, then closes the client normally.
    async fn run<F, Fut>(&self, session: &Session, drive: F) -> End
    where
        F: FnOnce(Client) -> Fut,
        Fut: Future<Output = Client>,
    {
        let (server, client) = pipe().await;
        let start = self.start;
        let now_ms = move || start.elapsed().as_millis() as u64;
        let cx = Context {
            policy: &self.policy,
            admissions: &self.admissions,
            resolver: &self.resolver,
            now_ms: &now_ms,
            shutdown: &self.shutdown,
        };
        let tallies = Tallies {
            local: &self.local,
            total: &self.total,
        };
        let running = run(server, &cx, session, &self.socket, tallies);
        let driving = async {
            let mut client = drive(client).await;
            let normal = CloseFrame {
                code: CloseCode::Normal,
                reason: "".into(),
            };
            let _ = client.close(Some(normal)).await;
            client
        };
        let ((end, _), _client) = tokio::join!(running, driving);
        end
    }

    fn tally(&self) -> TallySnapshot {
        self.local.snapshot()
    }

    /// Waits for the fake socket's `count`th send.
    async fn sends(&self, count: usize) {
        while self.socket.sent().len() < count {
            self.socket.sends.notified().await;
        }
    }
}

/// Sends one message, then lets the association handle it: a ping is answered only once every
/// earlier message has been read and handled.
async fn send_and_settle(client: &mut Client, message: Message) {
    client.send(message).await.unwrap();
    settle(client).await;
}

async fn settle(client: &mut Client) {
    client
        .send(Message::Ping(Bytes::from_static(b"s")))
        .await
        .unwrap();
    let answer = client.next().await.unwrap().unwrap();
    assert!(matches!(answer, Message::Pong(_)), "unexpected {answer:?}");
}

/// Runs an association on `world` until it ends, after sending `message`, without closing it.
async fn run_until_end(world: &World, session: &Session, message: Message) -> End {
    let (server, mut client) = pipe().await;
    let now_ms = || 0;
    let cx = Context {
        policy: &world.policy,
        admissions: &world.admissions,
        resolver: &world.resolver,
        now_ms: &now_ms,
        shutdown: &world.shutdown,
    };
    let tallies = Tallies {
        local: &world.local,
        total: &world.total,
    };
    let running = run(server, &cx, session, &world.socket, tallies);
    let sending = async {
        let _ = client.send(message).await;
    };
    let ((end, _), ()) = tokio::join!(running, sending);
    end
}

/// The next inbound frame the client receives.
async fn next_binary(client: &mut Client) -> Bytes {
    loop {
        match client.next().await.unwrap().unwrap() {
            Message::Binary(bytes) => return bytes,
            Message::Pong(_) | Message::Ping(_) => continue,
            other => panic!("unexpected {other:?}"),
        }
    }
}

/// Lets the inbound task take what the fake socket was handed.
async fn drain_inbound() {
    for _ in 0..16 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_failed_first_send_installs_no_lease() {
    let world = World::plain();
    world.socket.failing.store(true, Ordering::SeqCst);
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let w = &world;
    let end = world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"one")).await;
            // No lease: the peer's reply is dropped.
            w.peers
                .send((peer(GRANTED, DNS), b"reply".to_vec()))
                .unwrap();
            drain_inbound().await;
            assert_eq!(w.tally().unleased, 1);
            // The next send admits again and, succeeding, installs the lease.
            w.socket.failing.store(false, Ordering::SeqCst);
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"two")).await;
            w.peers
                .send((peer(GRANTED, DNS), b"reply".to_vec()))
                .unwrap();
            let frame = next_binary(&mut client).await;
            assert_eq!(
                &frame[..],
                &[0, 4, 0, 53, 8, 8, 8, 8, b'r', b'e', b'p', b'l', b'y']
            );
            client
        })
        .await;
    assert_eq!(end, End::PeerClosed("client-close"));
    let tally = world.tally();
    assert_eq!((tally.send_failed, tally.sent, tally.received), (1, 1, 1));
    assert_eq!(world.socket.sent(), vec![(peer(GRANTED, DNS), 3)]);
    // The server total counts what the association counted.
    assert_eq!(world.total.snapshot(), tally);
}

#[tokio::test(start_paused = true)]
async fn inbound_from_the_wrong_port_is_dropped() {
    let world = World::plain();
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let w = &world;
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"q")).await;
            w.peers
                .send((peer(GRANTED, DNS + 1), b"wrong".to_vec()))
                .unwrap();
            w.peers
                .send((peer(NAMED_PEER, DNS), b"other".to_vec()))
                .unwrap();
            w.peers
                .send((peer(GRANTED, DNS), b"right".to_vec()))
                .unwrap();
            let frame = next_binary(&mut client).await;
            assert_eq!(&frame[8..], b"right");
            client
        })
        .await;
    let tally = world.tally();
    assert_eq!((tally.unleased, tally.received), (2, 1));
}

#[tokio::test(start_paused = true)]
async fn an_answer_that_expires_during_admission_is_not_used() {
    let mut zone = Zone::default();
    // The A answer lives one second; the AAAA lookup takes two, so the admission finishes after the
    // answer set (the earliest of both families) expired.
    zone.names
        .insert(NAMED, (NAMED_PEER, 1, Duration::from_secs(2)));
    let world = World::new(Limits::default(), Vec::new(), zone);
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let w = &world;
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram(NAMED_PEER, DNS, &[NAMED], b"q")).await;
            assert_eq!(w.tally().expired, 1);
            assert!(w.socket.sent().is_empty());
            client
        })
        .await;
    // Both families were looked up once; nothing reached the peer.
    assert_eq!(world.resolver.lookups.load(Ordering::SeqCst), 2);
}

#[tokio::test(start_paused = true)]
async fn an_expired_lease_is_not_used_and_the_next_send_admits_again() {
    let mut zone = Zone::default();
    zone.names.insert(NAMED, (NAMED_PEER, 5, Duration::ZERO));
    let world = World::new(Limits::default(), Vec::new(), zone);
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let w = &world;
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram(NAMED_PEER, DNS, &[NAMED], b"a")).await;
            // Within the TTL the lease answers without another lookup, and a send never extends it.
            tokio::time::advance(Duration::from_secs(4)).await;
            send_and_settle(&mut client, datagram(NAMED_PEER, DNS, &[NAMED], b"b")).await;
            assert_eq!(w.resolver.lookups.load(Ordering::SeqCst), 2);
            tokio::time::advance(Duration::from_secs(1)).await;
            w.peers
                .send((peer(NAMED_PEER, DNS), b"late".to_vec()))
                .unwrap();
            drain_inbound().await;
            assert_eq!(w.tally().unleased, 1);
            send_and_settle(&mut client, datagram(NAMED_PEER, DNS, &[NAMED], b"c")).await;
            assert_eq!(w.resolver.lookups.load(Ordering::SeqCst), 4);
            client
        })
        .await;
    assert_eq!(world.socket.sent().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn a_literal_lease_is_bounded_by_the_token() {
    let world = World::plain();
    let session = session(default_claims(), Family::V4, Duration::from_secs(10));
    let w = &world;
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"a")).await;
            tokio::time::advance(Duration::from_secs(10)).await;
            w.peers
                .send((peer(GRANTED, DNS), b"late".to_vec()))
                .unwrap();
            drain_inbound().await;
            // Past the token's exp no new lease can be installed either.
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"b")).await;
            client
        })
        .await;
    let tally = world.tally();
    assert_eq!((tally.sent, tally.unleased, tally.expired), (1, 1, 1));
}

#[tokio::test(start_paused = true)]
async fn past_the_token_a_new_peer_is_dropped_before_lookup_or_attempt() {
    let mut zone = Zone::default();
    zone.names.insert(NAMED, (NAMED_PEER, 60, Duration::ZERO));
    let limits = Limits {
        // The open's attempt and one more.
        attempts_per_minute: 2,
        ..Limits::default()
    };
    let world = World::new(limits, Vec::new(), zone);
    let session = session(default_claims(), Family::V4, Duration::from_secs(10));
    let start = world.start;
    world
        .run(&session, |mut client| async move {
            tokio::time::advance(Duration::from_secs(10)).await;
            send_and_settle(&mut client, datagram(NAMED_PEER, DNS, &[NAMED], b"x")).await;
            client
        })
        .await;
    assert_eq!(world.tally().expired, 1);
    assert_eq!(world.resolver.lookups.load(Ordering::SeqCst), 0);
    // The subject's second attempt this minute is still free.
    let now_ms = start.elapsed().as_millis() as u64;
    assert!(world.admissions.attempt(SUBJECT, now_ms).is_ok());
}

#[tokio::test(start_paused = true)]
async fn every_admission_attempt_counts_against_the_minute() {
    let limits = Limits {
        attempts_per_minute: 3,
        ..Limits::default()
    };
    let world = World::new(limits, Vec::new(), Zone::default());
    // The token grants 9.9.9.9, but the operator entry does not carry UDP.
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let w = &world;
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram("9.9.9.9", DNS, &[], b"x")).await;
            send_and_settle(&mut client, datagram("1.1.1.1", DNS, &[], b"x")).await;
            assert_eq!(w.tally().denied, 2);
            // The open and two denials used the minute: a granted peer is now refused too.
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"x")).await;
            assert_eq!(w.tally().rate_limited, 1);
            assert!(w.socket.sent().is_empty());
            tokio::time::advance(Duration::from_secs(60)).await;
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"x")).await;
            client
        })
        .await;
    assert_eq!(world.socket.sent(), vec![(peer(GRANTED, DNS), 1)]);
}

#[tokio::test(start_paused = true)]
async fn a_tcp_only_grant_never_admits_udp() {
    let world = World::plain();
    // The operator entry carries UDP, but this token names the peer only in its TCP scope.
    let key = TokenKey::new(&SECRET).unwrap();
    let tcp_scope = json!([{ "host": GRANTED, "port": DNS }]);
    let other = json!([{ "host": V6, "port": DNS }]);
    let minted = token::mint(
        &key,
        &json!({ "exp": NOW + 600, "sub": SUBJECT, "dst": tcp_scope, "udp": other }),
        NOW,
    );
    let claims = token::verify(&key, &minted.unwrap(), NOW).unwrap();
    let session = session(claims, Family::V4, Duration::from_secs(600));
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"x")).await;
            client
        })
        .await;
    assert_eq!(world.tally().denied, 1);
    assert!(world.socket.sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn maximum_frames_cross_both_ways_with_maximum_metadata() {
    let world = World::plain();
    let session = session(default_claims(), Family::V6, Duration::from_secs(600));
    // Two canonical 253-byte names: three 63-byte labels and one 61-byte label.
    let label = |c: char, n: usize| std::iter::repeat_n(c, n).collect::<String>();
    let name = |c: char| [label(c, 63), label(c, 63), label(c, 63), label(c, 61)].join(".");
    let (first, second) = (name('a'), name('b'));
    assert_eq!(first.len(), wire::MAX_NAME_BYTES);
    let payload = vec![0x5a; MAX_PAYLOAD_BYTES];
    let largest = datagram(V6, DNS, &[&first, &second], &payload);
    assert_eq!(largest.len(), wire::MAX_MESSAGE_BYTES);
    let w = &world;
    world
        .run(&session, |mut client| async move {
            client.send(largest).await.unwrap();
            w.sends(1).await;
            w.peers.send((peer(V6, DNS), payload.clone())).unwrap();
            let frame = next_binary(&mut client).await;
            assert_eq!(frame.len(), MAX_INBOUND_HEADER + MAX_PAYLOAD_BYTES);
            assert_eq!(&frame[..4], &[0, 6, 0, 53]);
            assert!(frame[MAX_INBOUND_HEADER..].iter().all(|&byte| byte == 0x5a));
            client
        })
        .await;
    assert_eq!(
        world.socket.sent(),
        vec![(peer(V6, DNS), MAX_PAYLOAD_BYTES)]
    );
}

#[tokio::test(start_paused = true)]
async fn a_message_over_the_cap_is_a_protocol_close() {
    let world = World::plain();
    let session = session(default_claims(), Family::V6, Duration::from_secs(600));
    let mut over = datagram(V6, DNS, &[], &vec![0; MAX_PAYLOAD_BYTES])
        .into_data()
        .to_vec();
    over.resize(wire::MAX_MESSAGE_BYTES + 1, 0);
    let end = run_until_end(&world, &session, Message::binary(over)).await;
    assert_eq!(end, PROTOCOL);
    assert_eq!(close_code(end), Some(CloseCode::Policy));
}

#[tokio::test(start_paused = true)]
async fn a_v4_association_cannot_address_an_ipv6_peer() {
    let world = World::plain();
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let end = run_until_end(&world, &session, datagram(V6, DNS, &[], b"x")).await;
    assert_eq!(end, PROTOCOL);
}

#[tokio::test(start_paused = true)]
async fn a_payload_over_the_peer_familys_maximum_is_a_protocol_close() {
    let world = World::plain();
    let largest = vec![0; wire::MAX_IPV4_PAYLOAD_BYTES];
    let over = vec![0; wire::MAX_IPV4_PAYLOAD_BYTES + 1];
    let v4 = session(default_claims(), Family::V4, Duration::from_secs(600));
    let w = &world;
    world
        .run(&v4, |mut client| async move {
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], &largest)).await;
            // No IPv4 peer can send more either; such a datagram is never framed.
            w.peers.send((peer(GRANTED, DNS), over.clone())).unwrap();
            w.peers.send((peer(GRANTED, DNS), b"one".to_vec())).unwrap();
            let frame = next_binary(&mut client).await;
            assert_eq!(&frame[..], &[0, 4, 0, 53, 8, 8, 8, 8, b'o', b'n', b'e']);
            client
        })
        .await;
    // One byte more can never leave an IPv4 socket, so it is refused before any rate, admission
    // or send, mapped or not.
    let over = vec![0; wire::MAX_IPV4_PAYLOAD_BYTES + 1];
    let v6 = session(default_claims(), Family::V6, Duration::from_secs(600));
    for (session, to) in [(&v4, GRANTED), (&v6, "::ffff:8.8.8.8")] {
        let end = run_until_end(&world, session, datagram(to, DNS, &[], &over)).await;
        assert_eq!(end, PROTOCOL, "{to}");
    }
    assert_eq!(
        world.socket.sent(),
        vec![(peer(GRANTED, DNS), wire::MAX_IPV4_PAYLOAD_BYTES)]
    );
    let tally = world.tally();
    assert_eq!((tally.sent, tally.send_failed, tally.denied), (1, 0, 0));
}

#[tokio::test(start_paused = true)]
async fn a_mapped_granted_address_leases_its_ipv4_peer() {
    let world = World::plain();
    let session = session(default_claims(), Family::V6, Duration::from_secs(600));
    let w = &world;
    world
        .run(&session, |mut client| async move {
            send_and_settle(&mut client, datagram("::ffff:8.8.8.8", DNS, &[], b"q")).await;
            // The dual-stack socket reports an IPv4 peer as mapped; the reply arrives as family 4.
            w.peers
                .send((peer("::ffff:8.8.8.8", DNS), b"one".to_vec()))
                .unwrap();
            let frame = next_binary(&mut client).await;
            assert_eq!(&frame[..], &[0, 4, 0, 53, 8, 8, 8, 8, b'o', b'n', b'e']);
            // The lease is keyed on the plain address: the next send needs no admission.
            send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"r")).await;
            client
        })
        .await;
    assert_eq!(
        world.socket.sent(),
        vec![(peer(GRANTED, DNS), 1), (peer(GRANTED, DNS), 1)]
    );
    let tally = world.tally();
    assert_eq!((tally.sent, tally.received, tally.unleased), (2, 1, 0));
}

#[tokio::test]
async fn a_dual_stack_socket_reaches_an_ipv4_peer() {
    // A lost datagram fails the test instead of hanging it.
    let deadline = Duration::from_secs(10);
    let socket = bind(Family::V6).unwrap();
    let local = socket.local_addr().unwrap().port();
    let echo = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let target = echo.local_addr().unwrap();
    PeerSocket::send_to(&socket, b"ping", target).await.unwrap();
    let mut buffer = [0; 8];
    let received = tokio::time::timeout(deadline, echo.recv_from(&mut buffer)).await;
    let (length, from) = received.expect("the ping arrives").unwrap();
    assert_eq!((&buffer[..length], from.port()), (&b"ping"[..], local));
    echo.send_to(b"pong", from).await.unwrap();
    let received =
        tokio::time::timeout(deadline, PeerSocket::recv_from(&socket, &mut buffer)).await;
    let (length, from) = received.expect("the pong arrives").unwrap();
    // The socket reports the peer as mapped; the association canonicalizes it to the lease key.
    assert_eq!(&buffer[..length], b"pong");
    assert_eq!(canonical(from), target);
}

#[tokio::test(start_paused = true)]
async fn the_sixty_fifth_peer_is_dropped_and_counted() {
    let limits = Limits {
        attempts_per_minute: 1000,
        ..Limits::default()
    };
    let ports = 1000..=1000 + leases::MAX_LEASES as u16;
    let extra = ports
        .clone()
        .map(|port| entry("1.0.0.1", port, true))
        .collect();
    let world = World::new(limits, extra, Zone::default());
    let scope: Vec<_> = ports
        .clone()
        .map(|port| json!({ "host": "1.0.0.1", "port": port }))
        .collect();
    let session = session(claims(json!(scope)), Family::V4, Duration::from_secs(600));
    world
        .run(&session, |mut client| async move {
            for port in ports {
                send_and_settle(&mut client, datagram("1.0.0.1", port, &[], b"x")).await;
            }
            client
        })
        .await;
    let tally = world.tally();
    assert_eq!(
        (tally.sent, tally.lease_overflow),
        (leases::MAX_LEASES as u64, 1)
    );
}

#[tokio::test(start_paused = true)]
async fn datagrams_share_the_subject_rate() {
    let limits = Limits {
        udp_datagrams_per_second: 2,
        ..Limits::default()
    };
    let world = World::new(limits, Vec::new(), Zone::default());
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    world
        .run(&session, |mut client| async move {
            for _ in 0..3 {
                send_and_settle(&mut client, datagram(GRANTED, DNS, &[], b"x")).await;
            }
            client
        })
        .await;
    let tally = world.tally();
    assert_eq!((tally.sent, tally.rate_limited), (2, 1));
}

#[tokio::test(start_paused = true)]
async fn a_name_that_is_not_canonical_is_a_protocol_close() {
    let world = World::plain();
    let session = session(default_claims(), Family::V4, Duration::from_secs(600));
    let message = datagram(NAMED_PEER, DNS, &["DNS.example"], b"x");
    let end = run_until_end(&world, &session, message).await;
    assert_eq!(end, PROTOCOL);
}

#[test]
fn the_to_client_queue_is_bounded_by_records_and_bytes() {
    let queue = ToClient::default();
    for _ in 0..TO_CLIENT_RECORDS {
        assert!(queue.push(0, Bytes::new));
    }
    assert!(!queue.push(0, Bytes::new));
    let queue = ToClient::default();
    let quarter = TO_CLIENT_BYTES / 4;
    for _ in 0..4 {
        assert!(queue.push(quarter, || Bytes::from(vec![0; quarter])));
    }
    // A refused frame is never built.
    assert!(!queue.push(1, || unreachable!("a refused frame is built")));
}

#[tokio::test]
async fn a_frame_being_written_stays_charged_until_the_carrier_takes_it() {
    let queue = ToClient::default();
    let quarter = TO_CLIENT_BYTES / 4;
    for _ in 0..4 {
        assert!(queue.push(quarter, || Bytes::from(vec![0; quarter])));
    }
    // Popped for writing, the frame still holds its share of the bound.
    let (frame, charge) = queue.pop().await;
    assert_eq!((frame.len(), charge), (quarter, quarter));
    assert!(!queue.push(1, Bytes::new));
    queue.release(charge);
    assert!(queue.push(quarter, || Bytes::from(vec![0; quarter])));
}
