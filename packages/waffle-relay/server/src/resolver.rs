//! The resolver contract.
//!
//! - A and AAAA both run to completion. A complete empty answer is a DNS denial.
//! - An incomplete lookup (a timeout, a server failure, a referral, or a CNAME chain that does not
//!   end) in either family fails closed.
//! - Each family's addresses come only from records of that family's type owned by the granted
//!   name, or by the end of a CNAME chain the answers themselves link from it.
//! - Every answer is classified. Mixed public and private answers, and IPv4-mapped answers, are
//!   denied.
//! - The dialer receives exactly one admitted numeric address, never a name.
//!
//! The native resolver reads the system nameservers (or `tcp.resolver`) and the hosts file. It
//! applies no search domains, because grant keys are exact names, and keeps no cache across opens.
//! It chases CNAMEs itself over hickory's name-server pool: hickory's own chase reports an
//! exhausted chain as the same "no records" outcome as a proven empty answer.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use hickory_resolver::config::{ConnectionConfig, NameServerConfig, ResolverConfig, ResolverOpts};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::net::xfer::{DnsHandle, FirstAnswer};
use hickory_resolver::net::{DnsError, NetError, NoRecords, RetryDnsHandle};
use hickory_resolver::proto::op::{DnsRequestOptions, Message, Query, ResponseCode};
use hickory_resolver::proto::rr::{Name, RData, Record, RecordType};
use hickory_resolver::{Hosts, NameServerPool, PoolContext, TlsConfig};

use crate::address::is_public;
use crate::error::TcpErrorCode;
use crate::policy::Destination;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Family {
    V4,
    V6,
}

/// One family's outcome. `Incomplete` covers timeouts, server failures, refusals, referrals and
/// unfinished CNAME chains: anything that does not prove the full answer set.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    Complete(Vec<IpAddr>),
    Incomplete,
}

/// The resolver seam. Conformance resolver rows and unit tests substitute it; the server uses
/// [`SystemResolver`].
pub trait Resolve: Send + Sync {
    fn lookup(&self, name: &str, family: Family) -> impl Future<Output = Answer> + Send;
}

/// Selects the one numeric peer for an allowed destination.
pub async fn resolve_destination<R: Resolve>(
    destination: &Destination,
    resolver: &R,
) -> Result<SocketAddr, TcpErrorCode> {
    let port = destination.target.port;
    if let Some(connect) = &destination.connect {
        let ip = connect.ip().expect("overrides are numeric at config load");
        return Ok(SocketAddr::new(ip, connect.port));
    }
    if let Some(ip) = destination.target.ip() {
        return classify(vec![ip]).map(|ip| SocketAddr::new(ip, port));
    }
    let name = &destination.target.host;
    let (v4, v6) = tokio::join!(
        resolver.lookup(name, Family::V4),
        resolver.lookup(name, Family::V6)
    );
    let (Answer::Complete(v4), Answer::Complete(v6)) = (v4, v6) else {
        return Err(TcpErrorCode::DnsFailed);
    };
    classify(v4.into_iter().chain(v6).collect()).map(|ip| SocketAddr::new(ip, port))
}

/// IPv4 answers are preferred when both families answer; the choice is deterministic so the
/// canary row can correlate the dialed address.
fn classify(answers: Vec<IpAddr>) -> Result<IpAddr, TcpErrorCode> {
    if answers.is_empty() {
        return Err(TcpErrorCode::DnsFailed);
    }
    if !answers.iter().all(|&ip| is_public(ip)) {
        return Err(TcpErrorCode::DestinationDenied);
    }
    let first_v4 = answers.iter().find(|ip| ip.is_ipv4());
    Ok(*first_v4.unwrap_or(&answers[0]))
}

/// The most queries one family's lookup sends while following CNAMEs across responses.
const MAX_QUERIES: usize = 8;

type Client = RetryDnsHandle<NameServerPool<TokioRuntimeProvider>>;

/// hickory's name-server pool over tokio, with the hosts file, no search list and no cache.
pub struct SystemResolver {
    client: Client,
    hosts: Hosts,
    request: DnsRequestOptions,
}

impl SystemResolver {
    /// `nameservers` replaces the system list when non-empty.
    pub fn new(nameservers: &[SocketAddr]) -> Result<SystemResolver, String> {
        let (servers, options) = if nameservers.is_empty() {
            system_servers()?
        } else {
            let servers = nameservers.iter().map(nameserver).collect();
            (servers, ResolverOpts::default())
        };
        let mut request = DnsRequestOptions::default();
        request.recursion_desired = options.recursion_desired;
        request.use_edns = options.edns0;
        request.edns_payload_len = options.edns_payload_len;
        let attempts = options.attempts;
        let tls = TlsConfig::new().map_err(|error| format!("resolver: {error}"))?;
        let context = Arc::new(PoolContext::new(options, tls));
        let pool = NameServerPool::from_config(servers, context, TokioRuntimeProvider::default());
        Ok(SystemResolver {
            client: RetryDnsHandle::new(pool, attempts),
            hosts: Hosts::from_system().unwrap_or_default(),
            request,
        })
    }

