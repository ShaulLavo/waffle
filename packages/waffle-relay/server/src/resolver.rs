//! The resolver contract.
//!
//! - A and AAAA are looked up together with hickory's standard lookup, under one deadline for the
//!   whole resolution of an open. The upstream recursive resolver follows CNAMEs.
//! - "No records" (NXDOMAIN or NODATA) is an empty family. Any other outcome in either family
//!   (a server failure, a refusal, the resolver's own timeout, a malformed reply, or a reply that
//!   is not NOERROR) fails closed as `dns-failed`. Both families empty is a DNS denial.
//! - The open's budget running out first is `target-timeout`, not a DNS answer.
//! - Every returned address is classified. Mixed public and private answers, and IPv4-mapped
//!   answers, are denied.
//! - The dialer receives exactly one admitted numeric address, never a name.
//!
//! The relay does not audit the upstream's CNAME work: grants are exact names and every dialed
//! address is classified, so a broken chain can only lead to an address the relay would accept
//! anyway, or to a denial.
//!
//! The native resolver reads the hosts file, then asks the system nameservers (or `tcp.resolver`)
//! in order, as [`Retry`] describes, following resolv.conf(5) for `timeout`, `attempts` and
//! `edns0`. It applies no search domains, because grant keys are exact names, and keeps no cache
//! across opens. The open's deadline bounds the whole resolution and wins over any retry.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use futures_util::{Stream, StreamExt};
use hickory_resolver::Hosts;
use hickory_resolver::config::ResolverConfig;
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::net::tcp::TcpClientStream;
use hickory_resolver::net::udp::UdpClientStream;
use hickory_resolver::net::{DnsError, DnsHandle, NetError};
use hickory_resolver::proto::op::{DnsRequestOptions, DnsResponse, Query, ResponseCode};
use hickory_resolver::proto::rr::{Name, Record, RecordType};
use hickory_resolver::system_conf::read_system_conf;
use tokio::time::Instant;

use crate::address::is_public;
use crate::error::TcpErrorCode;
use crate::policy::Destination;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Family {
    V4,
    V6,
}

/// One family's outcome. `Incomplete` covers every outcome other than an answer or "no records".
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

/// Selects the one numeric peer for an allowed destination. Name resolution must finish by
/// `deadline`, the open's budget; running out of it is `target-timeout`.
pub async fn resolve_destination<R: Resolve>(
    destination: &Destination,
    resolver: &R,
    deadline: Instant,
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
    let both = async {
        tokio::join!(
            resolver.lookup(name, Family::V4),
            resolver.lookup(name, Family::V6)
        )
    };
    let Ok(answers) = tokio::time::timeout_at(deadline, both).await else {
        return Err(TcpErrorCode::TargetTimeout);
    };
    let (Answer::Complete(v4), Answer::Complete(v6)) = answers else {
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

/// How the native resolver retries, with resolv.conf(5)'s meaning and caps: each attempt sends one
/// query to each nameserver in order, waiting up to `timeout` for each, and moves to the next
/// nameserver only after the previous one failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Retry {
    pub timeout: Duration,
    pub attempts: u32,
}

impl Retry {
    /// resolv.conf(5)'s defaults, used for `tcp.resolver`.
    pub const DEFAULT: Retry = Retry {
        timeout: Duration::from_secs(5),
        attempts: 2,
    };

    /// `options timeout:n attempts:n`, capped at 30 seconds and 5 attempts. A zero is raised to
    /// one, as the system resolver does.
    pub fn capped(timeout_seconds: u64, attempts: usize) -> Retry {
        Retry {
            timeout: Duration::from_secs(timeout_seconds.clamp(1, 30)),
            attempts: attempts.clamp(1, 5) as u32,
        }
    }
}

/// The hosts file, then the nameservers in order, one query at a time, with no search list and no
/// cache. hickory supplies the wire format and the UDP and TCP transports; its resolver's server
/// pool is not used, because it queries servers in parallel and retransmits within a timeout.
pub struct SystemResolver {
    servers: Vec<SocketAddr>,
    retry: Retry,
    /// resolv.conf's `options edns0`.
    edns0: bool,
    hosts: Hosts,
}

impl SystemResolver {
    /// `nameservers` replaces the system list and its options when non-empty.
    pub fn new(nameservers: &[SocketAddr]) -> Result<SystemResolver, String> {
        if !nameservers.is_empty() {
            return Ok(SystemResolver::with(nameservers.to_vec(), Retry::DEFAULT));
        }
        let (config, options) =
            read_system_conf().map_err(|error| format!("system resolver: {error}"))?;
        let servers = system_servers(&config);
        let retry = Retry::capped(options.timeout.as_secs(), options.attempts);
        let mut resolver = SystemResolver::with(servers, retry);
        resolver.edns0 = options.edns0;
        Ok(resolver)
    }

    /// The given nameservers and retry rule, with the system hosts file.
    pub fn with(servers: Vec<SocketAddr>, retry: Retry) -> SystemResolver {
        let hosts = Hosts::from_system().unwrap_or_default();
        SystemResolver {
            servers,
            retry,
            edns0: false,
            hosts,
        }
    }
}

/// One address per configured nameserver, in file order. hickory lists a UDP and a TCP connection
/// for each; both use the same address.
fn system_servers(config: &ResolverConfig) -> Vec<SocketAddr> {
    config
        .name_servers()
        .iter()
        .map(|server| {
            let port = server
                .connections
                .first()
                .map_or(53, |connection| connection.port);
            SocketAddr::new(server.ip, port)
        })
        .collect()
}

/// What one query to one nameserver decided.
enum Step {
    Done(Answer),
    /// The nameserver failed (no reply in time, SERVFAIL, NOTIMP, REFUSED or a transport error):
    /// try the next one.
    Next,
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
        let query = Query::query(name, record_type);
        if let Some(lookup) = self.hosts.lookup_static_host(&query) {
            return Answer::Complete(addresses(lookup.answers(), record_type));
        }
        for _ in 0..self.retry.attempts {
            for &server in &self.servers {
                let step = ask(server, &query, self.retry.timeout, self.edns0).await;
                if let Step::Done(answer) = step {
                    return answer;
                }
            }
        }
        Answer::Incomplete
    }
}

