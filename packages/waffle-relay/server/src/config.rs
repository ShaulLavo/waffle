//! `serve --config` loading and strict validation. The result is one immutable snapshot, fully
//! validated before any listener binds.
//!
//! The file extends the TypeScript relay config with native resolver, diagnostics, WebTransport
//! session-idle, UDP grant and DNS scope settings. Unknown fields fail, and an explicit `null` is a
//! type error.

use std::net::{IpAddr, SocketAddr};
use std::path::Path;

use serde::Deserialize;
use serde::de::{DeserializeOwned, Deserializer};
use serde_json::{Map, Number, Value};

use crate::destination::{Target, canonical_destination, canonical_origin};
use crate::js;
use crate::policy::{DestinationEntry, Issuer, Limits, Policy};
use crate::webtransport::{self, Certificate, WebTransport};

pub const TOKEN_SECRET_ENV: &str = "WAFFLE_RELAY_TOKEN_SECRET";
pub const ISSUER_CREDENTIAL_ENV: &str = "WAFFLE_RELAY_ISSUER_CREDENTIAL";
const MAX_DESTINATIONS: usize = 128;
const MAX_NAMESERVERS: usize = 8;

/// The validated configuration a server runs with.
#[derive(Debug)]
pub struct ServeConfig {
    pub listen: SocketAddr,
    pub diagnostics: Option<SocketAddr>,
    pub policy: Policy,
    /// Empty means the system nameservers.
    pub nameservers: Vec<SocketAddr>,
    pub webtransport: Option<WebTransport>,
    /// Development mode's short-lived token for every destination, minted and accepted by the
    /// verifier before the relay binds. Printed to stderr after the ready line.
    pub dev_token: Option<String>,
}

/// How long the development token lasts.
pub const DEV_TOKEN_SECONDS: i64 = 3600;

/// Reads the environment. A seam so tests never mutate the process environment.
pub trait Environment {
    fn get(&self, name: &str) -> Option<String>;
}

pub struct ProcessEnvironment;

