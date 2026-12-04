//! The WebTransport carrier: `tcp.webtransport` config, certificates, the QUIC endpoint and its
//! sessions, and one stream task per bidirectional stream.
//!
//! Config validation is ported from the TypeScript `webtransport-address.ts` and `cli-config.ts`.

pub mod certificate;
pub mod endpoint;
pub mod stream;
#[cfg(test)]
mod testing;

use std::net::IpAddr;

use url::{Host, Url};

use crate::destination::whatwg_ipv6;

pub const WEBTRANSPORT_PATH: &str = "/v1/tcp/wt";
pub const DEFAULT_SESSION_IDLE_TIMEOUT_MS: u32 = 30_000;
const MAX_ROTATION_MS: i64 = 12 * 86_400_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Certificate {
    RotatingHash,
    Files { cert: String, key: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebTransport {
    pub bind_host: String,
    /// 0 binds a free port; the ready line reports it.
    pub bind_port: u16,
    /// `None` means derived from the bound loopback address and port at startup.
    pub advertised_url: Option<String>,
    pub certificate: Certificate,
    pub rotation_ms: Option<u64>,
    pub session_idle_timeout_ms: u32,
}

struct IpIdentity {
    value: String,
    loopback: bool,
    unspecified: bool,
}

/// A numeric bind address in canonical text form.
pub fn bind_host(host: &str) -> Result<String, String> {
    parse_ip(host).map(|identity| identity.value)
}

pub fn rotation(value: Option<i64>) -> Result<u64, String> {
    value
        .filter(|value| (1000..=MAX_ROTATION_MS).contains(value))
        .map(|value| value as u64)
        .ok_or_else(|| {
            "tcp.webtransport.rotationMs must be an integer from 1000 through 1036800000".into()
        })
}

/// Validates an explicit advertised URL. Without one, only a loopback bind is allowed, and the URL
/// is derived from the bound port once the listener exists.
pub fn advertised_url(value: Option<&str>, bind_host: &str) -> Result<Option<String>, String> {
    let Some(value) = value else {
        if !parse_ip(bind_host)?.loopback {
            return Err("WebTransport advertisedUrl is required for a non-loopback bind".into());
        }
        return Ok(None);
    };
    if value.contains('?') || value.contains('#') {
        return Err("WebTransport advertisedUrl cannot contain a query or fragment".into());
    }
    let url = Url::parse(value).map_err(|_| "Invalid WebTransport advertisedUrl".to_string())?;
    if url.scheme() != "https" {
        return Err("WebTransport advertisedUrl must use HTTPS".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("WebTransport advertisedUrl cannot contain credentials".into());
    }
    if url.path() != WEBTRANSPORT_PATH {
        return Err("WebTransport advertisedUrl must use the native endpoint path".into());
    }
    if url.port() == Some(0) {
        return Err("WebTransport advertisedUrl has an invalid port".into());
    }
    check_advertised_host(&url)?;
    Ok(Some(url.as_str().to_owned()))
}

fn check_advertised_host(url: &Url) -> Result<(), String> {
    let unspecified = match url.host() {
        Some(Host::Domain(name)) if !name.is_empty() => false,
        Some(Host::Ipv4(v4)) => v4.is_unspecified(),
        Some(Host::Ipv6(v6)) => parse_ip(&v6.to_string())?.unspecified,
        _ => return Err("WebTransport advertisedUrl has an invalid hostname".into()),
    };
    if unspecified {
        return Err("WebTransport advertisedUrl cannot use an unspecified address".into());
    }
    Ok(())
}

fn parse_ip(value: &str) -> Result<IpIdentity, String> {
    if value.contains('%') {
        return Err("WebTransport address cannot use a scoped IP".into());
    }
    let address: IpAddr = value
        .parse()
        .map_err(|_| "WebTransport bind requires a numeric IPv4 or IPv6 address".to_string())?;
    let v6 = match address {
        IpAddr::V4(v4) => {
            return Ok(IpIdentity {
                value: v4.to_string(),
                loopback: v4.octets()[0] == 127,
                unspecified: v4.is_unspecified(),
            });
        }
        IpAddr::V6(v6) => v6,
    };
    let canonical = whatwg_ipv6(&v6);
    if canonical.starts_with("::ffff:") {
        return Err("WebTransport address cannot use an IPv4-mapped IPv6 address".into());
    }
    Ok(IpIdentity {
        loopback: canonical == "::1",
        unspecified: canonical == "::",
        value: canonical,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advertised_urls() {
        assert_eq!(advertised_url(None, "127.0.0.1"), Ok(None));
        assert_eq!(advertised_url(None, "::1"), Ok(None));
        assert!(advertised_url(None, "0.0.0.0").is_err());
        assert_eq!(
            advertised_url(Some("https://relay.example:4433/v1/tcp/wt"), "0.0.0.0"),
            Ok(Some("https://relay.example:4433/v1/tcp/wt".into()))
        );
        for bad in [
            "http://relay.example/v1/tcp/wt",
            "https://relay.example/v1/tcp/wt?x",
            "https://relay.example/v1/tcp/wt#x",
            "https://u:p@relay.example/v1/tcp/wt",
            "https://relay.example/v1/tcp",
            "https://relay.example:0/v1/tcp/wt",
            "https://0.0.0.0/v1/tcp/wt",
            "https://[::]/v1/tcp/wt",
            "https://[::ffff:1.2.3.4]/v1/tcp/wt",
        ] {
            assert!(advertised_url(Some(bad), "0.0.0.0").is_err(), "{bad}");
        }
    }

    #[test]
    fn bind_hosts() {
        assert_eq!(bind_host("0:0:0:0:0:0:0:1"), Ok("::1".into()));
        assert!(bind_host("fe80::1%eth0").is_err());
        assert!(bind_host("::ffff:127.0.0.1").is_err());
        assert!(bind_host("relay.example").is_err());
        assert!(rotation(Some(999)).is_err());
        assert_eq!(rotation(Some(1000)), Ok(1000));
        assert!(rotation(Some(MAX_ROTATION_MS + 1)).is_err());
    }
}
