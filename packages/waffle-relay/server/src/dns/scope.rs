//! DNS scope (ADR 008): a name resolves only inside operator DNS scope ∩ token DNS scope.
//!
//! - Operator DNS scope is the hostnames of the operator's entries, TCP and UDP alike, or, with
//!   `dns.public: true`, any public name: one with at least two labels outside the special-use and
//!   private-network zones, and a reverse-mapping name only for a complete global address.
//!   `dns.public` assumes the relay's resolver serves the public DNS view; the address filter cannot
//!   protect TXT, SRV or other records of a private zone it might also serve.
//! - Token DNS scope applies the absent-vs-empty rule per transport first. With both claims absent
//!   it is the operator DNS scope. Otherwise an absent `dst` contributes the operator's TCP
//!   hostnames, a present claim contributes its own hostnames, and an empty claim none.
//!
//! A DNS grant never implies a TCP or UDP grant: these checks decide only which names the relay
//! asks its resolver about.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use hickory_resolver::proto::rr::Name;

use crate::address::is_public;
use crate::destination::Target;
use crate::policy::Policy;
use crate::token::Claims;

/// The longest name, in presentation form without its trailing dot.
const MAX_NAME: usize = 253;
const MAX_LABEL: usize = 63;
/// Zones `dns.public` never opens: the special-use names (RFC 6761, 6762, 7686, 8375, 9476 and
/// the IANA special-use registry), the ICANN-reserved `internal`, and suffixes widely used for
/// private networks. A name in one of them resolves only when the operator lists it. Every other
/// `arpa` name is outside public scope too, except a reverse-mapping name of a global address.
const NON_PUBLIC_ZONES: [&str; 18] = [
    "localhost",
    "local",
    "internal",
    "invalid",
    "test",
    "example",
    "example.com",
    "example.net",
    "example.org",
    "onion",
    "alt",
    "arpa",
    "lan",
    "home",
    "corp",
    "localdomain",
    "intranet",
    "private",
];
const IPV4_REVERSE: &str = "in-addr.arpa";
const IPV6_REVERSE: &str = "ip6.arpa";
const IPV4_OCTETS: usize = 4;
const IPV6_NIBBLES: usize = 32;
const NIBBLE_BITS: u32 = 4;
const HEX: u32 = 16;

/// The canonical spelling of a question name: lowercase ASCII labels of letters, digits, `-` and
/// `_`, joined without the trailing dot. Any other name (the root, binary labels, a dotted IPv4
/// literal) has none and is never in scope.
pub fn canonical_name(name: &Name) -> Option<String> {
    if name.is_root() {
        return None;
    }
    let labels = name
        .iter()
        .map(|label| {
            let valid = label.len() <= MAX_LABEL && label.iter().all(|&byte| name_byte(byte));
            valid.then(|| String::from_utf8_lossy(label).to_ascii_lowercase())
        })
        .collect::<Option<Vec<_>>>()?;
    let joined = labels.join(".");
    let literal = joined.parse::<Ipv4Addr>().is_ok();
    (joined.len() <= MAX_NAME && !literal).then_some(joined)
}

fn name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'
}

/// Whether the canonical `name` is inside operator DNS scope ∩ token DNS scope.
pub fn in_scope(policy: &Policy, claims: &Claims, name: &str) -> bool {
    operator_resolves(policy, name) && token_resolves(policy, claims, name)
}

/// Whether an operator entry for `name` carries a numeric override. Such a name answers with the
/// resolver's view of it, private addresses included.
pub fn overridden(policy: &Policy, name: &str) -> bool {
    policy
        .destinations
        .values()
        .any(|destination| destination.target.host == name && destination.connect.is_some())
}

fn operator_resolves(policy: &Policy, name: &str) -> bool {
    named_by_operator(policy, name) || (policy.dns_public && public_name(name))
}

fn token_resolves(policy: &Policy, claims: &Claims, name: &str) -> bool {
    let (dst, udp) = (claims.dst.as_deref(), claims.udp.as_deref());
    if dst.is_none() && udp.is_none() {
        return true;
    }
    let tcp = match dst {
        None => named_by_operator(policy, name),
        Some(scope) => names(scope, name),
    };
    tcp || udp.is_some_and(|scope| names(scope, name))
}

/// Every operator entry grants TCP, so the operator's TCP hostnames are all of its hostnames.
fn named_by_operator(policy: &Policy, name: &str) -> bool {
    policy.destinations.keys().any(|target| target.host == name)
}

