//! Canonical `{ host, port }` destination keys and canonical Origins.
//!
//! Raw spellings are checked before WHATWG canonicalization, exactly as the TypeScript
//! `tcp-destination.ts` does, so alternate IPv4 forms (`127.1`, `0x7f000001`) stay rejected.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use serde::Serialize;
use url::{Host, Url};

use crate::js;

/// A canonical destination. Equality on this struct is the scope identity used by the allowlist,
/// token scopes and issuer scopes.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
pub struct Target {
    pub host: String,
    pub port: u16,
}

impl Target {
    /// The numeric address, when the canonical host is an IP literal.
    pub fn ip(&self) -> Option<IpAddr> {
        self.host.parse().ok()
    }
}

/// The destination is not a canonical, unambiguous authority.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Invalid;

/// Canonicalizes a requested or configured destination. `port` is the JSON number already
/// narrowed by [`js::safe_integer`]; `None` stands for any non-integer.
pub fn canonical_destination(host: &str, port: Option<i64>) -> Result<Target, Invalid> {
    let port = port
        .and_then(|value| u16::try_from(value).ok())
        .filter(|&value| value >= 1)
        .ok_or(Invalid)?;
    if host.is_empty() || js::length(host) > 254 || host.chars().any(forbidden) {
        return Err(Invalid);
    }
    let host = if host.contains(':') {
        canonical_ipv6(host)?
    } else {
        canonical_name(host)?
    };
    Ok(Target { host, port })
}

fn forbidden(c: char) -> bool {
    matches!(c, '/' | '@' | '?' | '#' | '%' | '\\') || js::is_whitespace(c)
}

fn canonical_name(host: &str) -> Result<String, Invalid> {
    let url = Url::parse(&format!("http://{host}/")).map_err(|_| Invalid)?;
    if url.port().is_some() {
        return Err(Invalid);
    }
    let parsed = url.host_str().ok_or(Invalid)?;
    let name = strip_one_dot(parsed);
    if name.is_empty() || name.len() > 253 {
        return Err(Invalid);
    }
    if name
        .bytes()
        .all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        return dotted_quad(name, strip_one_dot(host));
    }
    if !name.split('.').all(valid_label) {
        return Err(Invalid);
    }
    Ok(name.to_owned())
}

/// Only the plain dotted-decimal spelling is accepted: the canonical form must equal the input.
fn dotted_quad(name: &str, raw: &str) -> Result<String, Invalid> {
    let parts: Vec<&str> = name.split('.').collect();
    let shaped = parts.len() == 4 && parts.iter().all(|part| !part.is_empty());
    if name != raw || !shaped {
        return Err(Invalid);
    }
    Ok(name.to_owned())
}

fn strip_one_dot(value: &str) -> &str {
    value.strip_suffix('.').unwrap_or(value)
}

/// `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`
fn valid_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    let edge = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let inner = |byte: &u8| edge(byte) || *byte == b'-';
    match bytes {
        [] => false,
        [only] => edge(only),
        [first, middle @ .., last] => {
            bytes.len() <= 63 && edge(first) && edge(last) && middle.iter().all(inner)
        }
    }
}

fn canonical_ipv6(value: &str) -> Result<String, Invalid> {
    let host = value
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(value);
    let shaped = !host.is_empty()
        && host
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b':' || byte == b'.');
    if !shaped {
        return Err(Invalid);
    }
    let url = Url::parse(&format!("http://[{host}]/")).map_err(|_| Invalid)?;
    let Some(Host::Ipv6(address)) = url.host() else {
        return Err(Invalid);
    };
    Ok(match mapped_ipv4(&address) {
        Some(v4) => v4.to_string(),
        None => whatwg_ipv6(&address),
    })
}

/// The TypeScript server matched `^::ffff:([0-9a-f]+):([0-9a-f]+)$` on the WHATWG serialization,
/// which is exactly the IPv4-mapped range `::ffff:0:0/96`.
fn mapped_ipv4(address: &Ipv6Addr) -> Option<Ipv4Addr> {
    let serialized = whatwg_ipv6(address);
    let rest = serialized.strip_prefix("::ffff:")?;
    let (first, second) = rest.split_once(':')?;
    let first = u16::from_str_radix(first, 16).ok()?;
    let second = u16::from_str_radix(second, 16).ok()?;
    let [a, b] = first.to_be_bytes();
    let [c, d] = second.to_be_bytes();
    Some(Ipv4Addr::new(a, b, c, d))
}

/// WHATWG IPv6 serialization without brackets (`url` implements the URL Standard's serializer;
/// `std` prints mapped addresses in dotted form instead).
pub fn whatwg_ipv6(address: &Ipv6Addr) -> String {
    let bracketed = Host::<&str>::Ipv6(*address).to_string();
    bracketed[1..bracketed.len() - 1].to_owned()
}

/// The Origin is not one canonical, non-opaque HTTP(S) origin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidOrigin;

