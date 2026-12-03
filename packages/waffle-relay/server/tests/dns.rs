//! Resolver rows against a fixture DNS server: the real hickory client, the real classification.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hickory_proto::op::{Message, OpCode, ResponseCode};
use hickory_proto::rr::rdata::{A, AAAA};
use hickory_proto::rr::{RData, Record, RecordType};
use serde_json::json;
use tokio::net::UdpSocket;
use waffle_relay_server::admission::Admissions;
use waffle_relay_server::destination::Target;
use waffle_relay_server::error::TcpErrorCode;
use waffle_relay_server::policy::{DestinationEntry, Limits, OpenRequest, Policy};
use waffle_relay_server::resolver::SystemResolver;
use waffle_relay_server::token::{self, TokenKey};

const SECRET: [u8; 32] = [9; 32];

#[derive(Clone)]
enum Reply {
    Answers(Vec<IpAddr>),
    Code(ResponseCode),
    /// Answers under a response code other than NOERROR.
    Coded(ResponseCode, Vec<IpAddr>),
    /// Answers sent after a delay shorter than the client's own query timeout.
    Slow(Duration, Vec<IpAddr>),
}

type Zone = HashMap<(String, RecordType), Reply>;

struct Fixture {
    address: SocketAddr,
    queries: Arc<Mutex<Vec<(String, RecordType)>>>,
    zone: Arc<Mutex<Zone>>,
}

async fn fixture(zone: Zone) -> Fixture {
    let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let address = socket.local_addr().unwrap();
    let queries = Arc::new(Mutex::new(Vec::new()));
    let zone = Arc::new(Mutex::new(zone));
    let (log, records) = (queries.clone(), zone.clone());
    tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            let (length, peer) = socket.recv_from(&mut buffer).await.unwrap();
            let request = Message::from_vec(&buffer[..length]).unwrap();
            let (reply, delay) = answer(&request, &log, &records);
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
        zone,
    }
}

fn answer(
    request: &Message,
    log: &Mutex<Vec<(String, RecordType)>>,
    zone: &Mutex<Zone>,
) -> (Message, Duration) {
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
        Reply::Coded(code, addresses) => {
            message.metadata.response_code = code;
            addresses
        }
        Reply::Slow(wait, addresses) => {
            delay = wait;
            addresses
        }
    };
    message.add_answers(addresses.into_iter().map(|address| record(&query, address)));
    (message, delay)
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
    let entries = names
        .iter()
        .map(|name| DestinationEntry {
            target: Target {
                host: (*name).into(),
                port: 5432,
            },
            connect: None,
            allow_mail: false,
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
        resolver: SystemResolver::new(&[fixture.address]).unwrap(),
        token,
    }
}

async fn open(relay: &Relay, host: &str) -> Result<String, TcpErrorCode> {
    let request = OpenRequest {
        token: &relay.token,
        host,
        port: Some(5432),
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