fn names(scope: &[Target], name: &str) -> bool {
    scope.iter().any(|target| target.host == name)
}

/// A public name has at least two labels and lies outside [`NON_PUBLIC_ZONES`]. A single-label
/// name is a search-list or private-network name, never a public one.
fn public_name(name: &str) -> bool {
    if let Some(address) = reverse_address(name) {
        return address.is_some_and(is_public);
    }
    name.contains('.') && !NON_PUBLIC_ZONES.iter().any(|zone| within(name, zone))
}

fn within(name: &str, zone: &str) -> bool {
    name == zone
        || name
            .strip_suffix(zone)
            .is_some_and(|rest| rest.ends_with('.'))
}

/// `None` outside the reverse-mapping zones. Inside them, the address the name spells in full, or
/// `Some(None)` for any partial or malformed spelling.
fn reverse_address(name: &str) -> Option<Option<IpAddr>> {
    if within(name, IPV4_REVERSE) {
        return Some(reverse_labels(name, IPV4_REVERSE).and_then(reverse_v4));
    }
    if within(name, IPV6_REVERSE) {
        return Some(reverse_labels(name, IPV6_REVERSE).and_then(reverse_v6));
    }
    None
}

/// The labels before the zone, most significant first.
fn reverse_labels<'a>(name: &'a str, zone: &str) -> Option<Vec<&'a str>> {
    let labels = name.strip_suffix(zone)?.strip_suffix('.')?;
    Some(labels.split('.').rev().collect())
}

fn reverse_v4(labels: Vec<&str>) -> Option<IpAddr> {
    let octets = labels
        .iter()
        .map(|label| label.parse::<u8>().ok())
        .collect::<Option<Vec<_>>>()?;
    let octets: [u8; IPV4_OCTETS] = octets.try_into().ok()?;
    Some(IpAddr::V4(Ipv4Addr::from(octets)))
}