    async fn chase(&self, name: Name, record_type: RecordType) -> Answer {
        let mut current = name;
        for _ in 0..MAX_QUERIES {
            let query = Query::query(current.clone(), record_type);
            let response = self.client.lookup(query, self.request).first_answer().await;
            let step = match response {
                Ok(response) => answered(&response, &current, record_type),
                Err(error) => Step::Done(unanswered(&error)),
            };
            match step {
                Step::Done(answer) => return answer,
                Step::Follow(next) => current = next,
            }
        }
        Answer::Incomplete
    }
}

fn system_servers() -> Result<(Vec<NameServerConfig>, ResolverOpts), String> {
    let (config, options): (ResolverConfig, ResolverOpts) =
        hickory_resolver::system_conf::read_system_conf()
            .map_err(|error| format!("system resolver: {error}"))?;
    let (_, _, servers) = config.into_parts();
    Ok((servers, options))
}

fn nameserver(address: &SocketAddr) -> NameServerConfig {
    let mut udp = ConnectionConfig::udp();
    udp.port = address.port();
    let mut tcp = ConnectionConfig::tcp();
    tcp.port = address.port();
    NameServerConfig::new(address.ip(), true, vec![udp, tcp])
}

impl Resolve for SystemResolver {
    async fn lookup(&self, name: &str, family: Family) -> Answer {
        let record_type = match family {
            Family::V4 => RecordType::A,
            Family::V6 => RecordType::AAAA,
        };
        // A trailing dot makes the name fully qualified, so no search domain is appended.
        let Ok(name) = Name::from_ascii(format!("{name}.")) else {
            return Answer::Incomplete;
        };
        if let Some(answer) = special_use(&name, family) {
            return answer;
        }
        let query = Query::query(name.clone(), record_type);
        if let Some(lookup) = self.hosts.lookup_static_host(&query) {
            return Answer::Complete(addresses(lookup.answers(), &name, record_type));
        }
        self.chase(name, record_type).await
    }
}

/// RFC 6761: localhost names are loopback and never leave the host; `.invalid` never exists.
fn special_use(name: &Name, family: Family) -> Option<Answer> {
    let zone = |text: &str| Name::from_ascii(text).expect("static zone").zone_of(name);
    if zone("localhost.") {
        let loopback = match family {
            Family::V4 => IpAddr::V4(Ipv4Addr::LOCALHOST),
            Family::V6 => IpAddr::V6(Ipv6Addr::LOCALHOST),
        };
        return Some(Answer::Complete(vec![loopback]));
    }
    zone("invalid.").then(|| Answer::Complete(Vec::new()))
}

enum Step {
    Done(Answer),
    Follow(Name),
}

/// A response with answer records. The addresses come from the end of the CNAME chain the
/// answers link from `name`. With no addresses there, an SOA proves the chain's end has none; a
/// chain that moved without that proof is asked again from its end; anything else is unexplained.
fn answered(response: &Message, name: &Name, record_type: RecordType) -> Step {
    let Some(end) = chain_end(&response.answers, name) else {
        return Step::Done(Answer::Incomplete);
    };
    let found = addresses(&response.answers, &end, record_type);
    if !found.is_empty() {
        return Step::Done(Answer::Complete(found));
    }
    if has_soa(&response.authorities) {
        return Step::Done(Answer::Complete(Vec::new()));
    }
    if end != *name {
        return Step::Follow(end);
    }
    Step::Done(Answer::Incomplete)
}

/// Follows CNAME records from `name` through the answer section. `None` for a loop or a name with
/// more than one CNAME.
fn chain_end(answers: &[Record], name: &Name) -> Option<Name> {
    let mut end = name.clone();
    for _ in 0..=answers.len() {
        let mut targets = answers.iter().filter_map(|record| match &record.data {
            RData::CNAME(target) if record.name == end => Some(&target.0),
            _ => None,
        });
        let Some(target) = targets.next() else {
            return Some(end);
        };
        if targets.next().is_some() {
            return None;
        }
        end = target.clone();
    }
    None
}

