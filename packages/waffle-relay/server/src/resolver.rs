//! The resolver contract.
//!
//! - A and AAAA are looked up together, under one deadline for the whole resolution of an open. A
//!   reply can contain up to eight CNAME hops. If the final name has no address of the queried
//!   type, the resolver can ask up to eight follow-up questions under the same deadline.
//! - "No records" (NXDOMAIN or NODATA) is an empty family. Any other outcome in either family
//!   (a server failure, a refusal, the resolver's own timeout, a malformed reply, or a reply that
//!   is not NOERROR) fails closed as `dns-failed`. Both families empty is a DNS denial.
//! - The open's budget running out first is `target-timeout`, not a DNS answer.
//! - Every returned address is classified. Mixed public and private answers, and IPv4-mapped
//!   answers, are denied.
//! - The dialer receives exactly one admitted numeric address, never a name.
//! - A numeric `host` is a pin (ADR 008): a candidate vouches for it only when the pin is the
//!   public literal itself or appears in the name's complete, classified answer set.
//! - Every complete answer carries its expiry: the shortest TTL on the CNAME path that produced
//!   it (the links followed and the address records), fixed as an instant when the reply arrived.
//!   UDP peer leases end there; nothing renews it.
//!
//! A reply's CNAME chain is followed only once validated ([`crate::chain`]); an invalid chain
//! fails closed as `dns-failed`. Grants are exact names and every dialed address is classified.
//!
//! The native resolver reads the hosts file, then asks the system nameservers (or `tcp.resolver`)
//! in order, as [`Retry`] describes, following resolv.conf(5) for `timeout`, `attempts` and
//! `edns0`. Each question (the name, then each CNAME target) is asked on its own: one query to one
//! nameserver gets one `timeout` for everything hickory's exchange does for it, the UDP query, the
//! TCP retry after a truncated reply and a reconnect. When it runs out, that question goes to the
//! next nameserver. It applies no search domains, because grant keys are exact names, and keeps no cache
//! across opens. The open's deadline bounds the whole resolution and wins over any retry.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::time::Duration;

use futures_util::StreamExt;
use hickory_resolver::config::{
    ConnectionConfig, NameServerConfig, ProtocolConfig, ResolverConfig, ResolverOpts,
};
use hickory_resolver::net::udp::UdpClientStream;
use hickory_resolver::net::xfer::{DnsExchange, DnsHandle};
use hickory_resolver::net::{DnsError, NetError};
use hickory_resolver::proto::op::{DnsRequestOptions, Query, ResponseCode};
use hickory_resolver::proto::rr::{DNSClass, Name, Record, RecordType};
use hickory_resolver::system_conf::read_system_conf;
use hickory_resolver::{ConnectionProvider, Hosts, NameServerPool, PoolContext, TlsConfig};
use tokio::time::Instant;

use crate::address::is_public;
use crate::chain::{self, MAX_CHAIN};
use crate::destination::Target;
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
    Complete(Addresses),
    Incomplete,
}

/// A complete answer: every address of the family (none for "no records") and the instant the
/// shortest TTL on its CNAME path runs out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Addresses {
    pub list: Vec<IpAddr>,
    pub expires: Instant,
}

/// The largest TTL a record can carry (RFC 2181 section 8). A path with no records at all expires
/// this far out.
pub const MAX_TTL_SECONDS: u32 = i32::MAX as u32;

impl Answer {
    /// `list`, valid for `ttl_seconds` from now.
    pub fn lasting(list: Vec<IpAddr>, ttl_seconds: u32) -> Answer {
        let ttl = Duration::from_secs(ttl_seconds.min(MAX_TTL_SECONDS).into());
        Answer::Complete(Addresses {
            list,
            expires: Instant::now() + ttl,
        })
    }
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
        classify(&[ip])?;
        return Ok(SocketAddr::new(ip, port));
    }
    let answers = resolve_name(&destination.target.host, resolver, deadline).await?;
    Ok(SocketAddr::new(select(&answers.list), port))
}