/// Accepts only an exact serialized HTTP(S) origin, such as `https://app.example:8443`.
pub fn canonical_origin(value: &str) -> Result<String, InvalidOrigin> {
    let url = Url::parse(value).map_err(|_| InvalidOrigin)?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(InvalidOrigin);
    }
    let origin = url.origin();
    if !origin.is_tuple() || origin.ascii_serialization() != value {
        return Err(InvalidOrigin);
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn canonical(host: &str) -> Result<String, Invalid> {
        canonical_destination(host, Some(80)).map(|target| target.host)
    }

    #[test]
    fn names_share_idna_case_and_trailing_dot() {
        assert_eq!(
            canonical("BÜCHER.Example."),
            Ok("xn--bcher-kva.example".into())
        );
        assert_eq!(
            canonical("xn--bcher-kva.example"),
            Ok("xn--bcher-kva.example".into())
        );
        assert_eq!(canonical("db.example"), Ok("db.example".into()));
        assert_eq!(canonical("8.8.8.8"), Ok("8.8.8.8".into()));
        assert_eq!(canonical("8.8.8.8."), Ok("8.8.8.8".into()));
    }

    #[test]
    fn ipv6_compresses_and_maps() {
        assert_eq!(canonical("::ffff:127.0.0.1"), Ok("127.0.0.1".into()));
        assert_eq!(canonical("[::ffff:7f00:1]"), Ok("127.0.0.1".into()));
        assert_eq!(
            canonical("2001:4860:0000:0:0:0:0:8888"),
            Ok("2001:4860::8888".into())
        );
        assert_eq!(canonical("[2001:DB8::1]"), Ok("2001:db8::1".into()));
        // Not mapped: the zero run sits elsewhere.
        assert_eq!(canonical("0:0:0:0:ffff:0:0:0"), Ok("::ffff:0:0:0".into()));
    }

    #[test]
    fn ambiguous_authorities_are_rejected() {
        for host in [
            "127.1",
            "0177.0.0.1",
            "0x7f000001",
            "2130706433",
            "1.2.3",
            "1.2.3.256",
            "user@db.example",
            "db.example:80",
            "::1%lo",
            "[::1]:80",
            "db..example",
            "*.example",
            "db.example/",
            " db.example",
            "db.example..",
            "db.example\u{feff}",
            "-db.example",
            "db-.example",
            "under_score.example",
            "",
            "[]",
            "[::1",
            "::g",
        ] {
            assert_eq!(canonical(host), Err(Invalid), "{host:?}");
        }
        assert_eq!(
            canonical(&format!("{}.example", "a".repeat(64))),
            Err(Invalid)
        );
        // 254 characters with the trailing dot is the longest accepted spelling.
        assert!(canonical(&"a.".repeat(127)).is_ok());
        assert_eq!(canonical(&format!("{}ab", "a.".repeat(126))), Err(Invalid));
        assert_eq!(canonical(&format!("{}a", "a.".repeat(127))), Err(Invalid));
    }

    #[test]
    fn ports_are_integers_in_range() {
        for port in [None, Some(0), Some(65536), Some(-1)] {
            assert_eq!(canonical_destination("db.example", port), Err(Invalid));
        }
        assert!(canonical_destination("db.example", Some(65535)).is_ok());
    }

    #[test]
    fn origins_are_exact() {
        assert!(canonical_origin("https://app.example").is_ok());
        assert!(canonical_origin("http://localhost:3000").is_ok());
        assert!(canonical_origin("http://[::1]:8080").is_ok());
        for origin in [
            "null",
            "https://app.example/",
            "https://APP.example",
            "https://app.example:443",
            "https://user@app.example",
            "https://app.example https://other.example",
            "ftp://app.example",
            "file:///tmp",
            " https://app.example",
        ] {
            assert_eq!(canonical_origin(origin), Err(InvalidOrigin), "{origin:?}");
        }
    }

    proptest! {
        /// Canonicalization is idempotent: a canonical host canonicalizes to itself.
        #[test]
        fn canonical_is_a_fixed_point(host in "\\PC{0,40}") {
            if let Ok(target) = canonical_destination(&host, Some(443)) {
                prop_assert_eq!(canonical_destination(&target.host, Some(443)), Ok(target));
            }
        }

        #[test]
        fn canonical_names_are_lowercase_ascii(host in "[a-zA-Z0-9.\\-]{1,30}") {
            if let Ok(target) = canonical_destination(&host, Some(443)) {
                prop_assert!(target.host.bytes().all(|b| !b.is_ascii_uppercase() && b.is_ascii()));
                prop_assert!(!target.host.ends_with('.'));
            }
        }

        #[test]
        fn every_ipv6_address_round_trips(bits in any::<u128>()) {
            let address = Ipv6Addr::from(bits);
            let target = canonical_destination(&address.to_string(), Some(1)).unwrap();
            match address.to_ipv4_mapped() {
                Some(v4) => prop_assert_eq!(target.host, v4.to_string()),
                None => prop_assert_eq!(target.host.parse::<Ipv6Addr>().unwrap(), address),
            }
        }
    }
}
