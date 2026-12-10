//! Resolver rows against a fixture DNS server: the real hickory client, the real classification.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use hickory_proto::op::{Message, OpCode, ResponseCode};
use hickory_proto::rr::rdata::{A, AAAA, CNAME};
use hickory_proto::rr::{Name, RData, Record, RecordType};
use serde_json::json;
use tokio::net::UdpSocket;
use waffle_relay_server::admission::Admissions;
use waffle_relay_server::destination::Target;
use waffle_relay_server::error::TcpErrorCode;
use waffle_relay_server::policy::{DestinationEntry, Limits, OpenRequest, Policy};
use waffle_relay_server::resolver::{Exchange, Retry, SystemResolver};
use waffle_relay_server::token::{self, TokenKey};

const SECRET: [u8; 32] = [9; 32];

#[derive(Clone)]
enum Reply {
    Answers(Vec<IpAddr>),
    Records(Vec<Record>),
    Code(ResponseCode),
    /// Answers under a response code other than NOERROR.
    Coded(ResponseCode, Vec<IpAddr>),
    /// Answers sent after a delay shorter than the client's own query timeout.
    Slow(Duration, Vec<IpAddr>),
    /// No reply at all.
    Silent,
    /// Only a CNAME to the given name, after a delay.
    Alias(Duration, &'static str),
}

type Zone = HashMap<(String, RecordType), Reply>;

struct Fixture {
    address: SocketAddr,
    queries: Arc<Mutex<Vec<(String, RecordType)>>>,
    /// When each query arrived, in the same order.
    arrivals: Arc<Mutex<Vec<Instant>>>,
    zone: Arc<Mutex<Zone>>,
}

async fn fixture(zone: Zone) -> Fixture {
    let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let address = socket.local_addr().unwrap();
    let queries = Arc::new(Mutex::new(Vec::new()));
    let arrivals = Arc::new(Mutex::new(Vec::new()));
    let zone = Arc::new(Mutex::new(zone));
    let (log, records, times) = (queries.clone(), zone.clone(), arrivals.clone());
    tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            let (length, peer) = socket.recv_from(&mut buffer).await.unwrap();
            let request = Message::from_vec(&buffer[..length]).unwrap();
            times.lock().unwrap().push(Instant::now());
            let Some((reply, delay)) = answer(&request, &log, &records) else {
                continue;
            };
            let socket = socket.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let _ = socket.send_to(&reply.to_vec().unwrap(), peer).await;
            });
        }
    });
    Fixture {
        address,
        queries,
        arrivals,
        zone,
    }
}

fn answer(
    request: &Message,
    log: &Mutex<Vec<(String, RecordType)>>,
    zone: &Mutex<Zone>,
) -> Option<(Message, Duration)> {
    let query = request.queries[0].clone();
    let key = (query.name().to_ascii(), query.query_type());
    log.lock().unwrap().push(key.clone());
    let reply = zone
        .lock()
        .unwrap()
        .get(&key)
        .cloned()
        .unwrap_or(Reply::Code(ResponseCode::NXDomain));
    let mut message = Message::response(request.metadata.id, OpCode::Query);
    message.metadata.recursion_desired = request.metadata.recursion_desired;
    message.metadata.recursion_available = true;
    message.add_query(query.clone());
    let mut delay = Duration::ZERO;
    let addresses = match reply {
        Reply::Code(code) => {
            message.metadata.response_code = code;
            Vec::new()
        }
        Reply::Answers(addresses) => addresses,
        Reply::Records(records) => {
            message.add_answers(records);
            Vec::new()
        }
        Reply::Coded(code, addresses) => {
            message.metadata.response_code = code;
            addresses
        }
        Reply::Slow(wait, addresses) => {
            delay = wait;
            addresses
        }
        Reply::Silent => return None,
        Reply::Alias(wait, target) => {
            delay = wait;
            let target = Name::from_ascii(format!("{target}.")).unwrap();
            message.add_answer(Record::from_rdata(
                query.name().clone(),
                60,
                RData::CNAME(CNAME(target)),
            ));
            Vec::new()
        }
    };
    message.add_answers(addresses.into_iter().map(|address| record(&query, address)));
    Some((message, delay))
}

