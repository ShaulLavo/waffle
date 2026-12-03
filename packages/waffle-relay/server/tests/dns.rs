//! Resolver rows against a fixture DNS server: the real hickory client, the real classification.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};

use hickory_proto::op::{Message, OpCode, ResponseCode};
use hickory_proto::rr::rdata::{A, AAAA, CNAME, NS, SOA};
use hickory_proto::rr::{Name, RData, Record, RecordType};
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
    /// A hand-built response: answer records and authority records, each `(owner, data)`.
    Raw(Vec<(&'static str, RData)>, Vec<(&'static str, RData)>),
}

type Zone = HashMap<(String, RecordType), Reply>;

struct Fixture {
    address: SocketAddr,
    queries: Arc<Mutex<Vec<(String, RecordType)>>>,
    zone: Arc<Mutex<Zone>>,
}

async fn fixture(zone: Zone) -> Fixture {
    let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let address = socket.local_addr().unwrap();
    let queries = Arc::new(Mutex::new(Vec::new()));
    let zone = Arc::new(Mutex::new(zone));
    let (log, records) = (queries.clone(), zone.clone());
    tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            let (length, peer) = socket.recv_from(&mut buffer).await.unwrap();
            let request = Message::from_vec(&buffer[..length]).unwrap();
            let reply = answer(&request, &log, &records);
            socket
                .send_to(&reply.to_vec().unwrap(), peer)
                .await
                .unwrap();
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
) -> Message {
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
    match reply {
        Reply::Code(code) => message.metadata.response_code = code,
        Reply::Answers(addresses) => {
            message.add_answers(addresses.into_iter().map(|address| record(&query, address)));
        }
        Reply::Raw(answers, authority) => {
            message.add_answers(answers.into_iter().map(owned));
            message.add_authorities(authority.into_iter().map(owned));
        }
    }
    message
}

fn owned((owner, data): (&str, RData)) -> Record {
    Record::from_rdata(Name::from_ascii(owner).unwrap(), 60, data)
}

fn name(text: &str) -> Name {
    Name::from_ascii(text).unwrap()
}

fn a(ip: &str) -> RData {
    RData::A(A(ip.parse().unwrap()))
}

fn aaaa(ip: &str) -> RData {
    RData::AAAA(AAAA(ip.parse().unwrap()))
}

fn cname(target: &str) -> RData {
    RData::CNAME(CNAME(name(target)))
}

fn soa() -> RData {
    RData::SOA(SOA::new(
        name("ns.relay.test."),
        name("hostmaster.relay.test."),
        1,
        3600,
        600,
        86400,
        60,
    ))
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
async fn the_peer_comes_from_the_granted_names_rrset() {
    let nodata = || ips(&[]);
    let mut zone = zone(&[
        ("pinned.relay.test", nodata(), nodata()),
        ("alias.relay.test", nodata(), nodata()),
    ]);
    // A decoy record for another name leads the answer section; the granted name's own record
    // follows it.
    zone.insert(
        ("pinned.relay.test.".into(), RecordType::A),
        Reply::Raw(
            vec![
                ("decoy.relay.test.", a("1.1.1.1")),
                ("pinned.relay.test.", a("8.8.4.4")),
            ],
            Vec::new(),
        ),
    );
    // A verified chain ends at the target; the decoy answers the wrong owner and the wrong type.
    zone.insert(
        ("alias.relay.test.".into(), RecordType::A),
        Reply::Raw(
            vec![
                ("decoy.relay.test.", a("1.1.1.1")),
                ("alias.relay.test.", cname("target.relay.test.")),
                ("alias.relay.test.", a("1.0.0.1")),
                ("target.relay.test.", a("9.9.9.9")),
            ],
            Vec::new(),
        ),
    );
    zone.insert(
        ("alias.relay.test.".into(), RecordType::AAAA),
        Reply::Raw(
            vec![
                ("alias.relay.test.", cname("target.relay.test.")),
                ("target.relay.test.", a("1.1.1.1")),
            ],
            vec![("relay.test.", soa())],
        ),
    );
    let fixture = fixture(zone).await;
    let relay = relay(&fixture, &["pinned.relay.test", "alias.relay.test"]);
    assert_eq!(
        open(&relay, "pinned.relay.test").await,
        Ok("8.8.4.4:5432".into())
    );
    assert_eq!(
        open(&relay, "alias.relay.test").await,
        Ok("9.9.9.9:5432".into())
    );
}

#[tokio::test]
async fn unfinished_lookups_fail_closed_when_the_other_family_answers() {
    let mut zone = Zone::new();
    let public_v6 = || ips(&["2001:4860::8888"]);
    // Ten hops of CNAME with no terminal answer: longer than any chase the relay performs.
    for hop in 0..10 {
        let owner: &'static str = format!("hop{hop}.relay.test.").leak();
        let next: &'static str = format!("hop{}.relay.test.", hop + 1).leak();
        zone.insert(
            (owner.into(), RecordType::A),
            Reply::Raw(vec![(owner, cname(next))], Vec::new()),
        );
    }
    zone.insert(("hop0.relay.test.".into(), RecordType::AAAA), public_v6());
    // A CNAME loop never ends either.
    zone.insert(
        ("loop.relay.test.".into(), RecordType::A),
        Reply::Raw(
            vec![
                ("loop.relay.test.", cname("pool.relay.test.")),
                ("pool.relay.test.", cname("loop.relay.test.")),
            ],
            Vec::new(),
        ),
    );
    zone.insert(("loop.relay.test.".into(), RecordType::AAAA), public_v6());
    // A referral delegates the question instead of answering it.
    zone.insert(
        ("referral.relay.test.".into(), RecordType::A),
        Reply::Raw(
            Vec::new(),
            vec![(
                "referral.relay.test.",
                RData::NS(NS(name("ns.elsewhere.test."))),
            )],
        ),
    );
    zone.insert(
        ("referral.relay.test.".into(), RecordType::AAAA),
        public_v6(),
    );
    // Unrelated records answer nothing about the granted name.
    zone.insert(
        ("stray.relay.test.".into(), RecordType::A),
        Reply::Raw(vec![("decoy.relay.test.", a("1.1.1.1"))], Vec::new()),
    );
    zone.insert(("stray.relay.test.".into(), RecordType::AAAA), public_v6());
    // A chain whose target proves NODATA, with an SOA, is a terminal negative answer.
    zone.insert(
        ("ends.relay.test.".into(), RecordType::A),
        Reply::Raw(
            vec![("ends.relay.test.", cname("end.relay.test."))],
            vec![("relay.test.", soa())],
        ),
    );
    zone.insert(
        ("ends.relay.test.".into(), RecordType::AAAA),
        Reply::Raw(
            vec![
                ("ends.relay.test.", cname("end.relay.test.")),
                ("end.relay.test.", aaaa("2001:4860::8844")),
            ],
            Vec::new(),
        ),
    );
    let fixture = fixture(zone).await;
    let names = [
        "hop0.relay.test",
        "loop.relay.test",
        "referral.relay.test",
        "stray.relay.test",
        "ends.relay.test",
    ];
    let relay = relay(&fixture, &names);
    let expected: [(&str, Result<&str, TcpErrorCode>); 5] = [
        ("hop0.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("loop.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("referral.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("stray.relay.test", Err(TcpErrorCode::DnsFailed)),
        ("ends.relay.test", Ok("[2001:4860::8844]:5432")),
    ];
    for (host, outcome) in expected {
        assert_eq!(
            open(&relay, host).await,
            outcome.map(str::to_owned),
            "{host}"
        );
    }
}
