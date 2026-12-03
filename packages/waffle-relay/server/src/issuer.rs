//! `POST /v1/tcp/token` (the issuer) and `POST /v1/tcp/session` (discovery), plus the exact-Origin
//! check every TCP route shares.
//!
//! The issuer mints a scoped relay token for a host that presents the separate issuer credential.
//! Discovery returns `{ v: 1, webtransport }`: the WebTransport URL and, for a generated
//! certificate, its one SHA-256 pin, or null without a served certificate.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::header::{HeaderMap, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{Value, json};

use crate::destination::{Target, canonical_destination, canonical_origin};
use crate::error::TcpErrorCode;
use crate::js;
use crate::policy::Policy;
use crate::protocol::{MAX_WINDOW, SESSION_PATH};
use crate::token;

const BODY_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CREDENTIAL: usize = 4096;
const MAX_SCOPE: usize = 128;
const ISSUER_MESSAGE: &[u8] = b"waffle-relay-issuer-v1";

/// The request carries exactly one Origin header, and it is one of the allowed canonical origins.
/// Returns the header value.
pub fn allowed_origin<'a>(headers: &'a HeaderMap, policy: &Policy) -> Option<&'a HeaderValue> {
    let mut values = headers.get_all(hyper::header::ORIGIN).iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    let text = value.to_str().ok().filter(|text| !text.is_empty())?;
    let canonical = canonical_origin(text).ok()?;
    policy.origins.contains(&canonical).then_some(value)
}

/// A refusal on these routes: the HTTP status and its `code`.
struct Refused(StatusCode, &'static str);

impl From<TcpErrorCode> for Refused {
    fn from(code: TcpErrorCode) -> Refused {
        Refused(StatusCode::UNAUTHORIZED, code.as_str())
    }
}

/// Serves both routes. `revoked` reports shutdown, checked before and after minting; `discovery`
/// is the `webtransport` value discovery advertises.
pub async fn respond(
    policy: &Policy,
    request: Request<Incoming>,
    path: &str,
    revoked: &(dyn Fn() -> bool + Sync),
    discovery: &(dyn Fn() -> Value + Sync),
) -> Response<Full<Bytes>> {
    let Some(origin) = allowed_origin(request.headers(), policy).cloned() else {
        return json(StatusCode::FORBIDDEN, &json!({ "code": "relay-origin" }));
    };
    let mut response = route(policy, request, path, revoked, discovery)
        .await
        .unwrap_or_else(|Refused(status, code)| json(status, &json!({ "code": code })));
    let headers = response.headers_mut();
    headers.insert("access-control-allow-origin", origin);
    headers.insert("vary", HeaderValue::from_static("Origin"));
    response
}

async fn route(
    policy: &Policy,
    request: Request<Incoming>,
    path: &str,
    revoked: &(dyn Fn() -> bool + Sync),
    discovery: &(dyn Fn() -> Value + Sync),
) -> Result<Response<Full<Bytes>>, Refused> {
    if revoked() {
        return Err(Refused(StatusCode::SERVICE_UNAVAILABLE, "unavailable"));
    }
    if request.method() == Method::OPTIONS {
        return Ok(preflight());
    }
    if request.method() != Method::POST {
        return Err(Refused(StatusCode::METHOD_NOT_ALLOWED, "method"));
    }
    let bearer = bearer(request.headers()).ok_or(TcpErrorCode::RelayAuth)?;
    if path == SESSION_PATH {
        token::verify(&policy.key, &bearer, unix_seconds()).map_err(|_| TcpErrorCode::RelayAuth)?;
        return Ok(json(
            StatusCode::OK,
            &json!({ "v": 1, "webtransport": discovery() }),
        ));
    }
    let issuer = policy
        .issuer
        .as_ref()
        .ok_or(Refused(StatusCode::NOT_FOUND, "not-found"))?;
    check_credential(&bearer, &issuer.credential)?;
    let body = read_body(request.into_body(), policy.limits.max_open_bytes as usize).await?;
    let (sub, dst) = issue_request(&body)?;
    if dst.iter().any(|entry| !issuer.destinations.contains(entry)) {
        return Err(TcpErrorCode::RelayAuth.into());
    }
    let now = unix_seconds();
    let claims = json!({ "exp": now + i64::from(issuer.ttl_seconds), "sub": sub, "dst": dst });
    let minted = token::mint(&policy.key, &claims, now).map_err(|_| TcpErrorCode::RelayAuth)?;
    if !usable(&minted, &dst, policy.limits.max_open_bytes as usize) {
        return Err(TcpErrorCode::Limit.into());
    }
    if revoked() {
        return Err(Refused(StatusCode::SERVICE_UNAVAILABLE, "unavailable"));
    }
    Ok(json(StatusCode::OK, &json!({ "token": minted })))
}

/// A token the relay would accept: within the verifier's length limit, and inside an open header
/// of at most `max_open` bytes for every granted destination at the widest window.
fn usable(token: &str, dst: &[Target], max_open: usize) -> bool {
    js::length(token) <= token::MAX_TOKEN_LENGTH
        && dst
            .iter()
            .all(|target| open_header(token, target).len() <= max_open)
}

fn open_header(token: &str, target: &Target) -> String {
    json!({ "v": 1, "token": token, "host": target.host, "port": target.port, "window": MAX_WINDOW })
        .to_string()
}

fn preflight() -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = StatusCode::NO_CONTENT;
    let headers = response.headers_mut();
    headers.insert(
        "access-control-allow-methods",
        HeaderValue::from_static("POST"),
    );
    headers.insert(
        "access-control-allow-headers",
        HeaderValue::from_static("authorization, content-type"),
    );
    response
}

