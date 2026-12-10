//! The compiled relay policy: limits, the destination allowlist, Origins, the token key, the
//! optional issuer and the DNS scope, plus [`Policy::grant`], the transport-qualified operator ∩
//! token check every route shares, [`Policy::authorize`], the TCP open policy both carriers
//! share, with pinned admission for numeric targets (ADR 008), and [`Policy::admit_datagram`],
//! the same pinned admission for a UDP association's new destination.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use tokio::time::Instant;

use crate::admission::{Admissions, StreamAdmission, SubjectAdmission};
use crate::destination::{Target, canonical_destination};
use crate::error::TcpErrorCode;
use crate::protocol::MAX_PIN_NAMES;
use crate::resolver::{Resolve, resolve_destination, vouches};
use crate::token::{self, Claims, TokenKey};

pub const MAX_OPEN_BYTES: u32 = 8192;
pub const MIN_WINDOW_BYTES: u32 = 16_384;
pub const MAX_WINDOW_BYTES: u32 = 262_144;
const MAIL_PORTS: [u16; 3] = [25, 465, 587];
/// A name is looked up once per address family.
const LOOKUPS_PER_NAME: u64 = 2;
/// The most DNS lookups one open runs: each candidate name of a pinned open, A and AAAA.
pub const LOOKUPS_PER_OPEN: u64 = MAX_PIN_NAMES as u64 * LOOKUPS_PER_NAME;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub max_connections: u32,
    pub max_connections_per_subject: u32,
    pub attempts_per_minute: u32,
    pub max_subjects: u32,
    pub max_open_bytes: u32,
    pub header_timeout_ms: u32,
    pub connect_timeout_ms: u32,
    pub idle_timeout_ms: u32,
    pub window_bytes: u32,
    /// Outbound datagrams per subject in each fixed one-second window, across its associations.
    pub udp_datagrams_per_second: u32,
    /// Outbound datagram payload bytes per subject in each fixed one-second window.
    pub udp_bytes_per_second: u32,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            max_connections: 64,
            max_connections_per_subject: 16,
            attempts_per_minute: 30,
            max_subjects: 4096,
            max_open_bytes: MAX_OPEN_BYTES,
            header_timeout_ms: 5000,
            connect_timeout_ms: 10_000,
            idle_timeout_ms: 900_000,
            window_bytes: MAX_WINDOW_BYTES,
            udp_datagrams_per_second: 1000,
            udp_bytes_per_second: 4 * 1024 * 1024,
        }
    }
}

impl Limits {
    /// The `tcp.limits` field names, in config order.
    pub const FIELDS: [&'static str; 11] = [
        "maxConnections",
        "maxConnectionsPerSubject",
        "attemptsPerMinute",
        "maxSubjects",
        "maxOpenBytes",
        "headerTimeoutMs",
        "connectTimeoutMs",
        "idleTimeoutMs",
        "windowBytes",
        "udpDatagramsPerSecond",
        "udpBytesPerSecond",
    ];

    /// Sets one field from a JSON integer, checking the range every limit shares: 1 through
    /// 2^31 - 1, or 0 through 2^31 - 1 for `idleTimeoutMs` (0 disables the idle timer).
    pub fn set(&mut self, field: &str, value: Option<i64>) -> Result<(), String> {
        let minimum = if field == "idleTimeoutMs" { 0 } else { 1 };
        let value = value
            .filter(|value| (minimum..=i64::from(i32::MAX)).contains(value))
            .ok_or_else(|| {
                format!("tcp.limits.{field} must be an integer from {minimum} through 2147483647")
            })?;
        let value = value as u32;
        let slot = match field {
            "maxConnections" => &mut self.max_connections,
            "maxConnectionsPerSubject" => &mut self.max_connections_per_subject,
            "attemptsPerMinute" => &mut self.attempts_per_minute,
            "maxSubjects" => &mut self.max_subjects,
            "maxOpenBytes" => &mut self.max_open_bytes,
            "headerTimeoutMs" => &mut self.header_timeout_ms,
            "connectTimeoutMs" => &mut self.connect_timeout_ms,
            "idleTimeoutMs" => &mut self.idle_timeout_ms,
            "windowBytes" => &mut self.window_bytes,
            "udpDatagramsPerSecond" => &mut self.udp_datagrams_per_second,
            "udpBytesPerSecond" => &mut self.udp_bytes_per_second,
            _ => return Err("tcp.limits has an unknown field".into()),
        };
        *slot = value;
        Ok(())
    }

    /// Header and window limits may be lowered, never raised above the protocol maxima.
    pub fn check_protocol(&self) -> Result<(), String> {
        if self.max_open_bytes > MAX_OPEN_BYTES {
            return Err(format!(
                "tcp.limits.maxOpenBytes exceeds the protocol maximum {MAX_OPEN_BYTES}"
            ));
        }
        if !(MIN_WINDOW_BYTES..=MAX_WINDOW_BYTES).contains(&self.window_bytes) {
            return Err(format!(
                "tcp.limits.windowBytes must be from {MIN_WINDOW_BYTES} through {MAX_WINDOW_BYTES}"
            ));
        }
        Ok(())
    }
}

/// The transport a grant names. Every operator entry and the token's `dst` claim grant TCP; an
/// entry with `udp: true` and the token's `udp` claim grant UDP.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transport {
    Tcp,
    Udp,
}

/// An allowed destination: the guest-visible key, an optional operator-only numeric override, and
/// whether the entry also grants UDP.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Destination {
    pub target: Target,
    pub connect: Option<Target>,
    pub udp: bool,
}

impl Destination {
    /// Whether the operator grants this destination for `transport`.
    pub fn carries(&self, transport: Transport) -> bool {
        match transport {
            Transport::Tcp => true,
            Transport::Udp => self.udp,
        }
    }
}

/// A destination entry as configured, before policy checks.
#[derive(Clone, Debug)]
pub struct DestinationEntry {
    pub target: Target,
    pub connect: Option<Target>,
    pub allow_mail: bool,
    pub udp: bool,
}