fn reverse_v6(labels: Vec<&str>) -> Option<IpAddr> {
    if labels.len() != IPV6_NIBBLES {
        return None;
    }
    let nibble = |label: &str| {
        let mut chars = label.chars();
        let digit = chars.next()?.to_digit(HEX)?;
        chars.next().is_none().then_some(digit)
    };
    labels
        .iter()
        .try_fold(0u128, |value, label| {
            let digit = nibble(label)?;
            Some(value << NIBBLE_BITS | u128::from(digit))
        })
        .map(|value| IpAddr::V6(Ipv6Addr::from(value)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{DestinationEntry, Limits};

    const SECRET: [u8; 32] = [5; 32];

    fn target(host: &str, port: u16) -> Target {
        Target {
            host: host.into(),
            port,
        }
    }

    fn entry(host: &str, port: u16, udp: bool, connect: Option<Target>) -> DestinationEntry {
        DestinationEntry {
            target: target(host, port),
            connect,
            allow_mail: false,
            udp,
        }
    }

    /// `db.example` is TCP-only, `dns.example` also UDP, `private.example` an override.
    fn policy(dns_public: bool) -> Policy {
        let entries = vec![
            entry("db.example", 5432, false, None),
            entry("dns.example", 53, true, None),
            entry("private.example", 80, false, Some(target("10.0.0.1", 80))),
        ];
        Policy::new(&SECRET, entries, None, Limits::default(), Vec::new())
            .unwrap()
            .with_public_dns(dns_public)
    }

    fn claims(dst: Option<&[&str]>, udp: Option<&[&str]>) -> Claims {
        let scope = |hosts: &[&str]| hosts.iter().map(|&host| target(host, 1)).collect();
        Claims {
            exp: 1,
            sub: None,
            dst: dst.map(scope),
            udp: udp.map(scope),
        }
    }

    fn name(text: &str) -> Option<String> {
        canonical_name(&Name::from_ascii(text).unwrap())
    }

    #[test]
    fn question_names_canonicalize() {
        assert_eq!(name("DB.Example."), Some("db.example".into()));
        assert_eq!(name("_sip._tcp.example."), Some("_sip._tcp.example".into()));
        assert_eq!(name("."), None);
        assert_eq!(name("10.0.0.1."), None);
        let binary = Name::from_labels([&b"a b"[..], b"example"]).unwrap();
        assert_eq!(canonical_name(&binary), None);
        let longest = format!("{}.{}.", vec!["a".repeat(63); 3].join("."), "a".repeat(61));
        assert_eq!(name(&longest).map(|name| name.len()), Some(253));
    }

    #[test]
    fn strict_scope_is_the_operator_names_intersected_with_the_token() {
        let strict = policy(false);
        let resolves = |claims: &Claims, name: &str| in_scope(&strict, claims, name);
        let neither = claims(None, None);
        assert!(resolves(&neither, "db.example"));
        assert!(resolves(&neither, "dns.example"));
        assert!(!resolves(&neither, "public.example.dev"));

        // A token naming a host the operator does not list never widens the scope.
        let scoped = claims(Some(&["public.example.dev", "db.example"]), None);
        assert!(resolves(&scoped, "db.example"));
        assert!(!resolves(&scoped, "public.example.dev"));
        // An operator-listed but token-excluded name is out of scope.
        assert!(!resolves(&scoped, "dns.example"));
    }

    #[test]
    fn public_scope_still_intersects_with_the_token() {
        let public = policy(true);
        let resolves = |claims: &Claims, name: &str| in_scope(&public, claims, name);
        assert!(resolves(&claims(None, None), "public.example.dev"));
        // Private names stay explicit-only: listed `.example` names resolve, others never do.
        assert!(resolves(&claims(None, None), "db.example"));
        for private in ["printer", "printer.example", "nas.lan"] {
            assert!(!resolves(&claims(None, None), private), "{private}");
        }
        let scoped = claims(Some(&["db.example"]), None);
        assert!(resolves(&scoped, "db.example"));
        assert!(!resolves(&scoped, "public.example.dev"));
        assert!(!resolves(&scoped, "dns.example"));
    }

    #[test]
    fn absent_and_empty_claims_follow_the_transport_rules() {
        let public = policy(true);
        let resolves = |claims: &Claims, name: &str| in_scope(&public, claims, name);
        // `udp` present, `dst` absent: the operator's TCP hostnames plus the UDP claim's, not every
        // public name.
        let udp_claim = claims(None, Some(&["public.example.dev"]));
        assert!(resolves(&udp_claim, "db.example"));
        assert!(resolves(&udp_claim, "public.example.dev"));
        assert!(!resolves(&udp_claim, "other.example.dev"));
        // An issued UDP-only token carries `dst: []`: only its UDP hostnames.
        let issued = claims(Some(&[]), Some(&["dns.example"]));
        assert!(resolves(&issued, "dns.example"));
        assert!(!resolves(&issued, "db.example"));
        // Both claims empty grant no name at all.
        let empty = claims(Some(&[]), Some(&[]));
        assert!(!resolves(&empty, "db.example"));
        assert!(!resolves(&empty, "public.example.dev"));
        // Mixed claims contribute both lists.
        let mixed = claims(Some(&["db.example"]), Some(&["dns.example"]));
        assert!(resolves(&mixed, "db.example") && resolves(&mixed, "dns.example"));
        assert!(!resolves(&mixed, "private.example"));
    }

    #[test]
    fn public_names_exclude_single_labels_special_use_private_zones_and_reverse_names() {
        for name in [
            "localhost",
            "a.localhost",
            "printer.local",
            "db.internal",
            "router.home.arpa",
            "x.invalid",
            "hidden.onion",
            "a.alt",
            "printer",
            "com",
            "nas.lan",
            "db.test",
            "a.example",
            "www.example.com",
            "box.home",
            "app.corp",
            "host.localdomain",
            "wiki.intranet",
            "vault.private",
            "resolver.arpa",
            "1.0.0.10.in-addr.arpa",
            "1.0.0.127.in-addr.arpa",
            "0.0.10.in-addr.arpa",
            "in-addr.arpa",
            "x.8.8.8.in-addr.arpa",
            "8.8.8.ip6.arpa",
            &ip6_reverse("::1"),
            &ip6_reverse("fe80::1"),
        ] {
            assert!(!public_name(name), "{name}");
        }
        for name in [
            "example.de",
            "notlocal.example.dev",
            "lan.example.dev",
            "8.8.8.8.in-addr.arpa",
            &ip6_reverse("2001:4860:4860::8888"),
        ] {
            assert!(public_name(name), "{name}");
        }
    }

    fn ip6_reverse(address: &str) -> String {
        let value = u128::from(address.parse::<Ipv6Addr>().unwrap());
        let nibbles = format!("{value:032x}");
        let reversed: Vec<String> = nibbles.chars().rev().map(String::from).collect();
        format!("{}.ip6.arpa", reversed.join("."))
    }

    #[test]
    fn only_override_names_are_overridden() {
        let strict = policy(false);
        assert!(overridden(&strict, "private.example"));
        assert!(!overridden(&strict, "db.example"));
    }
}