impl Environment for ProcessEnvironment {
    fn get(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawConfig {
    listen: RawAddress,
    allowed_origins: Vec<String>,
    tcp: RawTcp,
    #[serde(default, deserialize_with = "present")]
    diagnostics: Option<RawAddress>,
    #[serde(default, deserialize_with = "present")]
    dns: Option<RawDns>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawDns {
    #[serde(default, deserialize_with = "present")]
    public: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAddress {
    host: String,
    port: Number,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawTcp {
    #[serde(default, deserialize_with = "present")]
    token_secret_file: Option<String>,
    #[serde(default, deserialize_with = "present")]
    destinations: Option<Vec<RawDestination>>,
    #[serde(default, deserialize_with = "present")]
    issuer: Option<RawIssuer>,
    #[serde(default, deserialize_with = "present")]
    limits: Option<Map<String, Value>>,
    #[serde(default, deserialize_with = "present")]
    webtransport: Option<RawWebTransport>,
    #[serde(default, deserialize_with = "present")]
    resolver: Option<RawResolver>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawDestination {
    host: String,
    port: Number,
    #[serde(default, deserialize_with = "present")]
    connect: Option<RawAddress>,
    #[serde(default, deserialize_with = "present")]
    allow_mail: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    udp: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawIssuer {
    #[serde(default, deserialize_with = "present")]
    credential_file: Option<String>,
    ttl_seconds: Number,
    #[serde(default, deserialize_with = "present")]
    destinations: Option<Vec<RawDestination>>,
    #[serde(default, deserialize_with = "present")]
    udp: Option<Vec<RawDestination>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawWebTransport {
    bind: RawAddress,
    #[serde(default, deserialize_with = "present")]
    advertised_url: Option<String>,
    #[serde(default, deserialize_with = "present")]
    certificate: Option<RawCertificate>,
    #[serde(default, deserialize_with = "present")]
    rotation_ms: Option<Number>,
    #[serde(default, deserialize_with = "present")]
    session_idle_timeout_ms: Option<Number>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawCertificate {
    Mode(String),
    Files(RawCertificateFiles),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawCertificateFiles {
    cert_file: String,
    key_file: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawResolver {
    nameservers: Vec<RawAddress>,
}

/// A present field must hold a value of its type; `null` is a type error.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    T::deserialize(deserializer).map(Some)
}

pub fn load(path: &Path, env: &dyn Environment) -> Result<ServeConfig, String> {
    let text = std::fs::read_to_string(path)
        .map_err(|error| format!("cannot read config {}: {}", path.display(), error.kind()))?;
    let raw: RawConfig = serde_json::from_str(&text).map_err(|error| describe(&error))?;
    let listen = socket_address(&raw.listen, "listen", 0)?;
    let diagnostics = raw
        .diagnostics
        .as_ref()
        .map(diagnostics_address)
        .transpose()?;
    let origins = origins(&raw.allowed_origins, "allowedOrigins")?;
    let secret = match env.get(TOKEN_SECRET_ENV) {
        Some(secret) => secret,
        None => secret_file(raw.tcp.token_secret_file.as_deref(), "tcp.tokenSecretFile")?,
    };
    let destinations = destinations(raw.tcp.destinations.as_deref(), "tcp.destinations")?;
    let limits = limits(raw.tcp.limits.as_ref())?;
    let issuer = raw
        .tcp
        .issuer
        .as_ref()
        .map(|issuer| issuer_from(issuer, env))
        .transpose()?;
    let webtransport = raw
        .tcp
        .webtransport
        .as_ref()
        .map(webtransport_from)
        .transpose()?;
    let nameservers = raw
        .tcp
        .resolver
        .as_ref()
        .map(nameservers)
        .transpose()?
        .unwrap_or_default();
    let dns_public = raw.dns.and_then(|dns| dns.public) == Some(true);
    let policy = Policy::new(secret.as_bytes(), destinations, issuer, limits, origins)?
        .with_public_dns(dns_public);
    Ok(ServeConfig {
        listen,
        diagnostics,
        policy,
        nameservers,
        webtransport,
        dev_token: None,
    })
}

/// serde's messages quote offending values and unknown keys, either of which could be a misplaced
/// secret. Keep messages that name only schema fields, and report the position otherwise.
fn describe(error: &serde_json::Error) -> String {
    let message = error.to_string();
    let (line, column) = (error.line(), error.column());
    let names_a_schema_field = ["missing field", "duplicate field"]
        .iter()
        .any(|prefix| message.starts_with(prefix));
    if names_a_schema_field {
        return format!("invalid relay configuration: {message}");
    }
    if message.starts_with("unknown field") {
        return format!(
            "invalid relay configuration: unknown field at line {line} column {column}"
        );
    }
    format!(
        "invalid relay configuration: malformed JSON or a value of the wrong type at line {line} column {column}"
    )
}

fn port(number: &Number, minimum: u16) -> Option<u16> {
    js::safe_integer(number)
        .and_then(|value| u16::try_from(value).ok())
        .filter(|&value| value >= minimum)
}

fn socket_address(raw: &RawAddress, field: &str, minimum_port: u16) -> Result<SocketAddr, String> {
    let ip: IpAddr = raw
        .host
        .parse()
        .map_err(|_| format!("{field}.host must be a numeric IP address"))?;
    let port = port(&raw.port, minimum_port).ok_or_else(|| {
        format!("{field}.port must be an integer from {minimum_port} through 65535")
    })?;
    Ok(SocketAddr::new(ip, port))
}

fn diagnostics_address(raw: &RawAddress) -> Result<SocketAddr, String> {
    let address = socket_address(raw, "diagnostics", 0)?;
    if !address.ip().is_loopback() {
        return Err("diagnostics.host must be a loopback address".into());
    }
    Ok(address)
}

/// Error messages name the rejected entry by position, never by value.
pub fn origins(values: &[String], field: &str) -> Result<Vec<String>, String> {
    values
        .iter()
        .enumerate()
        .map(|(index, origin)| {
            canonical_origin(origin)
                .map_err(|_| format!("{field}[{index}] is not a canonical origin"))
        })
        .collect()
}

fn destinations(
    raw: Option<&[RawDestination]>,
    field: &str,
) -> Result<Vec<DestinationEntry>, String> {
    let raw = raw.unwrap_or_default();
    if raw.len() > MAX_DESTINATIONS {
        return Err(format!(
            "{field} holds more than {MAX_DESTINATIONS} entries"
        ));
    }
    raw.iter()
        .enumerate()
        .map(|(index, entry)| destination(entry, &format!("{field}[{index}]")))
        .collect()
}

fn destination(raw: &RawDestination, field: &str) -> Result<DestinationEntry, String> {
    let granted = target(&raw.host, &raw.port, field)?;
    let connect = raw
        .connect
        .as_ref()
        .map(|connect| target(&connect.host, &connect.port, &format!("{field}.connect")))
        .transpose()?;
    Ok(DestinationEntry {
        target: granted,
        connect,
        allow_mail: raw.allow_mail == Some(true),
        udp: raw.udp == Some(true),
    })
}

/// Error messages name the rejected entry by position, never by value.
fn target(host: &str, port: &Number, field: &str) -> Result<Target, String> {
    canonical_destination(host, js::safe_integer(port))
        .map_err(|_| format!("{field} is not a canonical destination"))
}

fn limits(raw: Option<&Map<String, Value>>) -> Result<Limits, String> {
    let mut limits = Limits::default();
    let Some(raw) = raw else {
        return Ok(limits);
    };
    for (field, value) in raw {
        if !Limits::FIELDS.contains(&field.as_str()) {
            return Err(format!(
                "tcp.limits has an unknown field; the fields are {}",
                Limits::FIELDS.join(", ")
            ));
        }
        let number = value
            .as_number()
            .ok_or_else(|| format!("tcp.limits.{field} must be a number"))?;
        limits.set(field, js::safe_integer(number))?;
    }
    Ok(limits)
}

fn issuer_from(raw: &RawIssuer, env: &dyn Environment) -> Result<Issuer, String> {
    let credential = match env.get(ISSUER_CREDENTIAL_ENV) {
        Some(credential) => credential,
        None => secret_file(raw.credential_file.as_deref(), "tcp.issuer.credentialFile")?,
    };
    let ttl_seconds = js::safe_integer(&raw.ttl_seconds)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or("tcp.issuer.ttlSeconds must be an integer from 1 through 86400")?;
    let scope = destinations(raw.destinations.as_deref(), "tcp.issuer.destinations")?;
    let udp = destinations(raw.udp.as_deref(), "tcp.issuer.udp")?;
    let targets = |entries: Vec<DestinationEntry>| entries.into_iter().map(|entry| entry.target);
    Ok(Issuer {
        credential,
        ttl_seconds,
        destinations: targets(scope).collect(),
        udp: targets(udp).collect(),
    })
}

fn webtransport_from(raw: &RawWebTransport) -> Result<WebTransport, String> {
    let bind_host = webtransport::bind_host(&raw.bind.host)?;
    let bind_port =
        port(&raw.bind.port, 0).ok_or("WebTransport bind requires a port from 0 through 65535")?;
    let advertised_url = webtransport::advertised_url(raw.advertised_url.as_deref(), &bind_host)?;
    let certificate = match &raw.certificate {
        None => Certificate::RotatingHash,
        Some(RawCertificate::Mode(mode)) if mode == "rotating-hash" => Certificate::RotatingHash,
        Some(RawCertificate::Mode(_)) => {
            return Err("Invalid WebTransport certificate config".into());
        }
        Some(RawCertificate::Files(files)) => Certificate::Files {
            cert: std::fs::read_to_string(&files.cert_file).map_err(|error| {
                format!(
                    "cannot read tcp.webtransport.certificate.certFile: {}",
                    error.kind()
                )
            })?,
            key: secret_file(
                Some(&files.key_file),
                "tcp.webtransport.certificate.keyFile",
            )?,
        },
    };
    let rotation_ms = raw
        .rotation_ms
        .as_ref()
        .map(|value| webtransport::rotation(js::safe_integer(value)))
        .transpose()?;
    let session_idle_timeout_ms = raw
        .session_idle_timeout_ms
        .as_ref()
        .map(|value| {
            js::safe_integer(value)
                .filter(|value| (1..=i64::from(i32::MAX)).contains(value))
                .map(|value| value as u32)
                .ok_or("tcp.webtransport.sessionIdleTimeoutMs must be an integer from 1 through 2147483647")
        })
        .transpose()?
        .unwrap_or(webtransport::DEFAULT_SESSION_IDLE_TIMEOUT_MS);
    Ok(WebTransport {
        bind_host,
        bind_port,
        advertised_url,
        certificate,
        rotation_ms,
        session_idle_timeout_ms,
    })
}

fn nameservers(raw: &RawResolver) -> Result<Vec<SocketAddr>, String> {
    if raw.nameservers.is_empty() || raw.nameservers.len() > MAX_NAMESERVERS {
        return Err(format!(
            "tcp.resolver.nameservers must hold 1 to {MAX_NAMESERVERS} entries"
        ));
    }
    raw.nameservers
        .iter()
        .map(|server| socket_address(server, "tcp.resolver.nameservers[]", 1))
        .collect()
}

/// Reads a secret from a regular file owned by this user with mode 0600. The value is trimmed and
/// must hold at least 32 bytes.
pub fn secret_file(path: Option<&str>, field: &str) -> Result<String, String> {
    use std::os::unix::fs::MetadataExt;

    let path = path.ok_or_else(|| format!("configure {field} or its environment variable"))?;
    let info = std::fs::metadata(path).map_err(|error| format!("{field}: {}", error.kind()))?;
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    if !info.is_file() || info.mode() & 0o777 != 0o600 || info.uid() != uid {
        return Err(format!(
            "{field} must be an owner-owned regular file with mode 0600"
        ));
    }
    let text =
        std::fs::read_to_string(path).map_err(|error| format!("{field}: {}", error.kind()))?;
    let value = js::trim(&text);
    if value.len() < 32 {
        return Err(format!("{field} must contain at least 32 bytes"));
    }
    Ok(value.to_owned())
}