/// `Authorization: Bearer <value>`, from the first header as Node reported it.
fn bearer(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(hyper::header::AUTHORIZATION)?.to_str().ok()?;
    value.strip_prefix("Bearer ").map(str::to_owned)
}

/// Compares the presented credential with the configured one in constant time: both are MAC keys
/// over a fixed message, and the configured MAC verifies the presented one.
fn check_credential(presented: &str, credential: &str) -> Result<(), TcpErrorCode> {
    if presented.len() > MAX_CREDENTIAL {
        return Err(TcpErrorCode::RelayAuth);
    }
    use hmac::{Hmac, KeyInit, Mac};
    let mac = |key: &[u8]| {
        let mut mac = <Hmac<sha2::Sha256> as KeyInit>::new_from_slice(key)
            .expect("HMAC accepts any key length");
        mac.update(ISSUER_MESSAGE);
        mac
    };
    let candidate = mac(presented.as_bytes()).finalize().into_bytes();
    mac(credential.as_bytes())
        .verify_slice(&candidate)
        .map_err(|_| TcpErrorCode::RelayAuth)
}

/// Reads at most `maximum` bytes within five seconds.
async fn read_body(body: Incoming, maximum: usize) -> Result<Bytes, TcpErrorCode> {
    let collect = Limited::new(body, maximum).collect();
    let collected = tokio::time::timeout(BODY_TIMEOUT, collect)
        .await
        .map_err(|_| TcpErrorCode::RelayAuth)?
        .map_err(|_| TcpErrorCode::RelayAuth)?;
    Ok(collected.to_bytes())
}

/// `{ sub: string, dst: [{ host: string, port: number }] }` with at most 128 destinations, each
/// canonicalized as an open would be.
fn issue_request(body: &[u8]) -> Result<(String, Vec<Target>), TcpErrorCode> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TcpErrorCode::RelayAuth)?;
    let sub = value.get("sub").and_then(Value::as_str);
    let dst = value
        .get("dst")
        .and_then(Value::as_array)
        .filter(|dst| dst.len() <= MAX_SCOPE);
    let (Some(sub), Some(dst), true) = (sub, dst, value.is_object()) else {
        return Err(TcpErrorCode::RelayAuth);
    };
    let dst = dst.iter().map(scope_entry).collect::<Result<_, _>>()?;
    Ok((sub.to_owned(), dst))
}

fn scope_entry(entry: &Value) -> Result<Target, TcpErrorCode> {
    let host = entry.get("host").and_then(Value::as_str);
    let port = entry.get("port").and_then(Value::as_number);
    let (Some(host), Some(port), true) = (host, port, entry.is_object()) else {
        return Err(TcpErrorCode::RelayAuth);
    };
    canonical_destination(host, js::safe_integer(port)).map_err(|_| TcpErrorCode::DestinationDenied)
}

fn unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

pub fn json(status: StatusCode, value: &Value) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(value.to_string())));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_compare_by_mac() {
        let credential = "c".repeat(32);
        assert_eq!(check_credential(&credential, &credential), Ok(()));
        assert!(check_credential(&"d".repeat(32), &credential).is_err());
        assert!(check_credential(&"c".repeat(4097), &credential).is_err());
    }

    #[test]
    fn a_minted_token_must_fit_the_verifier_and_the_open_header() {
        let target = |host: &str| Target {
            host: host.into(),
            port: 5432,
        };
        let token = |length: usize| format!("v1.{}", "a".repeat(length - 3));
        // The header around the token, the host and the port is exactly this long.
        let frame = open_header(&token(10), &target("db.example")).len() - 10;
        let fits = token(8192 - frame);
        assert!(usable(&fits, &[target("db.example")], 8192));
        assert!(
            crate::protocol::parse_open(&open_header(&fits, &target("db.example")), 8192).is_ok()
        );
        assert!(!usable(
            &fits,
            &[target("db.example"), target("db2.example")],
            8192
        ));
        assert!(!usable(&token(8193 - frame), &[target("db.example")], 8192));
        // The verifier's own limit applies with no destination to frame it.
        assert!(usable(&token(8192), &[], 8192));
        assert!(!usable(&token(8193), &[], 8192));
    }

    #[test]
    fn issue_requests_are_shaped() {
        let (sub, dst) =
            issue_request(br#"{"sub":"s","dst":[{"host":"DB.example.","port":5432}]}"#).unwrap();
        assert_eq!(sub, "s");
        assert_eq!(dst[0].host, "db.example");
        for bad in [
            &br#"{"dst":[]}"#[..],
            br#"{"sub":"s"}"#,
            br#"{"sub":1,"dst":[]}"#,
            br#"[]"#,
            br#"{"sub":"s","dst":[{"host":"h"}]}"#,
            b"{not json",
        ] {
            assert_eq!(issue_request(bad).unwrap_err(), TcpErrorCode::RelayAuth);
        }
        assert_eq!(
            issue_request(br#"{"sub":"s","dst":[{"host":"a@b","port":1}]}"#).unwrap_err(),
            TcpErrorCode::DestinationDenied
        );
        let many = format!(
            r#"{{"sub":"s","dst":[{}]}}"#,
            vec![r#"{"host":"a.example","port":1}"#; 129].join(",")
        );
        assert!(issue_request(many.as_bytes()).is_err());
    }
}