#[derive(Clone, Debug)]
pub struct Issuer {
    pub credential: String,
    pub ttl_seconds: u32,
    /// The TCP scope the issuer may grant.
    pub destinations: Vec<Target>,
    /// The UDP scope the issuer may grant.
    pub udp: Vec<Target>,
}

#[derive(Debug)]
pub struct Policy {
    pub destinations: HashMap<Target, Destination>,
    pub origins: HashSet<String>,
    pub key: TokenKey,
    pub issuer: Option<Issuer>,
    pub limits: Limits,
    /// `dns.public`: the operator's DNS scope is every public name, not only its entries' names.
    pub dns_public: bool,
}

impl Policy {
    pub fn new(
        secret: &[u8],
        entries: Vec<DestinationEntry>,
        issuer: Option<Issuer>,
        limits: Limits,
        origins: Vec<String>,
    ) -> Result<Policy, String> {
        let key =
            TokenKey::new(secret).ok_or("the TCP token secret must contain at least 32 bytes")?;
        limits.check_protocol()?;
        let mut destinations = HashMap::new();
        for entry in entries {
            let destination = allowed(entry)?;
            let key = destination.target.clone();
            if destinations.insert(key, destination).is_some() {
                return Err("duplicate TCP destination".into());
            }
        }
        if let Some(issuer) = &issuer {
            check_issuer(issuer, secret, &destinations)?;
        }
        Ok(Policy {
            destinations,
            origins: origins.into_iter().collect(),
            key,
            issuer,
            limits,
            dns_public: false,
        })
    }

    /// Opens the operator's DNS scope to every public name (`dns.public: true`).
    pub fn with_public_dns(self, dns_public: bool) -> Policy {
        Policy { dns_public, ..self }
    }

    /// The grant check every route shares, for one transport: the token's scope first, then the
    /// operator's allowlist. Outside the token's scope is `relay-auth`; outside the operator's is
    /// `destination-denied`. An absent `dst` claim keeps the operator's TCP scope, an absent `udp`
    /// claim grants no UDP, and an empty claim grants nothing for its transport.
    pub fn grant(
        &self,
        claims: &Claims,
        transport: Transport,
        requested: &Target,
    ) -> Result<&Destination, TcpErrorCode> {
        if !token_grants(claims, transport, requested) {
            return Err(TcpErrorCode::RelayAuth);
        }
        self.destinations
            .get(requested)
            .filter(|destination| destination.carries(transport))
            .ok_or(TcpErrorCode::DestinationDenied)
    }

    /// The effective open policy, in the TypeScript server's order: token, subject admission,
    /// canonical request, token scope, allowlist, then resolution. A numeric `host` takes pinned
    /// admission instead of the last three ([`Policy::admit_pin`]). A denial carries whatever it
    /// had learned, for the denial log.
    ///
    /// The caller reserves the global stream slot before reading the open header and hands it in,
    /// so no open reaches DNS without holding one. A denial, or dropping the future, releases it;
    /// an admitted open carries it in [`Authorized`].
    ///
    /// The open's budget, `connectTimeoutMs`, starts here. Resolution must finish within it: a
    /// lookup that completes at or after the deadline is `target-timeout`, even when its answers
    /// were ready before the timer was polled. `dns-failed` is the resolver's own failure. [`Authorized::remaining`] carries what is left to the
    /// dial.
    pub async fn authorize<R: Resolve>(
        &self,
        stream: StreamAdmission,
        admissions: &Admissions,
        resolver: &R,
        open: &OpenRequest<'_>,
    ) -> Result<Authorized, Denied> {
        let deadline =
            Instant::now() + Duration::from_millis(self.limits.connect_timeout_ms.into());
        let claims = token::verify(&self.key, open.token, open.now_seconds)
            .map_err(|_| Denied::new(TcpErrorCode::RelayAuth))?;
        let subject = token::subject(&claims, open.token);
        let deny = |code| Denied {
            code,
            subject: Some(subject.clone()),
            destination: None,
        };
        let admission = admissions
            .subject(&subject, open.now_ms)
            .map_err(|_| deny(TcpErrorCode::Limit))?;
        let requested = canonical_destination(open.host, open.port)
            .map_err(|_| deny(TcpErrorCode::DestinationDenied))?;
        let deny = |code| Denied {
            code,
            subject: Some(subject.clone()),
            destination: Some(requested.clone()),
        };
        let resolved = self
            .select_peer(&claims, &requested, open.names, resolver, deadline)
            .await;
        // The deadline decides first: a lookup that ends at or after it is target-timeout whatever
        // it returned, the same outcome as when the timer is polled before the answers.
        if remaining(deadline).is_none() {
            return Err(deny(TcpErrorCode::TargetTimeout));
        }
        let peer = resolved.map_err(deny)?;
        Ok(Authorized {
            subject,
            destination: requested,
            peer,
            deadline,
            stream,
            admission,
        })
    }

    /// The one peer a TCP open may dial. A named `host` keeps today's resolver selection and
    /// operator override, and carries no candidate names. A numeric `host` is the pin.
    async fn select_peer<R: Resolve>(
        &self,
        claims: &Claims,
        requested: &Target,
        names: &[String],
        resolver: &R,
        deadline: Instant,
    ) -> Result<SocketAddr, TcpErrorCode> {
        let Some(pin) = requested.ip() else {
            if !names.is_empty() {
                return Err(TcpErrorCode::Protocol);
            }
            let entry = self.grant(claims, Transport::Tcp, requested)?;
            return resolve_destination(entry, resolver, deadline).await;
        };
        let names = candidate_names(names, requested.port)?;
        let admitted = self
            .admit_pin(
                claims,
                Transport::Tcp,
                requested,
                pin,
                &names,
                resolver,
                deadline,
            )
            .await?;
        Ok(admitted.peer)
    }