/// Whether `candidate` vouches for the numeric `pin` (ADR 008 pinned admission): a literal when
/// it is the public pin itself, a name when its complete, classified answer set contains the pin.
/// A name that cannot vouch, whatever the reason, is `destination-denied`; only the open's budget
/// running out is `target-timeout`. No address is selected: the caller dials exactly the pin.
///
/// A name vouches until its answer expires, which it returns; a literal has no DNS bound (`None`).
pub async fn vouches<R: Resolve>(
    candidate: &Target,
    pin: IpAddr,
    resolver: &R,
    deadline: Instant,
) -> Result<Option<Instant>, TcpErrorCode> {
    let answers = match candidate.ip() {
        Some(literal) => classify(&[literal]).map(|()| (vec![literal], None)),
        None => resolve_name(&candidate.host, resolver, deadline)
            .await
            .map(|answers| (answers.list, Some(answers.expires))),
    };
    let (answers, expires) = answers.map_err(|code| match code {
        TcpErrorCode::TargetTimeout => code,
        _ => TcpErrorCode::DestinationDenied,
    })?;
    if !answers.contains(&pin) {
        return Err(TcpErrorCode::DestinationDenied);
    }
    Ok(expires)
}

/// Both families of `name`, looked up together within `deadline`, then classified as a whole. The
/// set expires when the first family's answer does.
async fn resolve_name<R: Resolve>(
    name: &str,
    resolver: &R,
    deadline: Instant,
) -> Result<Addresses, TcpErrorCode> {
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
    let expires = v4.expires.min(v6.expires);
    let list: Vec<IpAddr> = v4.list.into_iter().chain(v6.list).collect();
    classify(&list)?;
    Ok(Addresses { list, expires })
}

/// No answer is `dns-failed`; any answer outside global unicast denies the whole set.
fn classify(answers: &[IpAddr]) -> Result<(), TcpErrorCode> {
    if answers.is_empty() {
        return Err(TcpErrorCode::DnsFailed);
    }
    if !answers.iter().all(|&ip| is_public(ip)) {
        return Err(TcpErrorCode::DestinationDenied);
    }
    Ok(())
}