fn record(query: &hickory_proto::op::Query, address: IpAddr) -> Record {
    let data = match address {
        IpAddr::V4(v4) => RData::A(A(v4)),
        IpAddr::V6(v6) => RData::AAAA(AAAA(v6)),
    };
    Record::from_rdata(query.name().clone(), 60, data)
}

fn ips(list: &[&str]) -> Reply {
    Reply::Answers(list.iter().map(|ip| ip.parse().unwrap()).collect())
}

fn zone(entries: &[(&str, Reply, Reply)]) -> Zone {
    let mut zone = Zone::new();
    for (name, a, aaaa) in entries {
        zone.insert((format!("{name}."), RecordType::A), a.clone());
        zone.insert((format!("{name}."), RecordType::AAAA), aaaa.clone());
    }
    zone
}

struct Relay {
    policy: Policy,
    admissions: Admissions,
    resolver: SystemResolver,
    token: String,
}

fn relay(fixture: &Fixture, names: &[&str]) -> Relay {
    relay_with(fixture, names, Limits::default().connect_timeout_ms)
}

fn relay_with(fixture: &Fixture, names: &[&str], connect_timeout_ms: u32) -> Relay {
    let resolver = SystemResolver::new(&[fixture.address]).unwrap();
    relay_on(resolver, names, connect_timeout_ms)
}

fn relay_on(resolver: SystemResolver, names: &[&str], connect_timeout_ms: u32) -> Relay {
    let entries = names
        .iter()
        .map(|name| DestinationEntry {
            target: Target {
                host: (*name).into(),
                port: 5432,
            },
            connect: None,
            allow_mail: false,
            udp: false,
        })
        .collect();
    let limits = Limits {
        attempts_per_minute: 1000,
        connect_timeout_ms,
        ..Limits::default()
    };
    let policy = Policy::new(&SECRET, entries, None, limits, Vec::new()).unwrap();
    let token = token::mint(
        &TokenKey::new(&SECRET).unwrap(),
        &json!({ "exp": 200, "sub": "dns" }),
        100,
    )
    .unwrap();
    Relay {
        admissions: Admissions::new(&policy.limits),
        policy,
        resolver,
        token,
    }
}

async fn open(relay: &Relay, host: &str) -> Result<String, TcpErrorCode> {
    let request = OpenRequest {
        token: &relay.token,
        host,
        port: Some(5432),
        names: &[],
        now_seconds: 100,
        now_ms: 0,
    };
    let stream = relay
        .admissions
        .reserve()
        .map_err(|_| TcpErrorCode::Limit)?;
    relay
        .policy
        .authorize(stream, &relay.admissions, &relay.resolver, &request)
        .await
        .map(|granted| granted.peer.to_string())
        .map_err(|denied| denied.code)
}

