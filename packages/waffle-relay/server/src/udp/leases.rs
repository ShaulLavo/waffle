//! Peer leases of one UDP association (ADR 008).
//!
//! A lease names one exact peer address and port. Only a successful send after admission installs
//! one, and an inbound datagram is accepted only from a live lease. A lease ends at its absolute
//! expiry, fixed when it was admitted: the earliest of the token's `exp` and the admitting answer's
//! expiry ([`LITERAL_LIFETIME`] for a literal). A send never moves that bound. It also ends
//! [`IDLE`] after its last send. An expired lease is never used; the next send to that peer admits
//! again. At most [`MAX_LEASES`] are live at once.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::Duration;

use tokio::time::Instant;

/// The live leases one association may hold.
pub const MAX_LEASES: usize = 64;
/// The lifetime a literal's admission grants, in place of a DNS answer's TTL.
pub const LITERAL_LIFETIME: Duration = Duration::from_secs(300);
/// How long a lease lives after its last send.
pub const IDLE: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Lease {
    /// The absolute expiry, fixed at admission.
    expires: Instant,
    last_send: Instant,
}

impl Lease {
    fn live(&self, now: Instant) -> bool {
        now < self.expires && now < self.last_send + IDLE
    }
}

#[derive(Debug, Default)]
pub struct Leases {
    peers: HashMap<SocketAddr, Lease>,
}

impl Leases {
    /// Whether `peer` holds a live lease at `now`.
    pub fn live(&self, peer: SocketAddr, now: Instant) -> bool {
        self.peers.get(&peer).is_some_and(|lease| lease.live(now))
    }

    /// Records a successful send to a leased peer: it restarts the idle bound only, and only while
    /// the lease is still live, so a send that finished after its lease ended revives nothing.
    pub fn sent(&mut self, peer: SocketAddr, now: Instant) {
        if let Some(lease) = self.peers.get_mut(&peer).filter(|lease| lease.live(now)) {
            lease.last_send = now;
        }
    }

    /// Whether a new peer would find no room: every one of [`MAX_LEASES`] is live. Expired leases
    /// are removed first.
    pub fn full(&mut self, now: Instant) -> bool {
        self.peers.retain(|_, lease| lease.live(now));
        self.peers.len() >= MAX_LEASES
    }

    /// Installs a lease on `peer` after its first successful send, expiring at `expires`.
    pub fn install(&mut self, peer: SocketAddr, expires: Instant, now: Instant) {
        let lease = Lease {
            expires,
            last_send: now,
        };
        self.peers.insert(peer, lease);
    }

    /// Live leases at `now`.
    pub fn count(&self, now: Instant) -> usize {
        self.peers.values().filter(|lease| lease.live(now)).count()
    }
}

/// A lease's absolute expiry: the earliest of the token's expiry and the admitting answer's expiry,
/// or [`LITERAL_LIFETIME`] from `now` when the literal itself admitted the peer.
pub fn expiry(token: Instant, answer: Option<Instant>, now: Instant) -> Instant {
    token.min(answer.unwrap_or(now + LITERAL_LIFETIME))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(port: u16) -> SocketAddr {
        SocketAddr::from(([8, 8, 8, 8], port))
    }

    #[test]
    fn a_lease_is_exact_and_ends_at_its_absolute_expiry() {
        let now = Instant::now();
        let mut leases = Leases::default();
        leases.install(peer(53), now + Duration::from_secs(60), now);
        assert!(leases.live(peer(53), now));
        assert!(!leases.live(peer(54), now));
        assert!(!leases.live(SocketAddr::from(([8, 8, 4, 4], 53)), now));
        // A send restarts only the idle bound, never the TTL bound.
        leases.sent(peer(53), now + Duration::from_secs(59));
        assert!(leases.live(peer(53), now + Duration::from_secs(59)));
        assert!(!leases.live(peer(53), now + Duration::from_secs(60)));
    }

    #[test]
    fn a_lease_ends_five_idle_minutes_after_its_last_send() {
        let now = Instant::now();
        let mut leases = Leases::default();
        leases.install(peer(53), now + Duration::from_secs(3600), now);
        assert!(!leases.live(peer(53), now + IDLE));
        leases.sent(peer(53), now + IDLE - Duration::from_secs(1));
        assert!(leases.live(peer(53), now + IDLE));
        // A send that finished after the lease ended revives nothing.
        let ended = now + 2 * IDLE;
        leases.sent(peer(53), ended);
        assert!(!leases.live(peer(53), ended));
    }

    #[test]
    fn the_table_holds_sixty_four_live_leases() {
        let now = Instant::now();
        let mut leases = Leases::default();
        for port in 1..=MAX_LEASES as u16 {
            assert!(!leases.full(now));
            leases.install(peer(port), now + Duration::from_secs(10), now);
        }
        assert!(leases.full(now));
        assert_eq!(leases.count(now), MAX_LEASES);
        // Expired leases make room again.
        assert!(!leases.full(now + Duration::from_secs(10)));
    }

    #[test]
    fn the_expiry_takes_the_earliest_bound() {
        let now = Instant::now();
        let token = now + Duration::from_secs(100);
        assert_eq!(expiry(token, None, now), token);
        let far = now + Duration::from_secs(3600);
        assert_eq!(expiry(far, None, now), now + LITERAL_LIFETIME);
        let answer = now + Duration::from_secs(30);
        assert_eq!(expiry(far, Some(answer), now), answer);
        assert_eq!(expiry(token, Some(far), now), token);
    }
}