/// IPv4 answers are preferred when both families answer; the choice is deterministic so the
/// canary row can correlate the dialed address. `answers` is classified and non-empty.
fn select(answers: &[IpAddr]) -> IpAddr {
    let first_v4 = answers.iter().find(|ip| ip.is_ipv4());
    *first_v4.unwrap_or(&answers[0])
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
/// cache. Each nameserver has its own hickory pool, so hickory's standard exchange (UDP, the TCP
/// retry of a truncated reply, response validation) runs against one server at a time. The order,
/// the attempts, each query's deadline and the CNAME chase are this resolver's: hickory's pool
/// checks its deadline only before it starts a round, so a TCP retry could outlast it, and its
/// caching client's chase would put a whole chain under one query's budget.
pub struct SystemResolver {
    /// One pool per nameserver, in order.
    servers: Vec<NameServerPool<OneQuery>>,
    /// The request options hickory's resolver would send: recursion and `edns0`.
    request: DnsRequestOptions,
    /// One query's budget at one nameserver.
    timeout: Duration,
    attempts: u32,
    hosts: Hosts,
}

impl SystemResolver {
    /// `nameservers` replaces the system list and its options when non-empty.
    pub fn new(nameservers: &[SocketAddr]) -> Result<SystemResolver, String> {
        if !nameservers.is_empty() {
            return SystemResolver::configured(nameservers.to_vec(), Retry::DEFAULT, false);
        }
        let (config, options) =
            read_system_conf().map_err(|error| format!("system resolver: {error}"))?;
        let retry = Retry::capped(options.timeout.as_secs(), options.attempts);
        SystemResolver::configured(system_servers(&config), retry, options.edns0)
    }

    /// The given nameservers and retry rule, with the system hosts file.
    pub fn with(servers: Vec<SocketAddr>, retry: Retry) -> SystemResolver {
        SystemResolver::configured(servers, retry, false).expect("resolver options are valid")
    }

    fn configured(
        servers: Vec<SocketAddr>,
        retry: Retry,
        edns0: bool,
    ) -> Result<SystemResolver, String> {
        let options = options(retry.timeout, edns0);
        let mut request = DnsRequestOptions::default();
        request.recursion_desired = options.recursion_desired;
        request.use_edns = options.edns0;
        request.edns_payload_len = options.edns_payload_len;
        let tls = TlsConfig::new().map_err(|error| format!("resolver: {error}"))?;
        let cx = std::sync::Arc::new(PoolContext::new(options, tls));
        let servers = servers
            .iter()
            .map(|&server| {
                NameServerPool::from_config([config(server)], cx.clone(), OneQuery::default())
            })
            .collect();
        Ok(SystemResolver {
            servers,
            request,
            timeout: retry.timeout,
            attempts: retry.attempts,
            hosts: Hosts::from_system().unwrap_or_default(),
        })
    }
}

/// One nameserver over UDP, with TCP for truncated replies. Its negative answers are trusted, as
/// the system resolver trusts them. IPv4-mapped addresses use IPv4 sockets and error reporting.
fn config(server: SocketAddr) -> NameServerConfig {
    let mut udp = ConnectionConfig::udp();
    udp.port = server.port();
    let mut tcp = ConnectionConfig::tcp();
    tcp.port = server.port();
    NameServerConfig::new(server.ip().to_canonical(), true, vec![udp, tcp])
}

/// hickory's options for one exchange: `timeout` for each connection and request, no retries,
/// and `edns0` as configured.
fn options(timeout: Duration, edns0: bool) -> ResolverOpts {
    let mut options = ResolverOpts::default();
    options.timeout = timeout;
    options.attempts = 0;
    options.edns0 = edns0;
    options.cache_size = 0;
    options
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

/// Hickory's TCP exchange and a UDP exchange that sends each query once. On Linux, a UDP socket
/// reports a port refusal that quotes the sent question, so the attempt can fail promptly.
#[derive(Clone, Default)]
struct OneQuery(ResolverRuntime);

impl ConnectionProvider for OneQuery {
    type Conn = DnsExchange<ResolverRuntime>;
    type FutureConn = Pin<Box<dyn Future<Output = Result<Self::Conn, NetError>> + Send + 'static>>;
    type RuntimeProvider = ResolverRuntime;

    fn new_connection(
        &self,
        ip: IpAddr,
        config: &ConnectionConfig,
        cx: &PoolContext,
    ) -> Result<Self::FutureConn, NetError> {
        if !matches!(config.protocol, ProtocolConfig::Udp) {
            return self.0.new_connection(ip, config, cx);
        }
        let builder = UdpClientStream::builder(SocketAddr::new(ip, config.port), self.0.clone())
            .with_timeout(Some(cx.options.timeout))
            .with_max_retries(1)
            .with_os_port_selection(cx.options.os_port_selection)
            .avoid_local_ports(cx.options.avoid_local_udp_ports.clone())
            .with_bind_addr(config.bind_addr);
        Ok(Box::pin(async move { Ok(builder.exchange()) }))
    }

    fn runtime_provider(&self) -> &ResolverRuntime {
        &self.0
    }
}

#[cfg(not(target_os = "linux"))]
use hickory_resolver::net::runtime::TokioRuntimeProvider as ResolverRuntime;
#[cfg(target_os = "linux")]
use linux_udp::ResolverRuntime;

#[cfg(target_os = "linux")]
mod linux_udp {
    use std::io;
    use std::net::SocketAddr;
    use std::os::fd::AsRawFd;
    use std::sync::OnceLock;
    use std::task::{Context, Poll, ready};
    use std::time::Duration;

    use futures_util::future::BoxFuture;
    use hickory_resolver::net::runtime::{DnsUdpSocket, RuntimeProvider, TokioRuntimeProvider};
    use tokio::io::Interest;
    use tokio::net::UdpSocket;

    #[derive(Clone, Default)]
    pub(super) struct ResolverRuntime(TokioRuntimeProvider);

    impl RuntimeProvider for ResolverRuntime {
        type Handle = <TokioRuntimeProvider as RuntimeProvider>::Handle;
        type Timer = <TokioRuntimeProvider as RuntimeProvider>::Timer;
        type Tcp = <TokioRuntimeProvider as RuntimeProvider>::Tcp;
        type Udp = ResolverUdpSocket;

        fn create_handle(&self) -> Self::Handle {
            self.0.create_handle()
        }

        fn connect_tcp(
            &self,
            server: SocketAddr,
            bind: Option<SocketAddr>,
            timeout: Option<Duration>,
        ) -> BoxFuture<'static, io::Result<Self::Tcp>> {
            self.0.connect_tcp(server, bind, timeout)
        }

        fn bind_udp(
            &self,
            local: SocketAddr,
            server: SocketAddr,
        ) -> BoxFuture<'static, io::Result<Self::Udp>> {
            let socket = self.0.bind_udp(local, server);
            Box::pin(async move {
                let socket = socket.await?;
                let (level, option) = error_option(server);
                socket_option(&socket, level, option, 1)?;
                Ok(ResolverUdpSocket {
                    socket,
                    server,
                    question: OnceLock::new(),
                })
            })
        }
    }

    fn error_option(server: SocketAddr) -> (libc::c_int, libc::c_int) {
        if server.is_ipv4() {
            return (libc::IPPROTO_IP, libc::IP_RECVERR);
        }
        (libc::IPPROTO_IPV6, libc::IPV6_RECVERR)
    }

    fn socket_option(
        socket: &UdpSocket,
        level: libc::c_int,
        option: libc::c_int,
        value: libc::c_int,
    ) -> io::Result<()> {
        // SAFETY: the socket owns a live fd and value is a valid int of the supplied size.
        let result = unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                level,
                option,
                std::ptr::from_ref(&value).cast(),
                size_of_val(&value) as libc::socklen_t,
            )
        };
        if result == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) struct ResolverUdpSocket {
        socket: UdpSocket,
        server: SocketAddr,
        // Hickory allocates one socket per UDP send. Keep the exact datagram for its error quote.
        question: OnceLock<Box<[u8]>>,
    }

    impl ResolverUdpSocket {
        fn check_error(&self, buffer: &mut [u8]) -> io::Result<()> {
            let error = self.socket.try_io(Interest::ERROR, || {
                recv_udp_error(&self.socket, self.server, buffer)
            });
            let Ok(error) = error else {
                return Ok(());
            };
            let Some(question) = self.question.get() else {
                return Ok(());
            };
            if error.matches_refusal(self.server, question, buffer) {
                return Err(io::ErrorKind::ConnectionRefused.into());
            }
            Ok(())
        }

        async fn receive(&self, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
            loop {
                let ready = self
                    .socket
                    .ready(Interest::READABLE | Interest::ERROR)
                    .await?;
                tokio::task::consume_budget().await;
                if ready.is_error() {
                    self.check_error(buffer)?;
                }
                if let Ok(reply) = self.socket.try_recv_from(buffer) {
                    return Ok(reply);
                }
            }
        }
    }

    impl DnsUdpSocket for ResolverUdpSocket {
        type Time = <UdpSocket as DnsUdpSocket>::Time;

        fn poll_recv_from(
            &self,
            cx: &mut Context<'_>,
            buffer: &mut [u8],
        ) -> Poll<io::Result<(usize, SocketAddr)>> {
            loop {
                self.check_error(buffer)?;
                let received = ready!(DnsUdpSocket::poll_recv_from(&self.socket, cx, buffer));
                if received.is_ok() {
                    return Poll::Ready(received);
                }
            }
        }

        // Tokio's poll_recv_from only wakes for read readiness. This path also waits on ERR.
        fn recv_from<'socket, 'buffer, 'future>(
            &'socket self,
            buffer: &'buffer mut [u8],
        ) -> BoxFuture<'future, io::Result<(usize, SocketAddr)>>
        where
            'socket: 'future,
            'buffer: 'future,
            Self: 'future,
        {
            Box::pin(self.receive(buffer))
        }

        fn poll_send_to(
            &self,
            cx: &mut Context<'_>,
            buffer: &[u8],
            target: SocketAddr,
        ) -> Poll<io::Result<usize>> {
            let sent = ready!(DnsUdpSocket::poll_send_to(&self.socket, cx, buffer, target));
            let Err(error) = sent else {
                let _ = self.question.set(buffer.into());
                return Poll::Ready(sent);
            };
            // sendto can consume an old asynchronous error before sending the question.
            // Drain that notification and retry the send. A synchronous send error still
            // ends the attempt because no question is outstanding.
            let queued = recv_udp_error(&self.socket, self.server, &mut []);
            if queued.is_ok_and(|queued| queued.is_icmp()) {
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            Poll::Ready(Err(error))
        }
    }

    struct UdpError {
        extended: Option<libc::sock_extended_err>,
        destination: Option<SocketAddr>,
        quote_len: Option<usize>,
    }

    impl UdpError {
        fn is_icmp(&self) -> bool {
            self.extended.is_some_and(|error| {
                matches!(
                    error.ee_origin,
                    libc::SO_EE_ORIGIN_ICMP | libc::SO_EE_ORIGIN_ICMP6
                )
            })
        }

        fn matches_refusal(&self, server: SocketAddr, question: &[u8], buffer: &[u8]) -> bool {
            let Some(error) = self.extended else {
                return false;
            };
            const IPV4_PORT_UNREACHABLE: (u8, u8, u8) = (libc::SO_EE_ORIGIN_ICMP, 3, 3);
            const IPV6_PORT_UNREACHABLE: (u8, u8, u8) = (libc::SO_EE_ORIGIN_ICMP6, 1, 4);
            let port_unreachable = if server.is_ipv4() {
                IPV4_PORT_UNREACHABLE
            } else {
                IPV6_PORT_UNREACHABLE
            };
            error.ee_errno == libc::ECONNREFUSED as u32
                && (error.ee_origin, error.ee_type, error.ee_code) == port_unreachable
                && self.destination == Some(server)
                && self.quote_len.and_then(|len| buffer.get(..len)) == Some(question)
        }
    }

    #[repr(C)]
    struct ErrorControl {
        header: libc::cmsghdr,
        error: libc::sock_extended_err,
        offender: libc::sockaddr_storage,
    }

    const _: () =
        assert!(std::mem::offset_of!(ErrorControl, error) == unsafe { libc::CMSG_LEN(0) } as usize);

    fn recv_udp_error(
        socket: &UdpSocket,
        server: SocketAddr,
        buffer: &mut [u8],
    ) -> io::Result<UdpError> {
        // SAFETY: all fields of the control buffer accept zero initialization.
        let mut control: ErrorControl = unsafe { std::mem::zeroed() };
        let mut iovec = libc::iovec {
            iov_base: buffer.as_mut_ptr().cast(),
            iov_len: buffer.len(),
        };
        // SAFETY: msghdr consists of integers and raw pointers. Zero is valid for both.
        let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
        message.msg_iov = &mut iovec;
        message.msg_iovlen = 1;
        message.msg_control = std::ptr::from_mut(&mut control).cast();
        message.msg_controllen = size_of_val(&control) as _;
        // SAFETY: try_init supplies storage and its length. The other pointers in message refer
        // to live writable buffers of the specified lengths for the duration of recvmsg.
        let (len, destination) = unsafe {
            socket2::SockAddr::try_init(|address, address_len| {
                message.msg_name = address.cast();
                message.msg_namelen = *address_len;
                let len = usize::try_from(libc::recvmsg(
                    socket.as_raw_fd(),
                    &mut message,
                    libc::MSG_ERRQUEUE | libc::MSG_DONTWAIT,
                ))
                .map_err(|_| io::Error::last_os_error())?;
                *address_len = message.msg_namelen;
                Ok(len)
            })
        }?;
        // This socket requests only RECVERR control messages. A truncated control message, or an
        // error that lacks the entire outbound question, cannot end the attempt.
        let min_control = std::mem::offset_of!(ErrorControl, error) + size_of_val(&control.error);
        let has_error = message.msg_flags & libc::MSG_CTRUNC == 0
            && message.msg_controllen >= min_control as _
            && control.header.cmsg_len >= min_control as _
            && (control.header.cmsg_level, control.header.cmsg_type) == error_option(server);
        Ok(UdpError {
            extended: has_error.then_some(control.error),
            destination: destination.as_socket(),
            quote_len: (message.msg_flags & libc::MSG_TRUNC == 0).then_some(len),
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use hickory_resolver::proto::op::{Message, OpCode, Query};
        use hickory_resolver::proto::rr::{Name, RData, Record, RecordType};
        use tokio::io::Interest;
        use tokio::time::timeout;

        async fn client(server: SocketAddr) -> ResolverUdpSocket {
            ResolverRuntime::default()
                .bind_udp("127.0.0.1:0".parse().unwrap(), server)
                .await
                .unwrap()
        }

        fn question(name: &str) -> Message {
            let mut question = Message::query();
            question.metadata.id = 12;
            question.add_query(Query::query(Name::from_ascii(name).unwrap(), RecordType::A));
            question
        }

        #[test]
        fn only_a_port_refusal_with_a_full_matching_quote_ends_the_attempt() {
            let server: SocketAddr = "127.0.0.1:53".parse().unwrap();
            let question = question("current.relay.test.").to_vec().unwrap();
            let refused = libc::sock_extended_err {
                ee_errno: libc::ECONNREFUSED as u32,
                ee_origin: libc::SO_EE_ORIGIN_ICMP,
                ee_type: 3,
                ee_code: 3,
                ee_pad: 0,
                ee_info: 0,
                ee_data: 0,
            };
            let mut error = UdpError {
                extended: Some(refused),
                destination: Some(server),
                quote_len: Some(question.len()),
            };
            assert!(error.matches_refusal(server, &question, &question));

            for errno in [libc::EHOSTUNREACH, libc::EMSGSIZE] {
                error.extended = Some(libc::sock_extended_err {
                    ee_errno: errno as u32,
                    ..refused
                });
                assert!(!error.matches_refusal(server, &question, &question));
            }
            error.extended = Some(refused);
            error.destination = Some("127.0.0.1:54".parse().unwrap());
            assert!(!error.matches_refusal(server, &question, &question));

            error.destination = Some(server);
            error.quote_len = Some(question.len() - 1);
            assert!(!error.matches_refusal(server, &question, &question));
            error.quote_len = None;
            assert!(!error.matches_refusal(server, &question, &question));
        }

        async fn send_question(
            client: &ResolverUdpSocket,
            server: &UdpSocket,
            question: &Message,
        ) -> SocketAddr {
            let payload = question.to_vec().unwrap();
            let target = server.local_addr().unwrap();
            assert_eq!(
                client.send_to(&payload, target).await.unwrap(),
                payload.len()
            );
            let mut buffer = [0; 512];
            let (len, peer) = timeout(Duration::from_secs(5), server.recv_from(&mut buffer))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&buffer[..len], payload);
            peer
        }

        async fn accepts_reply_after_error(
            client: &ResolverUdpSocket,
            server: &UdpSocket,
            peer: SocketAddr,
            question: Message,
        ) {
            use hickory_resolver::proto::rr::rdata::A;

            let mut buffer = [0; 512];
            let mut reply = Message::response(question.metadata.id, OpCode::Query);
            reply.add_answer(Record::from_rdata(
                question.queries[0].name().clone(),
                60,
                RData::A(A("8.8.8.8".parse().unwrap())),
            ));
            reply.add_queries(question.queries);
            let reply = reply.to_vec().unwrap();
            {
                let mut receive = client.recv_from(&mut buffer);
                assert!(futures_util::poll!(&mut receive).is_pending());
                // The notification was consumed before the reply was sent.
                assert_eq!(
                    recv_udp_error(&client.socket, server.local_addr().unwrap(), &mut [])
                        .err()
                        .map(|error| error.kind()),
                    Some(io::ErrorKind::WouldBlock),
                );
                server.send_to(&reply, peer).await.unwrap();
                assert_eq!(
                    timeout(Duration::from_secs(5), receive)
                        .await
                        .unwrap()
                        .unwrap(),
                    (reply.len(), server.local_addr().unwrap()),
                );
            }
            assert_eq!(&buffer[..reply.len()], reply);
        }

        async fn wait_for_error(client: &ResolverUdpSocket) {
            timeout(Duration::from_secs(5), client.socket.ready(Interest::ERROR))
                .await
                .expect("the kernel reported the UDP error")
                .unwrap();
        }

        #[tokio::test]
        async fn a_stale_refusal_for_the_same_nameserver_does_not_hide_the_reply() {
            let guard = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let target = SocketAddr::from(([127, 0, 0, 2], guard.local_addr().unwrap().port()));
            let server = UdpSocket::bind(target).await.unwrap();
            let client = client(target).await;
            let current = question("current.relay.test.");
            let peer = send_question(&client, &server, &current).await;

            drop(server);
            // The old question shares both endpoints, size, and transaction ID with the current one.
            let old = question("earlier.relay.test.").to_vec().unwrap();
            client.socket.send_to(&old, target).await.unwrap();
            wait_for_error(&client).await;
            let server = UdpSocket::bind(target).await.unwrap();
            accepts_reply_after_error(&client, &server, peer, current).await;
        }

        #[tokio::test]
        async fn a_stale_refusal_does_not_prevent_sending_the_question() {
            let guard = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let target = SocketAddr::from(([127, 0, 0, 2], guard.local_addr().unwrap().port()));
            let client = client(target).await;
            let old = question("old.relay.test.").to_vec().unwrap();
            client.socket.send_to(&old, target).await.unwrap();
            wait_for_error(&client).await;

            let server = UdpSocket::bind(target).await.unwrap();
            send_question(&client, &server, &question("current.relay.test.")).await;
        }

        #[tokio::test]
        async fn a_queued_non_refusal_does_not_hide_the_reply() {
            let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let target = server.local_addr().unwrap();
            let client = client(target).await;
            let current = question("current.relay.test.");
            let peer = send_question(&client, &server, &current).await;

            socket_option(
                &client.socket,
                libc::IPPROTO_IP,
                libc::IP_MTU_DISCOVER,
                libc::IP_PMTUDISC_DO,
            )
            .unwrap();
            // One byte above the IPv4 UDP maximum produces a local EMSGSIZE on the error queue.
            let too_large = vec![0; 65_508];
            assert_eq!(
                client
                    .socket
                    .send_to(&too_large, target)
                    .await
                    .unwrap_err()
                    .raw_os_error(),
                Some(libc::EMSGSIZE),
            );
            wait_for_error(&client).await;
            accepts_reply_after_error(&client, &server, peer, current).await;
        }
    }
}