    /// Pinned admission of one UDP destination: `requested` is the numeric peer a datagram is
    /// addressed to and `names` its candidate names, exactly as a numeric TCP open (ADR 008). The
    /// admission must finish by `deadline`. A name that is not exactly one canonical hostname is
    /// `protocol`.
    pub async fn admit_datagram<R: Resolve>(
        &self,
        claims: &Claims,
        requested: &Target,
        names: &[String],
        resolver: &R,
        deadline: Instant,
    ) -> Result<Admitted, TcpErrorCode> {
        let pin = requested.ip().ok_or(TcpErrorCode::Protocol)?;
        let names = candidate_names(names, requested.port)?;
        let admitted = self
            .admit_pin(
                claims,
                Transport::Udp,
                requested,
                pin,
                &names,
                resolver,
                deadline,
            )
            .await;
        if remaining(deadline).is_none() {
            return Err(TcpErrorCode::TargetTimeout);
        }
        admitted
    }

    /// Pinned admission (ADR 008): the literal `requested`, then each name, is a candidate. Each
    /// must pass [`Policy::grant`] for `transport` and the exact port, must not be an override
    /// entry, and must vouch for `pin` ([`vouches`]). The first that does admits exactly the pin.
    /// Otherwise the open is refused with the last candidate's refusal; it never falls back to an
    /// unpinned open. Running out of the budget ends it as `target-timeout` at once.
    #[allow(clippy::too_many_arguments)]
    async fn admit_pin<R: Resolve>(
        &self,
        claims: &Claims,
        transport: Transport,
        requested: &Target,
        pin: IpAddr,
        names: &[Target],
        resolver: &R,
        deadline: Instant,
    ) -> Result<Admitted, TcpErrorCode> {
        let mut refusal = TcpErrorCode::DestinationDenied;
        for candidate in std::iter::once(requested).chain(names) {
            // A candidate after the budget ran out would only start lookups nobody waits for.
            if remaining(deadline).is_none() {
                return Err(TcpErrorCode::TargetTimeout);
            }
            let vouched = self
                .vouch(claims, transport, candidate, pin, resolver, deadline)
                .await;
            refusal = match vouched {
                Ok(expires) => {
                    let peer = SocketAddr::new(pin, requested.port);
                    return Ok(Admitted { peer, expires });
                }
                Err(TcpErrorCode::TargetTimeout) => return Err(TcpErrorCode::TargetTimeout),
                Err(code) => code,
            };
        }
        Err(refusal)
    }

    async fn vouch<R: Resolve>(
        &self,
        claims: &Claims,
        transport: Transport,
        candidate: &Target,
        pin: IpAddr,
        resolver: &R,
        deadline: Instant,
    ) -> Result<Option<Instant>, TcpErrorCode> {
        let entry = self.grant(claims, transport, candidate)?;
        // An override remaps the guest-visible endpoint, so it never admits a pin.
        if entry.connect.is_some() {
            return Err(TcpErrorCode::DestinationDenied);
        }
        vouches(candidate, pin, resolver, deadline).await
    }
}

/// The candidate names of a pinned open, keyed at the open's port. A name that is not exactly one
/// canonical hostname as sent (another spelling, or an IP literal) is a malformed open: the client
/// canonicalizes before it sends.
fn candidate_names(names: &[String], port: u16) -> Result<Vec<Target>, TcpErrorCode> {
    names
        .iter()
        .map(|name| {
            canonical_destination(name, Some(port.into()))
                .ok()
                .filter(|target| target.ip().is_none() && target.host == *name)
                .ok_or(TcpErrorCode::Protocol)
        })
        .collect()
}

fn allowed(entry: DestinationEntry) -> Result<Destination, String> {
    let override_numeric = entry.connect.as_ref().is_none_or(|c| c.ip().is_some());
    if !override_numeric {
        return Err("TCP overrides must be numeric addresses".into());
    }
    let mail = MAIL_PORTS.contains(&entry.target.port)
        || entry
            .connect
            .as_ref()
            .is_some_and(|c| MAIL_PORTS.contains(&c.port));
    if mail && !entry.allow_mail {
        return Err("Mail ports (25, 465, 587) require allowMail".into());
    }
    Ok(Destination {
        target: entry.target,
        connect: entry.connect,
        udp: entry.udp,
    })
}

fn token_grants(claims: &Claims, transport: Transport, requested: &Target) -> bool {
    match transport {
        Transport::Tcp => claims
            .dst
            .as_ref()
            .is_none_or(|scope| scope.contains(requested)),
        Transport::Udp => claims
            .udp
            .as_ref()
            .is_some_and(|scope| scope.contains(requested)),
    }
}

fn check_issuer(
    issuer: &Issuer,
    secret: &[u8],
    destinations: &HashMap<Target, Destination>,
) -> Result<(), String> {
    if issuer.credential.as_bytes() == secret {
        return Err("the issuer credential and the TCP token secret must be distinct".into());
    }
    let length = issuer.credential.len();
    if !(32..=4096).contains(&length) || !crate::js::printable(&issuer.credential) {
        return Err("the issuer credential must be 32 to 4096 printable ASCII characters".into());
    }
    if !(1..=86_400).contains(&issuer.ttl_seconds) {
        return Err("tcp.issuer.ttlSeconds must be an integer from 1 through 86400".into());
    }
    if issuer
        .destinations
        .iter()
        .any(|target| !destinations.contains_key(target))
    {
        return Err("the issuer scope exceeds the TCP allowlist".into());
    }
    let carries_udp = |target| {
        destinations
            .get(target)
            .is_some_and(|destination| destination.udp)
    };
    if !issuer.udp.iter().all(carries_udp) {
        return Err("the issuer UDP scope exceeds the UDP allowlist".into());
    }
    Ok(())
}

/// The policy-relevant fields of an open header.
#[derive(Clone, Copy, Debug)]
pub struct OpenRequest<'a> {
    pub token: &'a str,
    pub host: &'a str,
    /// The header's `port`, narrowed by [`crate::js::safe_integer`].
    pub port: Option<i64>,
    /// Candidate names for a numeric `host`, at most [`MAX_PIN_NAMES`].
    pub names: &'a [String],
    /// Unix seconds, for token expiry.
    pub now_seconds: i64,
    /// Monotonic milliseconds, for the per-minute admission window.
    pub now_ms: u64,
}