/// One query over UDP with no retransmission, then over TCP if the reply was truncated, within
/// `timeout` in all.
async fn ask(server: SocketAddr, query: &Query, timeout: Duration, edns0: bool) -> Step {
    let deadline = Instant::now() + timeout;
    let mut options = DnsRequestOptions::default();
    options.use_edns = edns0;
    let provider = TokioRuntimeProvider::default();
    let udp = UdpClientStream::builder(server, provider.clone())
        .with_timeout(Some(timeout))
        .with_max_retries(1)
        .exchange();
    let reply = udp.lookup(query.clone(), options);
    let response = match first(reply, deadline).await {
        Some(Ok(response)) if response.metadata.truncation => {
            let tcp = TcpClientStream::exchange(server, None, timeout, None, provider);
            let Ok(Ok(tcp)) = tokio::time::timeout_at(deadline, tcp).await else {
                return Step::Next;
            };
            first(tcp.lookup(query.clone(), options), deadline).await
        }
        other => other,
    };
    match response {
        Some(Ok(response)) => decide(&response, query.query_type()),
        Some(Err(error)) => failed(&error),
        None => Step::Next,
    }
}

async fn first<S>(mut replies: S, deadline: Instant) -> Option<Result<DnsResponse, NetError>>
where
    S: Stream<Item = Result<DnsResponse, NetError>> + Unpin,
{
    tokio::time::timeout_at(deadline, replies.next())
        .await
        .ok()
        .flatten()
}

/// NOERROR answers count, and NXDOMAIN is a definitive empty family. SERVFAIL, NOTIMP and REFUSED
/// move to the next nameserver, as the system resolver does; any other code fails the lookup.
fn decide(response: &DnsResponse, record_type: RecordType) -> Step {
    match response.metadata.response_code {
        ResponseCode::NoError => {
            Step::Done(Answer::Complete(addresses(&response.answers, record_type)))
        }
        ResponseCode::NXDomain => Step::Done(Answer::Complete(Vec::new())),
        ResponseCode::ServFail | ResponseCode::NotImp | ResponseCode::Refused => Step::Next,
        _ => Step::Done(Answer::Incomplete),
    }
}

/// hickory reports some replies as errors: "no records" (NXDOMAIN or NODATA) is an empty family,
/// a refusal or server failure moves on, and anything else (a timeout, a transport error) moves on.
fn failed(error: &NetError) -> Step {
    let NetError::Dns(DnsError::NoRecordsFound(records)) = error else {
        return Step::Next;
    };
    match records.response_code {
        ResponseCode::NXDomain | ResponseCode::NoError => Step::Done(Answer::Complete(Vec::new())),
        ResponseCode::ServFail | ResponseCode::NotImp | ResponseCode::Refused => Step::Next,
        _ => Step::Done(Answer::Incomplete),
    }
}

/// The addresses of the queried type; CNAMEs the upstream followed are skipped.
fn addresses(records: &[Record], record_type: RecordType) -> Vec<IpAddr> {
    records
        .iter()
        .filter(|record| record.record_type() == record_type)
        .filter_map(|record| record.data.ip_addr())
        .collect()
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
        let deadline = Instant::now() + std::time::Duration::from_secs(10);
        resolve_destination(destination, resolver, deadline)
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

    /// Never answers.
    struct Silent;

    impl Resolve for Silent {
        async fn lookup(&self, _: &str, _: Family) -> Answer {
            std::future::pending().await
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_budget_running_out_is_a_target_timeout() {
        let deadline = Instant::now() + std::time::Duration::from_secs(1);
        assert_eq!(
            resolve_destination(&named("db.example"), &Silent, deadline).await,
            Err(TcpErrorCode::TargetTimeout)
        );
        assert_eq!(Instant::now(), deadline);
    }

    #[test]
    fn resolv_conf_options_are_capped() {
        assert_eq!(
            Retry::capped(2, 1),
            Retry {
                timeout: Duration::from_secs(2),
                attempts: 1
            }
        );
        assert_eq!(
            Retry::capped(60, 9),
            Retry {
                timeout: Duration::from_secs(30),
                attempts: 5
            }
        );
        assert_eq!(
            Retry::capped(0, 0),
            Retry {
                timeout: Duration::from_secs(1),
                attempts: 1
            }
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