#[tokio::test]
async fn resolver_rows() {
    let nodata = || ips(&[]);
    let fixture = fixture(zone(&[
        ("canary.relay.test", ips(&["8.8.8.8"]), nodata()),
        (
            "dual.relay.test",
            ips(&["8.8.4.4"]),
            ips(&["2001:4860::8888"]),
        ),
        ("v6.relay.test", nodata(), ips(&["2001:4860::8844"])),
        (
            "incomplete.relay.test",
            ips(&["8.8.8.8"]),
            Reply::Code(ResponseCode::ServFail),
        ),
        (
            "refused.relay.test",
            Reply::Code(ResponseCode::Refused),
            ips(&["2001:4860::8888"]),
        ),
        ("empty.relay.test", nodata(), nodata()),
        ("mixed.relay.test", ips(&["8.8.8.8"]), ips(&["::1"])),
        ("mapped.relay.test", nodata(), ips(&["::ffff:8.8.8.8"])),
        (
            "private.relay.test",
            ips(&["8.8.8.8", "10.0.0.1"]),
            nodata(),
        ),
    ]))
    .await;
    let names = [
        "canary.relay.test",
        "dual.relay.test",
        "v6.relay.test",
        "incomplete.relay.test",
        "refused.relay.test",
        "empty.relay.test",
        "missing.relay.test",
        "mixed.relay.test",
        "mapped.relay.test",
        "private.relay.test",
    ];
    let relay = relay(&fixture, &names);
    let expected: [(&str, Result<&str, TcpErrorCode>); 10] = [
        ("canary.relay.test", Ok("8.8.8.8:5432")),
        ("dual.relay.test", Ok("8.8.4.4:5432")),
        ("v6.relay.test", Ok("[2001:4860::8844]:5432")),
        ("incomplete.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("refused.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("empty.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("missing.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("mixed.relay.test", Err(TcpErrorCode::DestinationDenied)),
        ("mapped.relay.test", Err(TcpErrorCode::DestinationDenied)),
        ("private.relay.test", Err(TcpErrorCode::DestinationDenied)),
    ];
    for (host, outcome) in expected {
        assert_eq!(
            open(&relay, host).await,
            outcome.map(str::to_owned),
            "{host}"
        );
    }
    // Both families were asked for every name, each exactly as a fully qualified grant key.
    let queries = fixture.queries.lock().unwrap().clone();
    for name in names {
        for family in [RecordType::A, RecordType::AAAA] {
            assert!(
                queries.contains(&(format!("{name}."), family)),
                "{name} {family}"
            );
        }
    }
    let foreign: Vec<_> = queries
        .iter()
        .filter(|(name, _)| !names.iter().any(|known| *name == format!("{known}.")))
        .collect();
    assert!(foreign.is_empty(), "no search-domain queries: {foreign:?}");
    // No admission outlives its open.
    assert_eq!(relay.admissions.counts().active, 0);
}

#[tokio::test]
async fn every_open_resolves_again() {
    let fixture = fixture(zone(&[("rebind.relay.test", ips(&["8.8.8.8"]), ips(&[]))])).await;
    let relay = relay(&fixture, &["rebind.relay.test"]);
    assert_eq!(
        open(&relay, "rebind.relay.test").await,
        Ok("8.8.8.8:5432".into())
    );
    fixture.zone.lock().unwrap().insert(
        ("rebind.relay.test.".into(), RecordType::A),
        ips(&["127.0.0.1"]),
    );
    assert_eq!(
        open(&relay, "rebind.relay.test").await,
        Err(TcpErrorCode::DestinationDenied)
    );
    let asked = fixture
        .queries
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, t)| *t == RecordType::A)
        .count();
    assert_eq!(asked, 2, "no answer is cached across opens");
}

#[tokio::test]
async fn answers_count_only_from_a_successful_reply() {
    let fixture = fixture(zone(&[(
        "unusual.relay.test",
        Reply::Coded(ResponseCode::Unknown(12), vec!["8.8.8.8".parse().unwrap()]),
        ips(&[]),
    )]))
    .await;
    let relay = relay(&fixture, &["unusual.relay.test"]);
    assert_eq!(
        open(&relay, "unusual.relay.test").await,
        Err(TcpErrorCode::DnsFailed)
    );
}

#[tokio::test]
async fn one_deadline_bounds_the_whole_resolution() {
    // Each reply arrives well inside the client's own per-query timeout, but after the open's
    // budget has run out, so the open times out rather than failing DNS.
    let slow = || Reply::Slow(Duration::from_secs(3), vec!["8.8.8.8".parse().unwrap()]);
    let fixture = fixture(zone(&[("slow.relay.test", slow(), ips(&[]))])).await;
    let relay = relay_with(&fixture, &["slow.relay.test"], 200);
    assert_eq!(
        open(&relay, "slow.relay.test").await,
        Err(TcpErrorCode::TargetTimeout)
    );
    assert_eq!(relay.admissions.counts().active, 0);
}