/// What one exchange learned: the first decisive reply's code and Answer section, or that every
/// nameserver failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Exchange {
    /// A NOERROR or NXDOMAIN reply (or a hosts-file answer). The Answer section is the upstream's,
    /// unfiltered; the caller rebuilds the reply it returns.
    Answered {
        code: ResponseCode,
        answers: Vec<Record>,
    },
    /// No nameserver answered decisively within its budget.
    Failed,
}

impl SystemResolver {
    /// The one exchange loop: the hosts file, then each attempt asks each nameserver in order, one
    /// `timeout` per query, until a reply decides. It returns the upstream Answer section as is.
    /// [`Resolve::lookup`] follows CNAME targets with further exchanges, and `/v1/dns` rebuilds
    /// its reply from one; each caller bounds the whole resolution with its own deadline.
    pub async fn exchange(&self, query: &Query) -> Exchange {
        if let Some(lookup) = self.hosts.lookup_static_host(query) {
            return Exchange::Answered {
                code: ResponseCode::NoError,
                answers: lookup.answers().to_vec(),
            };
        }
        for _ in 0..self.attempts {
            for server in &self.servers {
                if let Some(exchange) = self.exchange_once(server, query).await {
                    return exchange;
                }
            }
        }
        Exchange::Failed
    }