/// A pin that pinned admission admitted: exactly the peer to reach, and when the name that vouched
/// for it stops vouching (its answer's expiry), or `None` when the literal itself vouched.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Admitted {
    pub peer: SocketAddr,
    pub expires: Option<Instant>,
}

/// An admitted open. Dropping it releases the global slot and the subject admission.
#[derive(Debug)]
pub struct Authorized {
    pub subject: String,
    pub destination: Target,
    pub peer: SocketAddr,
    /// The end of the open's `connectTimeoutMs` budget. Read it through [`Authorized::remaining`].
    pub deadline: Instant,
    pub stream: StreamAdmission,
    pub admission: SubjectAdmission,
}

impl Authorized {
    /// The time left in the open's budget, or `None` once it has run out. The dial checks this
    /// before it starts and again when it completes, because a timer and a ready result can be
    /// polled in either order.
    pub fn remaining(&self) -> Option<Duration> {
        remaining(self.deadline)
    }
}

/// The one deadline check: the budget has run out at the deadline itself, not only after it.
pub fn remaining(deadline: Instant) -> Option<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    (!left.is_zero()).then_some(left)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Denied {
    pub code: TcpErrorCode,
    pub subject: Option<String>,
    pub destination: Option<Target>,
}

impl Denied {
    fn new(code: TcpErrorCode) -> Denied {
        Denied {
            code,
            subject: None,
            destination: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolver::{Answer, Family};
    use serde_json::json;

    const SECRET: [u8; 32] = [3; 32];

    struct Public;

    impl Resolve for Public {
        async fn lookup(&self, _: &str, family: Family) -> Answer {
            match family {
                Family::V4 => Answer::lasting(vec!["8.8.8.8".parse().unwrap()], 300),
                Family::V6 => Answer::lasting(Vec::new(), 300),
            }
        }
    }

    fn target(host: &str, port: u16) -> Target {
        Target {
            host: host.into(),
            port,
        }
    }

    fn entry(host: &str, port: u16) -> DestinationEntry {
        DestinationEntry {
            target: target(host, port),
            connect: None,
            allow_mail: false,
            udp: false,
        }
    }

    fn policy(entries: Vec<DestinationEntry>) -> Policy {
        Policy::new(&SECRET, entries, None, Limits::default(), Vec::new()).unwrap()
    }

    fn token(claims: serde_json::Value) -> String {
        token::mint(&TokenKey::new(&SECRET).unwrap(), &claims, 100).unwrap()
    }

    async fn open(
        policy: &Policy,
        admissions: &Admissions,
        token: &str,
        host: &str,
    ) -> Result<Authorized, Denied> {
        let request = OpenRequest {
            token,
            host,
            port: Some(5432),
            names: &[],
            now_seconds: 100,
            now_ms: 0,
        };
        let stream = admissions
            .reserve()
            .map_err(|_| Denied::new(TcpErrorCode::Limit))?;
        policy
            .authorize(stream, admissions, &Public, &request)
            .await
    }

    /// A resolver that never answers, and counts the lookups that reached it.
    #[derive(Default)]
    struct Stalled(std::sync::atomic::AtomicUsize);

    impl Stalled {
        fn lookups(&self) -> usize {
            self.0.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl Resolve for Stalled {
        async fn lookup(&self, _: &str, _: Family) -> Answer {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::pending().await
        }
    }

    /// A resolver whose answer (one IPv4 address) becomes ready only when the test opens the gate.
    struct Gated {
        gate: tokio::sync::watch::Receiver<bool>,
        v4: &'static str,
    }

    impl Resolve for Gated {
        async fn lookup(&self, _: &str, family: Family) -> Answer {
            let mut gate = self.gate.clone();
            let _ = gate.wait_for(|open| *open).await;
            match family {
                Family::V4 => Answer::lasting(vec![self.v4.parse().unwrap()], 300),
                Family::V6 => Answer::lasting(Vec::new(), 300),
            }
        }
    }

    /// Runs one open whose lookup answers `v4` only after its 1,000 ms budget has run out exactly,
    /// with the answers ready before the next poll. Returns the outcome and the active slot count.
    async fn answer_at_the_deadline(v4: &'static str) -> (Result<(), TcpErrorCode>, u32) {
        let limits = Limits {
            connect_timeout_ms: 1000,
            ..Limits::default()
        };
        let entries = vec![entry("db.example", 5432)];
        let policy = Policy::new(&SECRET, entries, None, limits, Vec::new()).unwrap();
        let admissions = Admissions::new(&policy.limits);
        let (open_gate, gate) = tokio::sync::watch::channel(false);
        let resolver = Gated { gate, v4 };
        let token = token(json!({ "exp": 200, "sub": "s" }));
        let request = OpenRequest {
            token: &token,
            host: "db.example",
            port: Some(5432),
            names: &[],
            now_seconds: 100,
            now_ms: 0,
        };
        let stream = admissions.reserve().unwrap();
        let mut pending = Box::pin(policy.authorize(stream, &admissions, &resolver, &request));
        tokio::select! {
            biased;
            _ = &mut pending => panic!("the gated lookup cannot finish"),
            () = tokio::task::yield_now() => {}
        }
        tokio::time::advance(std::time::Duration::from_millis(1000)).await;
        open_gate.send(true).unwrap();
        // The slot count is read after the outcome (and any grant) is dropped.
        let outcome = pending.await.map(drop).map_err(|denied| denied.code);
        (outcome, admissions.counts().active)
    }

    #[tokio::test(start_paused = true)]
    async fn answers_ready_at_the_deadline_do_not_grant_the_open() {
        // A valid answer and a private answer that arrive at the deadline both end the open as
        // target-timeout, the same outcome as when the timer is polled first, and release the slot.
        for v4 in ["8.8.8.8", "10.0.0.1"] {
            let (outcome, active) = answer_at_the_deadline(v4).await;
            assert_eq!(outcome, Err(TcpErrorCode::TargetTimeout), "{v4}");
            assert_eq!(active, 0, "{v4}");
        }
    }

    #[tokio::test]
    async fn authorization_holds_the_global_slot_until_it_ends() {
        let limits = Limits {
            max_connections: 2,
            ..Limits::default()
        };
        let entries = vec![entry("db.example", 5432)];
        let policy = Policy::new(&SECRET, entries, None, limits, Vec::new()).unwrap();
        let admissions = Admissions::new(&policy.limits);
        let subject = |sub: &str| token(json!({ "exp": 200, "sub": sub }));

        // Distinct subjects saturate the global count, and each admitted stream holds its slot.
        let first = open(&policy, &admissions, &subject("a"), "db.example")
            .await
            .unwrap();
        let second = open(&policy, &admissions, &subject("b"), "db.example")
            .await
            .unwrap();
        assert_eq!(admissions.counts().active, 2);
        let third = open(&policy, &admissions, &subject("c"), "db.example")
            .await
            .unwrap_err();
        assert_eq!(third.code, TcpErrorCode::Limit);
        drop((first, second));
        assert_eq!(admissions.counts().active, 0);

        // A denial releases its slot.
        let denied = open(&policy, &admissions, "v1.x.y", "db.example")
            .await
            .unwrap_err();
        assert_eq!(denied.code, TcpErrorCode::RelayAuth);
        let unlisted = open(&policy, &admissions, &subject("a"), "other.example")
            .await
            .unwrap_err();
        assert_eq!(unlisted.code, TcpErrorCode::DestinationDenied);
        assert_eq!(admissions.counts().active, 0);

        // An open waiting in DNS holds its slot; cancelling it releases the slot.
        let stalled = Stalled::default();
        let token = subject("a");
        let request = OpenRequest {
            token: &token,
            host: "db.example",
            port: Some(5432),
            names: &[],
            now_seconds: 100,
            now_ms: 0,
        };
        let stream = admissions.reserve().unwrap();
        let mut pending = Box::pin(policy.authorize(stream, &admissions, &stalled, &request));
        tokio::select! {
            biased;
            _ = &mut pending => panic!("the stalled lookup cannot finish"),
            () = tokio::task::yield_now() => {}
        }
        assert!(stalled.lookups() > 0);
        assert_eq!(admissions.counts().active, 1);
        drop(pending);
        assert_eq!(admissions.counts().active, 0);
        assert!(admissions.reserve().is_ok());
    }

    #[test]
    fn mail_ports_need_permission_on_either_side() {
        for port in MAIL_PORTS {
            assert!(
                Policy::new(
                    &SECRET,
                    vec![entry("mail.example", port)],
                    None,
                    Limits::default(),
                    vec![]
                )
                .is_err()
            );
            let overridden = DestinationEntry {
                connect: Some(target("127.0.0.1", port)),
                ..entry("db.example", 5432)
            };
            assert!(
                Policy::new(&SECRET, vec![overridden], None, Limits::default(), vec![]).is_err()
            );
            let allowed = DestinationEntry {
                allow_mail: true,
                ..entry("mail.example", port)
            };
            assert_eq!(policy(vec![allowed]).destinations.len(), 1);
        }
    }

    #[test]
    fn overrides_are_numeric_and_keys_unique() {
        let named = DestinationEntry {
            connect: Some(target("db.example", 5432)),
            ..entry("db.example", 5432)
        };
        assert!(Policy::new(&SECRET, vec![named], None, Limits::default(), vec![]).is_err());
        let twice = vec![entry("db.example", 5432), entry("db.example", 5432)];
        assert!(Policy::new(&SECRET, twice, None, Limits::default(), vec![]).is_err());
        assert!(Policy::new(&[0; 31], vec![], None, Limits::default(), vec![]).is_err());
    }

    #[test]
    fn issuer_scope_and_credential() {
        let issuer = |credential: &str, destinations| Issuer {
            credential: credential.into(),
            ttl_seconds: 10,
            destinations,
            udp: Vec::new(),
        };
        let entries = || vec![entry("db.example", 5432)];
        let wide = issuer(&"a".repeat(32), vec![target("other.example", 5432)]);
        assert!(Policy::new(&SECRET, entries(), Some(wide), Limits::default(), vec![]).is_err());
        let same = issuer(std::str::from_utf8(&[b'a'; 32]).unwrap(), vec![]);
        assert!(
            Policy::new(
                &[b'a'; 32],
                entries(),
                Some(same),
                Limits::default(),
                vec![]
            )
            .is_err()
        );
        let short = issuer(&"a".repeat(31), vec![]);
        assert!(Policy::new(&SECRET, entries(), Some(short), Limits::default(), vec![]).is_err());
        let good = issuer(&"a".repeat(32), vec![target("db.example", 5432)]);
        assert!(Policy::new(&SECRET, entries(), Some(good), Limits::default(), vec![]).is_ok());
    }

    #[test]
    fn the_issuer_udp_scope_is_within_the_udp_allowlist() {
        let entries = || {
            vec![
                entry("db.example", 5432),
                DestinationEntry {
                    udp: true,
                    ..entry("dns.example", 53)
                },
            ]
        };
        let issuer = |udp| Issuer {
            credential: "a".repeat(32),
            ttl_seconds: 10,
            destinations: Vec::new(),
            udp,
        };
        let tcp_only = issuer(vec![target("db.example", 5432)]);
        let result = Policy::new(
            &SECRET,
            entries(),
            Some(tcp_only),
            Limits::default(),
            vec![],
        );
        assert!(result.is_err());
        let carried = issuer(vec![target("dns.example", 53)]);
        let result = Policy::new(&SECRET, entries(), Some(carried), Limits::default(), vec![]);
        assert!(result.is_ok());
    }

    fn scope(targets: &[(&str, u16)]) -> Option<Vec<Target>> {
        Some(
            targets
                .iter()
                .map(|&(host, port)| target(host, port))
                .collect(),
        )
    }

    #[test]
    fn grants_are_transport_qualified() {
        let policy = policy(vec![
            entry("db.example", 5432),
            DestinationEntry {
                udp: true,
                ..entry("dns.example", 53)
            },
        ]);
        let claims = |dst, udp| token::Claims {
            exp: 200,
            sub: None,
            dst,
            udp,
        };
        let db = target("db.example", 5432);
        let dns = target("dns.example", 53);
        let check = |claims: &token::Claims, transport, target: &Target| {
            policy.grant(claims, transport, target).map(|_| ())
        };
        let (tcp, udp) = (Transport::Tcp, Transport::Udp);
        let auth = Err(TcpErrorCode::RelayAuth);

        // Both claims absent: the operator's TCP scope, and no UDP at all.
        let neither = claims(None, None);
        assert_eq!(check(&neither, tcp, &db), Ok(()));
        assert_eq!(check(&neither, tcp, &dns), Ok(()));
        assert_eq!(check(&neither, udp, &dns), auth);

        // `udp` present, `dst` absent: the operator's TCP scope plus the UDP claim.
        let udp_only_claim = claims(None, scope(&[("dns.example", 53)]));
        assert_eq!(check(&udp_only_claim, tcp, &db), Ok(()));
        assert_eq!(check(&udp_only_claim, udp, &dns), Ok(()));
        assert_eq!(check(&udp_only_claim, udp, &db), auth);

        // An issued UDP-only token carries `dst: []` and opens no TCP, even to its UDP entry.
        let issued_udp = claims(Some(Vec::new()), scope(&[("dns.example", 53)]));
        assert_eq!(check(&issued_udp, udp, &dns), Ok(()));
        assert_eq!(check(&issued_udp, tcp, &dns), auth);
        assert_eq!(check(&issued_udp, tcp, &db), auth);

        // A TCP-only token never authorizes UDP, explicit or empty.
        for udp_claim in [None, Some(Vec::new())] {
            let tcp_only = claims(scope(&[("dns.example", 53)]), udp_claim);
            assert_eq!(check(&tcp_only, tcp, &dns), Ok(()));
            assert_eq!(check(&tcp_only, udp, &dns), auth);
        }

        // A token cannot widen the operator: UDP to a TCP-only entry, or to an unlisted key.
        let wide = claims(None, scope(&[("db.example", 5432), ("other.example", 53)]));
        let denied = Err(TcpErrorCode::DestinationDenied);
        assert_eq!(check(&wide, udp, &db), denied);
        assert_eq!(check(&wide, udp, &target("other.example", 53)), denied);
    }

    #[test]
    fn limits_follow_the_published_ranges() {
        let mut limits = Limits::default();
        for value in [Some(0), Some(-1), None, Some(1 << 32)] {
            assert!(limits.set("maxConnections", value).is_err());
        }
        assert!(limits.set("idleTimeoutMs", Some(0)).is_ok());
        limits.window_bytes = MAX_WINDOW_BYTES + 1;
        assert!(limits.check_protocol().is_err());
        limits = Limits {
            max_open_bytes: MAX_OPEN_BYTES + 1,
            ..Limits::default()
        };
        assert!(limits.check_protocol().is_err());
    }

    #[tokio::test]
    async fn authorize_checks_in_order() {
        let policy = policy(vec![entry("db.example", 5432)]);
        let admissions = Admissions::new(&policy.limits);
        let granted = open(
            &policy,
            &admissions,
            &token(json!({ "exp": 200, "sub": "s" })),
            "DB.example.",
        )
        .await
        .unwrap();
        assert_eq!(granted.peer.to_string(), "8.8.8.8:5432");
        assert_eq!(granted.destination, target("db.example", 5432));
        drop(granted);

        let bad = open(&policy, &admissions, "v1.x.y", "db.example")
            .await
            .unwrap_err();
        assert_eq!(bad, Denied::new(TcpErrorCode::RelayAuth));

        let scoped = token(
            json!({ "exp": 200, "sub": "s", "dst": [{ "host": "other.example", "port": 5432 }] }),
        );
        let denied = open(&policy, &admissions, &scoped, "db.example")
            .await
            .unwrap_err();
        assert_eq!(denied.code, TcpErrorCode::RelayAuth);
        assert_eq!(denied.destination, Some(target("db.example", 5432)));

        let any = token(json!({ "exp": 200, "sub": "s" }));
        let unlisted = open(&policy, &admissions, &any, "other.example")
            .await
            .unwrap_err();
        assert_eq!(unlisted.code, TcpErrorCode::DestinationDenied);
        let ambiguous = open(&policy, &admissions, &any, "127.1").await.unwrap_err();
        assert_eq!(ambiguous.code, TcpErrorCode::DestinationDenied);
        assert_eq!(ambiguous.destination, None);
        // Every denial released its subject admission.
        assert_eq!(admissions.counts().subjects, 1);
        assert_eq!(admissions.counts().active, 0);
    }

    /// One listing of a name: its A answers, then its AAAA answers.
    type Listing = (Vec<&'static str>, Vec<&'static str>);

    /// A zone of A and AAAA answers that counts lookups. A name listed more than once answers
    /// each listing in turn, one per lookup of each family, and keeps the last.
    #[derive(Default)]
    struct Zone {
        answers: HashMap<&'static str, Vec<Listing>>,
        incomplete: Vec<&'static str>,
        /// How long each lookup takes to answer.
        delay: Duration,
        lookups: std::sync::atomic::AtomicUsize,
        asked: std::sync::Mutex<HashMap<String, usize>>,
    }

    impl Zone {
        fn with(mut self, name: &'static str, v4: &[&'static str], v6: &[&'static str]) -> Zone {
            let entry = (v4.to_vec(), v6.to_vec());
            self.answers.entry(name).or_default().push(entry);
            self
        }

        fn lookups(&self) -> usize {
            self.lookups.load(std::sync::atomic::Ordering::SeqCst)
        }

        /// Lookups of `name` started, both families.
        fn asked(&self, name: &str) -> usize {
            let asked = self.asked.lock().unwrap();
            [Family::V4, Family::V6]
                .iter()
                .filter_map(|family| asked.get(&format!("{name}/{family:?}")))
                .sum()
        }
    }

    impl Resolve for Zone {
        async fn lookup(&self, name: &str, family: Family) -> Answer {
            self.lookups
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // Counted when the lookup starts, so one dropped before it answers still counts.
            let turn = {
                let mut asked = self.asked.lock().unwrap();
                let turn = asked.entry(format!("{name}/{family:?}")).or_default();
                *turn += 1;
                *turn - 1
            };
            tokio::time::sleep(self.delay).await;
            if self.incomplete.contains(&name) {
                return Answer::Incomplete;
            }
            let Some(listings) = self.answers.get(name) else {
                return Answer::lasting(Vec::new(), 300);
            };
            let (v4, v6) = &listings[turn.min(listings.len() - 1)];
            let list = match family {
                Family::V4 => v4,
                Family::V6 => v6,
            };
            Answer::lasting(list.iter().map(|ip| ip.parse().unwrap()).collect(), 300)
        }
    }

    const PORT: u16 = 443;

    fn pinned_entry(host: &str) -> DestinationEntry {
        entry(host, PORT)
    }

    fn overridden(host: &str) -> DestinationEntry {
        DestinationEntry {
            connect: Some(target("127.0.0.1", PORT)),
            ..entry(host, PORT)
        }
    }

    /// One open of `host:port` with `names` under `claims`; the dialed peer or the refusal.
    async fn pin(
        policy: &Policy,
        zone: &Zone,
        claims: serde_json::Value,
        host: &str,
        port: u16,
        names: &[&str],
    ) -> Result<String, TcpErrorCode> {
        let admissions = Admissions::new(&policy.limits);
        let token = token(claims);
        let names: Vec<String> = names.iter().map(|name| (*name).to_owned()).collect();
        let request = OpenRequest {
            token: &token,
            host,
            port: Some(port.into()),
            names: &names,
            now_seconds: 100,
            now_ms: 0,
        };
        let stream = admissions.reserve().unwrap();
        let outcome = policy.authorize(stream, &admissions, zone, &request).await;
        outcome
            .map(|granted| granted.peer.to_string())
            .map_err(|denied| denied.code)
    }

    fn any_dst() -> serde_json::Value {
        json!({ "exp": 200, "sub": "s" })
    }

    #[tokio::test]
    async fn a_pin_is_admitted_by_a_granted_name_whose_answers_contain_it() {
        let policy = policy(vec![pinned_entry("db.example")]);
        let zone = Zone::default().with("db.example", &["8.8.8.8", "8.8.4.4"], &[]);
        // The pin is dialed exactly, though the unpinned path would pick the first answer.
        let admitted = pin(&policy, &zone, any_dst(), "8.8.4.4", PORT, &["db.example"]).await;
        assert_eq!(admitted, Ok("8.8.4.4:443".into()));
        assert_eq!(zone.lookups(), 2);
        // A v4-mapped pin is its IPv4 address.
        let mapped = pin(
            &policy,
            &zone,
            any_dst(),
            "::ffff:8.8.4.4",
            PORT,
            &["db.example"],
        );
        assert_eq!(mapped.await, Ok("8.8.4.4:443".into()));
        // The same address on a port the name is not granted for is refused before any lookup.
        let lookups = zone.lookups();
        let other_port = pin(&policy, &zone, any_dst(), "8.8.4.4", 80, &["db.example"]).await;
        assert_eq!(other_port, Err(TcpErrorCode::DestinationDenied));
        assert_eq!(zone.lookups(), lookups);
        // An address the name does not resolve to now is refused.
        let mismatch = pin(&policy, &zone, any_dst(), "1.1.1.1", PORT, &["db.example"]).await;
        assert_eq!(mismatch, Err(TcpErrorCode::DestinationDenied));
    }

    #[tokio::test]
    async fn the_current_resolution_decides_not_an_earlier_one() {
        let policy = policy(vec![pinned_entry("rotate.example")]);
        let zone = Zone::default()
            .with("rotate.example", &["1.1.1.1"], &[])
            .with("rotate.example", &["9.9.9.9", "8.8.8.8"], &[]);
        let names = ["rotate.example"];
        let first = pin(&policy, &zone, any_dst(), "8.8.8.8", PORT, &names).await;
        assert_eq!(first, Err(TcpErrorCode::DestinationDenied));
        let second = pin(&policy, &zone, any_dst(), "8.8.8.8", PORT, &names).await;
        assert_eq!(second, Ok("8.8.8.8:443".into()));
    }

    #[tokio::test]
    async fn literals_need_their_own_grant_and_a_public_address() {
        let policy = policy(vec![pinned_entry("8.8.8.8"), pinned_entry("10.0.0.1")]);
        let zone = Zone::default();
        let literal = pin(&policy, &zone, any_dst(), "8.8.8.8", PORT, &[]).await;
        assert_eq!(literal, Ok("8.8.8.8:443".into()));
        let private = pin(&policy, &zone, any_dst(), "10.0.0.1", PORT, &[]).await;
        assert_eq!(private, Err(TcpErrorCode::DestinationDenied));
        let unlisted = pin(&policy, &zone, any_dst(), "8.8.4.4", PORT, &[]).await;
        assert_eq!(unlisted, Err(TcpErrorCode::DestinationDenied));
        // The token scope applies to a literal too.
        let scoped = json!({ "exp": 200, "dst": [{ "host": "1.1.1.1", "port": PORT }] });
        let excluded = pin(&policy, &zone, scoped, "8.8.8.8", PORT, &[]).await;
        assert_eq!(excluded, Err(TcpErrorCode::RelayAuth));
        assert_eq!(zone.lookups(), 0);
    }

    #[tokio::test]
    async fn classification_covers_the_whole_answer_set() {
        let policy = policy(vec![
            pinned_entry("private.example"),
            pinned_entry("mixed.example"),
            pinned_entry("mapped.example"),
        ]);
        let zone = Zone::default()
            .with("private.example", &["10.0.0.1"], &[])
            .with("mixed.example", &["8.8.8.8"], &["::1"])
            .with("mapped.example", &[], &["::ffff:8.8.8.8"]);
        for (host, name) in [
            ("10.0.0.1", "private.example"),
            ("8.8.8.8", "mixed.example"),
            ("8.8.8.8", "mapped.example"),
        ] {
            let refused = pin(&policy, &zone, any_dst(), host, PORT, &[name]).await;
            assert_eq!(refused, Err(TcpErrorCode::DestinationDenied), "{name}");
        }
    }

    #[tokio::test]
    async fn override_entries_never_admit_a_pin() {
        let policy = policy(vec![overridden("svc.example"), overridden("8.8.8.8")]);
        let zone = Zone::default().with("svc.example", &["8.8.8.8"], &[]);
        let by_name = pin(&policy, &zone, any_dst(), "8.8.8.8", PORT, &["svc.example"]).await;
        assert_eq!(by_name, Err(TcpErrorCode::DestinationDenied));
        assert_eq!(zone.lookups(), 0);
        // The named open still reaches its override, unchanged.
        let named = pin(&policy, &zone, any_dst(), "svc.example", PORT, &[]).await;
        assert_eq!(named, Ok("127.0.0.1:443".into()));
    }

    #[tokio::test]
    async fn names_are_tried_in_order_within_the_token_scope() {
        let policy = policy(vec![pinned_entry("a.example"), pinned_entry("b.example")]);
        let zone = Zone::default().with("a.example", &["8.8.8.8"], &[]).with(
            "b.example",
            &["8.8.4.4"],
            &[],
        );
        let names = ["a.example", "b.example"];
        let second = pin(&policy, &zone, any_dst(), "8.8.4.4", PORT, &names).await;
        assert_eq!(second, Ok("8.8.4.4:443".into()));
        assert_eq!(zone.lookups(), 4);
        // A name outside the token's scope is refused without a lookup, and the refusal is the
        // last candidate's.
        let only_a = json!({ "exp": 200, "dst": [{ "host": "a.example", "port": PORT }] });
        let lookups = zone.lookups();
        let refused = pin(&policy, &zone, only_a, "8.8.4.4", PORT, &names).await;
        assert_eq!(refused, Err(TcpErrorCode::RelayAuth));
        assert_eq!(zone.lookups(), lookups + 2);
        // A failed or empty resolution only fails that candidate.
        let zone = Zone {
            incomplete: vec!["a.example"],
            ..Zone::default()
        };
        let failed = pin(&policy, &zone, any_dst(), "8.8.4.4", PORT, &names).await;
        assert_eq!(failed, Err(TcpErrorCode::DestinationDenied));
        assert_eq!(zone.lookups(), 4);
    }

    #[tokio::test]
    async fn malformed_candidates_are_protocol_errors_before_any_lookup() {
        let policy = policy(vec![pinned_entry("db.example"), pinned_entry("8.8.8.8")]);
        let zone = Zone::default().with("db.example", &["8.8.8.8"], &[]);
        for (host, names) in [
            ("db.example", &["db.example"][..]),
            ("8.8.8.8", &["8.8.8.8"][..]),
            ("8.8.8.8", &["db..example"][..]),
            ("8.8.8.8", &["127.1"][..]),
            // The exact canonical spelling only: the client canonicalizes before it sends.
            ("8.8.8.8", &["DB.Example."][..]),
            ("8.8.8.8", &["db.example."][..]),
        ] {
            let refused = pin(&policy, &zone, any_dst(), host, PORT, names).await;
            assert_eq!(refused, Err(TcpErrorCode::Protocol), "{host} {names:?}");
        }
        assert_eq!(zone.lookups(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn the_budget_ends_a_pinned_open_without_trying_more_names() {
        let limits = Limits {
            connect_timeout_ms: 1000,
            ..Limits::default()
        };
        let entries = vec![pinned_entry("a.example"), pinned_entry("b.example")];
        let policy = Policy::new(&SECRET, entries, None, limits, Vec::new()).unwrap();
        let admissions = Admissions::new(&policy.limits);
        let token = token(any_dst());
        let names = vec!["a.example".to_owned(), "b.example".to_owned()];
        let request = OpenRequest {
            token: &token,
            host: "8.8.8.8",
            port: Some(PORT.into()),
            names: &names,
            now_seconds: 100,
            now_ms: 0,
        };
        let stalled = Stalled::default();
        let stream = admissions.reserve().unwrap();
        let outcome = policy
            .authorize(stream, &admissions, &stalled, &request)
            .await;
        assert_eq!(outcome.unwrap_err().code, TcpErrorCode::TargetTimeout);
        // a.example's two families only: b.example is never asked once the budget ran out.
        assert_eq!(stalled.lookups(), 2);
        assert_eq!(admissions.counts().active, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_late_mismatch_ends_the_open_before_the_next_name_is_asked() {
        let limits = Limits {
            connect_timeout_ms: 1000,
            ..Limits::default()
        };
        let entries = vec![pinned_entry("a.example"), pinned_entry("b.example")];
        let policy = Policy::new(&SECRET, entries, None, limits, Vec::new()).unwrap();
        // a.example's answers are ready exactly at the deadline, so its lookup completes, and
        // they miss the pin.
        let zone = Zone {
            delay: Duration::from_millis(1000),
            ..Zone::default()
        }
        .with("a.example", &["8.8.4.4"], &[])
        .with("b.example", &["8.8.8.8"], &[]);
        let names = ["a.example", "b.example"];
        let refused = pin(&policy, &zone, any_dst(), "8.8.8.8", PORT, &names).await;
        assert_eq!(refused, Err(TcpErrorCode::TargetTimeout));
        assert_eq!(zone.asked("a.example"), 2);
        assert_eq!(zone.asked("b.example"), 0);
    }

    #[tokio::test]
    async fn unnamed_tokens_share_a_hash_subject() {
        let limits = Limits {
            max_connections_per_subject: 1,
            ..Limits::default()
        };
        let policy = Policy::new(
            &SECRET,
            vec![entry("db.example", 5432)],
            None,
            limits,
            vec![],
        )
        .unwrap();
        let admissions = Admissions::new(&policy.limits);
        let unnamed = token(json!({ "exp": 200 }));
        let held = open(&policy, &admissions, &unnamed, "db.example")
            .await
            .unwrap();
        let second = open(&policy, &admissions, &unnamed, "db.example")
            .await
            .unwrap_err();
        assert_eq!(second.code, TcpErrorCode::Limit);
        assert_eq!(second.subject.as_deref(), Some(held.subject.as_str()));
    }
}