#[tokio::test]
async fn each_family_reads_only_its_own_record_type() {
    // The A reply also carries an AAAA record for a loopback address; it is not an A answer.
    let fixture = fixture(zone(&[(
        "crossed.relay.test",
        ips(&["8.8.8.8", "::1"]),
        ips(&[]),
    )]))
    .await;
    let relay = relay(&fixture, &["crossed.relay.test"]);
    assert_eq!(
        open(&relay, "crossed.relay.test").await,
        Ok("8.8.8.8:5432".into())
    );
}

#[tokio::test]
async fn a_cname_only_reply_is_followed_under_the_open_deadline() {
    // The alias's replies hold only a CNAME; the target's address needs a second query. Each reply
    // takes 150 ms, so both queries fit a 1 s budget but not a 200 ms one.
    let late = Duration::from_millis(150);
    let fixture = fixture(zone(&[
        (
            "alias.relay.test",
            Reply::Alias(late, "target.relay.test"),
            Reply::Alias(late, "target.relay.test"),
        ),
        (
            "target.relay.test",
            Reply::Slow(late, vec!["8.8.8.8".parse().unwrap()]),
            Reply::Slow(late, Vec::new()),
        ),
    ]))
    .await;
    let relay = relay_with(&fixture, &["alias.relay.test"], 1000);
    assert_eq!(
        open(&relay, "alias.relay.test").await,
        Ok("8.8.8.8:5432".into())
    );
    let queries = fixture.queries.lock().unwrap().clone();
    assert!(
        queries.contains(&("target.relay.test.".into(), RecordType::A)),
        "the CNAME target was asked: {queries:?}"
    );
    let rushed = relay_with(&fixture, &["alias.relay.test"], 200);
    assert_eq!(
        open(&rushed, "alias.relay.test").await,
        Err(TcpErrorCode::TargetTimeout)
    );
    assert_eq!(rushed.admissions.counts().active, 0);
}

/// Two fixture nameservers, both serving `name`'s zone with the given A replies (AAAA is empty).

#[tokio::test]
async fn each_question_in_a_cname_chain_has_its_own_query_budget() {
    // Each reply takes 650 ms: inside the 1 s query timeout on its own, over it for both questions
    // together. The open's 3 s budget covers the chain.
    let late = Duration::from_millis(650);
    let fixture = fixture(zone(&[
        (
            "hop.relay.test",
            Reply::Alias(late, "end.relay.test"),
            Reply::Alias(late, "end.relay.test"),
        ),
        (
            "end.relay.test",
            Reply::Slow(late, vec!["8.8.8.8".parse().unwrap()]),
            Reply::Slow(late, Vec::new()),
        ),
    ]))
    .await;
    let relay = relay_on(resolver(&[&fixture], 1), &["hop.relay.test"], 3_000);
    assert_eq!(
        open(&relay, "hop.relay.test").await,
        Ok("8.8.8.8:5432".into())
    );
    // Two questions, two families, one query each.
    assert_eq!(count(&fixture), 4);
}

#[tokio::test]
async fn a_cname_target_fails_over_to_the_next_nameserver_on_its_own() {
    // The first server answers the alias but never the target; the second knows only the target.
    // The target question times out on the first server and goes to the second.
    let first = fixture(zone(&[
        (
            "split.relay.test",
            Reply::Alias(Duration::ZERO, "far.relay.test"),
            Reply::Alias(Duration::ZERO, "far.relay.test"),
        ),
        ("far.relay.test", Reply::Silent, Reply::Silent),
    ]))
    .await;
    let second = fixture(zone(&[("far.relay.test", ips(&["8.8.4.4"]), ips(&[]))])).await;
    let relay = relay_on(
        resolver(&[&first, &second], 1),
        &["split.relay.test"],
        3_000,
    );
    assert_eq!(
        open(&relay, "split.relay.test").await,
        Ok("8.8.4.4:5432".into())
    );
    let asked = second.queries.lock().unwrap().clone();
    assert!(
        asked.iter().all(|(name, _)| name == "far.relay.test."),
        "the second server heard only the target: {asked:?}"
    );
}