    /// One query to one nameserver within `timeout`, whatever its exchange does: the UDP query, the
    /// TCP retry after a truncated reply, a reconnect. A reply that is ready at the deadline is late,
    /// because a timer and a ready result can be polled in either order. `None` sends the question
    /// to the next nameserver.
    async fn exchange_once(
        &self,
        server: &NameServerPool<OneQuery>,
        query: &Query,
    ) -> Option<Exchange> {
        let deadline = Instant::now() + self.timeout;
        let mut replies = server.lookup(query.clone(), self.request);
        let reply = tokio::time::timeout_at(deadline, replies.next()).await;
        if Instant::now() >= deadline {
            return None;
        }
        match reply {
            Ok(Some(Ok(response))) => {
                exchanged(response.metadata.response_code, response.answers.clone())
            }
            Ok(Some(Err(NetError::Dns(DnsError::NoRecordsFound(records))))) => {
                exchanged(records.response_code, Vec::new())
            }
            Ok(Some(Err(NetError::Dns(DnsError::ResponseCode(code))))) => {
                exchanged(code, Vec::new())
            }
            Ok(Some(Err(_)) | None) | Err(_) => None,
        }
    }
}

/// A server failure (SERVFAIL, NOTIMP, REFUSED) tries the next nameserver, NOERROR and NXDOMAIN
/// answer, and any other code fails the exchange.
fn exchanged(code: ResponseCode, answers: Vec<Record>) -> Option<Exchange> {
    match code {
        ResponseCode::NoError | ResponseCode::NXDomain => {
            Some(Exchange::Answered { code, answers })
        }
        ResponseCode::ServFail | ResponseCode::NotImp | ResponseCode::Refused => None,
        _ => Some(Exchange::Failed),
    }
}