fn addresses(answers: &[Record], owner: &Name, record_type: RecordType) -> Vec<IpAddr> {
    answers
        .iter()
        .filter(|record| record.name == *owner && record.record_type() == record_type)
        .filter_map(|record| record.data.ip_addr())
        .collect()
}

fn has_soa(authorities: &[Record]) -> bool {
    authorities
        .iter()
        .any(|record| record.record_type() == RecordType::SOA)
}

/// A response without answer records arrives as an error. NXDOMAIN and NODATA prove an empty
/// family unless the response is a referral (name servers without an SOA). Everything else
/// leaves the answer unknown.
fn unanswered(error: &NetError) -> Answer {
    let NetError::Dns(DnsError::NoRecordsFound(records)) = error else {
        return Answer::Incomplete;
    };
    let NoRecords {
        response_code,
        soa,
        ns,
        ..
    } = records;
    let negative = matches!(
        response_code,
        ResponseCode::NXDomain | ResponseCode::NoError
    );
    let referral = ns.is_some() && soa.is_none();
    if negative && !referral {
        return Answer::Complete(Vec::new());
    }
    Answer::Incomplete
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::destination::Target;
    use std::collections::HashMap;

    struct Fixed(HashMap<Family, Answer>);

    impl Resolve for Fixed {
        async fn lookup(&self, _: &str, family: Family) -> Answer {
            self.0[&family].clone()
        }
    }

    fn answers(v4: Answer, v6: Answer) -> Fixed {
        Fixed(HashMap::from([(Family::V4, v4), (Family::V6, v6)]))
    }

    fn ips(list: &[&str]) -> Answer {
        Answer::Complete(list.iter().map(|ip| ip.parse().unwrap()).collect())
    }

    fn named(host: &str) -> Destination {
        Destination {
            target: Target {
                host: host.into(),
                port: 5432,
            },
            connect: None,
        }
    }

    async fn run(destination: &Destination, resolver: &Fixed) -> Result<String, TcpErrorCode> {
        resolve_destination(destination, resolver)
            .await
            .map(|a| a.to_string())
    }

    #[tokio::test]
    async fn both_families_complete() {
        let both = answers(ips(&["8.8.8.8"]), ips(&["2001:4860::8888"]));
        assert_eq!(
            run(&named("db.example"), &both).await,
            Ok("8.8.8.8:5432".into())
        );
        let v6 = answers(ips(&[]), ips(&["2001:4860::8888"]));
        assert_eq!(
            run(&named("db.example"), &v6).await,
            Ok("[2001:4860::8888]:5432".into())
        );
        let empty = answers(ips(&[]), ips(&[]));
        assert_eq!(
            run(&named("db.example"), &empty).await,
            Err(TcpErrorCode::DnsFailed)
        );
    }

    #[tokio::test]
    async fn an_incomplete_family_fails_closed() {
        let v6_failed = answers(ips(&["8.8.8.8"]), Answer::Incomplete);
        assert_eq!(
            run(&named("db.example"), &v6_failed).await,
            Err(TcpErrorCode::DnsFailed)
        );
        let v4_failed = answers(Answer::Incomplete, ips(&["2001:4860::8888"]));
        assert_eq!(
            run(&named("db.example"), &v4_failed).await,
            Err(TcpErrorCode::DnsFailed)
        );
    }

    #[tokio::test]
    async fn mixed_private_and_mapped_answers_are_denied() {
        for private in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "::1",
            "::ffff:8.8.8.8",
            "fe80::1",
        ] {
            let family_answers = if private.contains(':') {
                answers(ips(&["8.8.8.8"]), ips(&[private]))
            } else {
                answers(ips(&["8.8.8.8", private]), ips(&[]))
            };
            assert_eq!(
                run(&named("db.example"), &family_answers).await,
                Err(TcpErrorCode::DestinationDenied),
                "{private}"
            );
        }
    }

    #[tokio::test]
    async fn literals_and_overrides_skip_dns() {
        let unused = answers(Answer::Incomplete, Answer::Incomplete);
        assert_eq!(
            run(&named("8.8.8.8"), &unused).await,
            Ok("8.8.8.8:5432".into())
        );
        assert_eq!(
            run(&named("10.0.0.1"), &unused).await,
            Err(TcpErrorCode::DestinationDenied)
        );
        assert_eq!(
            run(&named("2001:db8::1"), &unused).await,
            Err(TcpErrorCode::DestinationDenied)
        );
        let overridden = Destination {
            target: Target {
                host: "db.example".into(),
                port: 5432,
            },
            connect: Some(Target {
                host: "127.0.0.1".into(),
                port: 15432,
            }),
        };
        assert_eq!(
            run(&overridden, &unused).await,
            Ok("127.0.0.1:15432".into())
        );
    }
}