#[tokio::test]
async fn an_inline_cname_chain_is_limited_to_eight_hops() {
    async fn open_chain(hops: usize) -> Result<String, TcpErrorCode> {
        let host = "hop-0.relay.test";
        let name = |hop| Name::from_ascii(format!("hop-{hop}.relay.test.")).unwrap();
        let mut records: Vec<_> = (0..hops)
            .map(|hop| Record::from_rdata(name(hop), 60, RData::CNAME(CNAME(name(hop + 1)))))
            .collect();
        records.push(Record::from_rdata(
            name(hops),
            60,
            RData::A(A("8.8.8.8".parse().unwrap())),
        ));
        let fixture = fixture(zone(&[(host, Reply::Records(records), ips(&[]))])).await;
        open(&relay(&fixture, &[host]), host).await
    }

    assert_eq!(open_chain(8).await, Ok("8.8.8.8:5432".into()));
    assert_eq!(open_chain(9).await, Err(TcpErrorCode::DnsFailed));
}

#[tokio::test]
async fn an_invalid_inline_cname_chain_fails_closed() {
    let host = "split.relay.test";
    let name = |text: &str| Name::from_ascii(format!("{text}.")).unwrap();
    let alias = |owner: &str, target: &str| {
        Record::from_rdata(name(owner), 60, RData::CNAME(CNAME(name(target))))
    };
    let address = |owner: &str, ip: &str| {
        Record::from_rdata(name(owner), 60, RData::A(A(ip.parse().unwrap())))
    };
    // Competing targets: whichever came first would decide the dialed address.
    let competing = vec![
        alias(host, "a.relay.test"),
        alias(host, "b.relay.test"),
        address("a.relay.test", "8.8.8.8"),
        address("b.relay.test", "8.8.4.4"),
    ];
    let cycle = vec![
        alias(host, "loop.relay.test"),
        alias("loop.relay.test", host),
    ];
    for records in [competing, cycle] {
        let fixture = fixture(zone(&[(host, Reply::Records(records), ips(&[]))])).await;
        assert_eq!(
            open(&relay(&fixture, &[host]), host).await,
            Err(TcpErrorCode::DnsFailed)
        );
    }
}