/// What one answered question means for an address lookup.
enum Step {
    Done(Answer),
    /// The reply holds only a CNAME chain for the question, ending at this name: ask it next.
    /// The TTL is the shortest on the path so far, the chain's links included.
    Alias(Name, u32),
}

impl Resolve for SystemResolver {
    async fn lookup(&self, name: &str, family: Family) -> Answer {
        let record_type = match family {
            Family::V4 => RecordType::A,
            Family::V6 => RecordType::AAAA,
        };
        // A trailing dot makes the name fully qualified, so no search domain is appended.
        let Ok(mut question) = Name::from_ascii(format!("{name}.")) else {
            return Answer::Incomplete;
        };
        let mut ttl = MAX_TTL_SECONDS;
        for _ in 0..=MAX_CHAIN {
            let query = Query::query(question.clone(), record_type);
            let Exchange::Answered { code, answers } = self.exchange(&query).await else {
                return Answer::Incomplete;
            };
            match decide(code, &answers, &question, record_type, ttl) {
                Step::Alias(target, path_ttl) => (question, ttl) = (target, path_ttl),
                Step::Done(answer) => return answer,
            }
        }
        // More follow-up questions than that fail closed.
        Answer::Incomplete
    }
}

/// An answered exchange is NOERROR or NXDOMAIN. A NOERROR reply can answer for the end of its
/// validated chain, or send the lookup there for another question. An invalid chain fails closed.
/// `ttl` is the shortest TTL on the path before this reply; the answer's expiry also takes the
/// chain's links and the address records into account.
fn decide(
    code: ResponseCode,
    answers: &[Record],
    question: &Name,
    record_type: RecordType,
    ttl: u32,
) -> Step {
    if code != ResponseCode::NoError {
        return Step::Done(Answer::lasting(Vec::new(), ttl));
    }
    let Some(chain) = chain::follow(question, answers) else {
        return Step::Done(Answer::Incomplete);
    };
    let ttl = chain.links.iter().map(|link| link.ttl).fold(ttl, u32::min);
    let records = addresses(answers, chain.end, record_type);
    if records.is_empty() && chain.end != question {
        return Step::Alias(chain.end.clone(), ttl);
    }
    let ttl = records.iter().map(|record| record.ttl).fold(ttl, u32::min);
    let found = records
        .iter()
        .filter_map(|record| record.data.ip_addr())
        .collect();
    Step::Done(Answer::lasting(found, ttl))
}

fn addresses<'a>(records: &'a [Record], owner: &Name, record_type: RecordType) -> Vec<&'a Record> {
    records
        .iter()
        .filter(|record| record.dns_class == DNSClass::IN && &record.name == owner)
        .filter(|record| record.record_type() == record_type && record.data.ip_addr().is_some())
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
        Answer::lasting(list.iter().map(|ip| ip.parse().unwrap()).collect(), 300)
    }

    fn named(host: &str) -> Destination {
        Destination {
            target: Target {
                host: host.into(),
                port: 5432,
            },
            connect: None,
            udp: false,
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
            udp: false,
        };
        assert_eq!(
            run(&overridden, &unused).await,
            Ok("127.0.0.1:15432".into())
        );
    }
}
