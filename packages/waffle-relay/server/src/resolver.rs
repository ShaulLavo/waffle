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
//! The native resolver reads the system nameservers (or `tcp.resolver`) and the hosts file. It
//! applies no search domains, because grant keys are exact names, and keeps no cache across opens.
//! With the system configuration it honours `resolv.conf`'s `timeout` and `attempts` with their
//! resolv.conf(5) meaning: `attempts` counts every query sent to the nameservers, including the
//! first.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};

use hickory_resolver::config::{
    ConnectionConfig, NameServerConfig, ResolveHosts, ResolverConfig, ResolverOpts,
};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::net::{DnsError, NetError};
use hickory_resolver::proto::op::ResponseCode;
use hickory_resolver::proto::rr::RecordType;
use hickory_resolver::system_conf::read_system_conf;
use hickory_resolver::{Resolver, TokioResolver};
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

/// hickory over tokio with the hosts file, no search list and no cache.
pub struct SystemResolver {
    inner: TokioResolver,
}

impl SystemResolver {
    /// `nameservers` replaces the system list when non-empty.
    pub fn new(nameservers: &[SocketAddr]) -> Result<SystemResolver, String> {
        let provider = TokioRuntimeProvider::default();
        let mut builder = if nameservers.is_empty() {
            let (config, options) =
                read_system_conf().map_err(|error| format!("system resolver: {error}"))?;
            let mut builder = Resolver::builder_with_config(config, provider);
            *builder.options_mut() = system_options(options);
            builder
        } else {
            let servers = nameservers.iter().map(nameserver).collect();
            let mut builder =
                Resolver::builder_with_config(ResolverConfig::from_name_servers(servers), provider);
            *builder.options_mut() = ResolverOpts::default();
            builder
        };
        let options = builder.options_mut();
        options.cache_size = 0;
        options.ndots = 0;
        options.use_hosts_file = ResolveHosts::Always;
        let inner = builder
            .build()
            .map_err(|error| format!("resolver: {error}"))?;
        Ok(SystemResolver { inner })
    }
}

/// hickory parses `attempts` from resolv.conf as-is but counts it as retries after the first query,
/// so `attempts:1` would send two. resolv.conf(5) counts every query, so one fewer retry matches it.
fn system_options(mut options: ResolverOpts) -> ResolverOpts {
    options.attempts = options.attempts.saturating_sub(1);
    options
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
        let lookup = match self.inner.lookup(format!("{name}."), record_type).await {
            Ok(lookup) => lookup,
            Err(error) => return failed(&error),
        };
        if lookup.message().metadata.response_code != ResponseCode::NoError {
            return Answer::Incomplete;
        }
        let addresses = lookup
            .answers()
            .iter()
            .filter(|record| record.record_type() == record_type)
            .filter_map(|record| record.data.ip_addr())
            .collect();
        Answer::Complete(addresses)
    }
}

/// "No records" (NXDOMAIN or NODATA) is an empty family. Everything else leaves it unknown.
fn failed(error: &NetError) -> Answer {
    let NetError::Dns(DnsError::NoRecordsFound(records)) = error else {
        return Answer::Incomplete;
    };
    match records.response_code {
        ResponseCode::NXDomain | ResponseCode::NoError => Answer::Complete(Vec::new()),
        _ => Answer::Incomplete,
    }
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
    fn resolv_conf_attempts_count_every_query() {
        let parse = |text: &str| {
            let (_, options) = hickory_resolver::system_conf::parse_resolv_conf(text).unwrap();
            system_options(options)
        };
        let one = parse("nameserver 192.0.2.53\noptions timeout:2 attempts:1\n");
        assert_eq!(one.timeout, std::time::Duration::from_secs(2));
        assert_eq!(one.attempts, 0);
        // The resolv.conf(5) default of two queries is one retry.
        assert_eq!(parse("nameserver 192.0.2.53\n").attempts, 1);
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