#[tokio::test]
async fn an_unrelated_address_in_an_alias_reply_is_ignored() {
    let host = "owner.relay.test";
    let target = "target.relay.test";
    let alias = Record::from_rdata(
        Name::from_ascii(format!("{host}.")).unwrap(),
        60,
        RData::CNAME(CNAME(Name::from_ascii(format!("{target}.")).unwrap())),
    );
    let unrelated = Record::from_rdata(
        Name::from_ascii("unrelated.relay.test.").unwrap(),
        60,
        RData::A(A("8.8.8.8".parse().unwrap())),
    );
    let fixture = fixture(zone(&[
        (host, Reply::Records(vec![alias, unrelated]), ips(&[])),
        (target, ips(&["8.8.4.4"]), ips(&[])),
    ]))
    .await;
    assert_eq!(
        open(&relay(&fixture, &[host]), host).await,
        Ok("8.8.4.4:5432".into())
    );
    assert!(
        fixture
            .queries
            .lock()
            .unwrap()
            .contains(&(format!("{target}."), RecordType::A))
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_closed_udp_port_fails_over_and_exhausted_refusals_are_dns_failed() {
    let host = "closed.relay.test";
    // Reserve the port on a different loopback IP so Hickory cannot bind it on the wildcard.
    let guard = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let port = guard.local_addr().unwrap().port();
    let ip = std::net::Ipv4Addr::new(127, 0, 0, 2);
    let retry = Retry::capped(30, 2);
    for closed in [
        SocketAddr::from((ip, port)),
        SocketAddr::from((ip.to_ipv6_mapped(), port)),
    ] {
        let standby = fixture(zone(&[(host, ips(&["8.8.4.4"]), ips(&[]))])).await;
        let fallback = SystemResolver::with(vec![closed, standby.address], retry);
        let refused = SystemResolver::with(vec![closed], retry);

        // A silent query would spend the open's entire budget before it could fail over.
        assert_eq!(
            open(&relay_on(fallback, &[host], 5_000), host).await,
            Ok("8.8.4.4:5432".into()),
            "closed nameserver {closed}"
        );
        assert_eq!(count(&standby), 2);
        assert_eq!(
            open(&relay_on(refused, &[host], 5_000), host).await,
            Err(TcpErrorCode::DnsFailed),
            "closed nameserver {closed}"
        );
    }
}

async fn pair(name: &str, first: Reply, second: Reply) -> (Fixture, Fixture) {
    let one = fixture(zone(&[(name, first.clone(), first_family(&first))])).await;
    let two = fixture(zone(&[(name, second.clone(), first_family(&second))])).await;
    (one, two)
}

/// The AAAA reply that goes with an A reply: the same failure, or an empty answer.
fn first_family(reply: &Reply) -> Reply {
    match reply {
        Reply::Answers(_)
        | Reply::Records(_)
        | Reply::Slow(..)
        | Reply::Coded(..)
        | Reply::Alias(..) => ips(&[]),
        other => other.clone(),
    }
}

fn resolver(servers: &[&Fixture], attempts: u32) -> SystemResolver {
    let retry = Retry {
        timeout: Duration::from_secs(1),
        attempts,
    };
    SystemResolver::with(servers.iter().map(|server| server.address).collect(), retry)
}

fn count(fixture: &Fixture) -> usize {
    fixture.queries.lock().unwrap().len()
}

fn first_arrival(fixture: &Fixture) -> Instant {
    fixture.arrivals.lock().unwrap()[0]
}

#[tokio::test]
async fn the_next_nameserver_is_asked_only_after_the_previous_one_fails() {
    // A silent first server: one query per family, and the second server hears nothing until the
    // first one's attempt has timed out. The attempt's timer starts before its query is sent, so
    // the gap seen here is the 1 s timeout less the send time; a parallel pool would show none.
    let (silent, answering) = pair("seq.relay.test", Reply::Silent, ips(&["8.8.8.8"])).await;
    let relay = relay_on(
        resolver(&[&silent, &answering], 2),
        &["seq.relay.test"],
        10_000,
    );
    assert_eq!(
        open(&relay, "seq.relay.test").await,
        Ok("8.8.8.8:5432".into())
    );
    assert_eq!((count(&silent), count(&answering)), (2, 2));
    let waited = first_arrival(&answering) - first_arrival(&silent);
    assert!(
        waited >= Duration::from_millis(500),
        "second server asked after {waited:?}"
    );

    // A first server that refuses: the second is asked at once.
    let (refusing, answering) = pair(
        "refused.relay.test",
        Reply::Code(ResponseCode::Refused),
        ips(&["8.8.4.4"]),
    )
    .await;
    let relay = relay_on(
        resolver(&[&refusing, &answering], 2),
        &["refused.relay.test"],
        10_000,
    );
    assert_eq!(
        open(&relay, "refused.relay.test").await,
        Ok("8.8.4.4:5432".into())
    );
    assert_eq!((count(&refusing), count(&answering)), (2, 2));

    // NXDOMAIN is an answer: the second server is never asked.
    let (missing, answering) = pair(
        "missing.relay.test",
        Reply::Code(ResponseCode::NXDomain),
        ips(&["8.8.4.4"]),
    )
    .await;
    let relay = relay_on(
        resolver(&[&missing, &answering], 2),
        &["missing.relay.test"],
        10_000,
    );
    assert_eq!(
        open(&relay, "missing.relay.test").await,
        Err(TcpErrorCode::DnsFailed)
    );
    assert_eq!((count(&missing), count(&answering)), (2, 0));
}

#[tokio::test]
async fn every_attempt_asks_each_nameserver_once_and_then_fails() {
    let (one, two) = pair(
        "down.relay.test",
        Reply::Code(ResponseCode::ServFail),
        Reply::Silent,
    )
    .await;
    let relay = relay_on(resolver(&[&one, &two], 2), &["down.relay.test"], 10_000);
    let started = Instant::now();
    assert_eq!(
        open(&relay, "down.relay.test").await,
        Err(TcpErrorCode::DnsFailed)
    );
    // Two attempts, two families: each server hears four queries, and the silent one costs a
    // timeout per attempt.
    assert_eq!((count(&one), count(&two)), (4, 4));
    assert!(started.elapsed() >= Duration::from_millis(1990));
}

#[tokio::test]
async fn the_open_deadline_wins_over_retries() {
    // Five attempts over two silent servers would take ten seconds; the open's budget is 1.5 s.
    let (one, two) = pair("slow.relay.test", Reply::Silent, Reply::Silent).await;
    let relay = relay_on(resolver(&[&one, &two], 5), &["slow.relay.test"], 1500);
    assert_eq!(
        open(&relay, "slow.relay.test").await,
        Err(TcpErrorCode::TargetTimeout)
    );
    assert_eq!((count(&one), count(&two)), (2, 2));
    assert_eq!(relay.admissions.counts().active, 0);
}

async fn bind_dns_pair() -> (tokio::net::TcpListener, UdpSocket) {
    for _ in 0..100 {
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = tcp.local_addr().unwrap();
        match UdpSocket::bind(address).await {
            Ok(udp) => return (tcp, udp),
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(error) => panic!("binding DNS fixture UDP socket: {error}"),
        }
    }
    panic!("could not bind a DNS fixture TCP/UDP port pair after 100 attempts");
}

/// A nameserver whose UDP reply to an A query is truncated after `udp_delay`, and whose TCP reply
/// to the retry carries `address` after `tcp_delay`. AAAA gets an empty NOERROR reply over UDP.
/// Returns its address and whether the TCP retry reached it.
async fn truncating(
    udp_delay: Duration,
    tcp_delay: Duration,
    address: IpAddr,
) -> (SocketAddr, Arc<std::sync::atomic::AtomicBool>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (tcp, udp) = bind_dns_pair().await;
    let primary = tcp.local_addr().unwrap();
    let retried = Arc::new(std::sync::atomic::AtomicBool::new(false));
    tokio::spawn(async move {
        let mut buffer = [0; 512];
        while let Ok((length, peer)) = udp.recv_from(&mut buffer).await {
            let Ok(query) = Message::from_vec(&buffer[..length]) else {
                continue;
            };
            let mut response = Message::response(query.metadata.id, OpCode::Query);
            response.add_queries(query.queries);
            if response.queries[0].query_type() == RecordType::A {
                tokio::time::sleep(udp_delay).await;
                response.metadata.truncation = true;
            }
            let _ = udp.send_to(&response.to_vec().unwrap(), peer).await;
        }
    });
    let seen = retried.clone();
    tokio::spawn(async move {
        let Ok((mut stream, _)) = tcp.accept().await else {
            return;
        };
        let Ok(length) = stream.read_u16().await else {
            return;
        };
        let mut bytes = vec![0; usize::from(length)];
        if stream.read_exact(&mut bytes).await.is_err() {
            return;
        }
        seen.store(true, std::sync::atomic::Ordering::SeqCst);
        let query = Message::from_vec(&bytes).unwrap();
        let mut response = Message::response(query.metadata.id, OpCode::Query);
        response.add_answer(record(&query.queries[0], address));
        response.add_queries(query.queries);
        let answer = response.to_vec().unwrap();
        tokio::time::sleep(tcp_delay).await;
        let _ = stream.write_u16(answer.len() as u16).await;
        let _ = stream.write_all(&answer).await;
    });
    (primary, retried)
}

#[tokio::test]
async fn a_truncated_reply_and_its_tcp_retry_share_one_query_budget() {
    // The first server's truncated UDP reply comes at 500 ms and its TCP answer 800 ms after that:
    // 1.3 s in all, over the 1 s budget for one query. The second server answers at once.
    let host = "truncated.relay.test";
    let (primary, retried) = truncating(
        Duration::from_millis(500),
        Duration::from_millis(800),
        "8.8.8.8".parse().unwrap(),
    )
    .await;
    let standby = fixture(zone(&[(host, ips(&["8.8.4.4"]), ips(&[]))])).await;
    let retry = Retry {
        timeout: Duration::from_secs(1),
        attempts: 1,
    };
    let resolver = SystemResolver::with(vec![primary, standby.address], retry);
    let relay = relay_on(resolver, &[host], 3_000);
    assert_eq!(open(&relay, host).await, Ok("8.8.4.4:5432".into()));
    assert!(retried.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(count(&standby), 1);
}

fn question(name: &str, record_type: RecordType) -> hickory_proto::op::Query {
    hickory_proto::op::Query::query(Name::from_ascii(name).unwrap(), record_type)
}

/// The raw exchange returns the first decisive reply's code and its whole Answer section; the
/// route filters it. It asks the question once per nameserver, without chasing aliases.
#[tokio::test]
async fn the_raw_exchange_returns_the_upstream_answer_section() {
    use hickory_proto::rr::rdata::TXT;
    let name = Name::from_ascii("www.relay.test.").unwrap();
    let records = vec![
        Record::from_rdata(
            name.clone(),
            60,
            RData::CNAME(CNAME(Name::from_ascii("edge.relay.test.").unwrap())),
        ),
        Record::from_rdata(
            name.clone(),
            60,
            RData::TXT(TXT::try_new([b"v".to_vec()].into_iter()).unwrap()),
        ),
    ];
    let mut entries = Zone::new();
    entries.insert(
        ("www.relay.test.".into(), RecordType::TXT),
        Reply::Records(records.clone()),
    );
    entries.insert(
        ("broken.relay.test.".into(), RecordType::A),
        Reply::Code(ResponseCode::FormErr),
    );
    let upstream = fixture(entries).await;
    let resolver = resolver(&[&upstream], 1);
    assert_eq!(
        resolver
            .exchange(&question("www.relay.test.", RecordType::TXT))
            .await,
        Exchange::Answered {
            code: ResponseCode::NoError,
            answers: records,
        }
    );
    assert_eq!(
        resolver
            .exchange(&question("missing.relay.test.", RecordType::A))
            .await,
        Exchange::Answered {
            code: ResponseCode::NXDomain,
            answers: Vec::new(),
        }
    );
    assert_eq!(
        resolver
            .exchange(&question("broken.relay.test.", RecordType::A))
            .await,
        Exchange::Failed
    );
    assert_eq!(count(&upstream), 3);
}

#[tokio::test]
async fn a_failed_raw_exchange_moves_to_the_next_nameserver() {
    let (first, second) = pair(
        "db.relay.test",
        Reply::Code(ResponseCode::ServFail),
        ips(&["8.8.8.8"]),
    )
    .await;
    let failover = resolver(&[&first, &second], 1);
    let exchange = failover
        .exchange(&question("db.relay.test.", RecordType::A))
        .await;
    let Exchange::Answered { code, answers } = exchange else {
        panic!("{exchange:?}");
    };
    assert_eq!(code, ResponseCode::NoError);
    assert_eq!(answers[0].data.ip_addr(), Some("8.8.8.8".parse().unwrap()));
    assert_eq!((count(&first), count(&second)), (1, 1));

    let silent = fixture(zone(&[("db.relay.test", Reply::Silent, Reply::Silent)])).await;
    let resolver = resolver(&[&silent], 2);
    assert_eq!(
        resolver
            .exchange(&question("db.relay.test.", RecordType::A))
            .await,
        Exchange::Failed
    );
    assert_eq!(count(&silent), 2);
}
