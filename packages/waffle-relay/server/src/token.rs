//! `v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>` relay tokens.
//!
//! Hosts mint tokens with the TypeScript `mintRelayToken`. The server verifies them, and mints only
//! for the issuer route and the development token. Both sides share the vectors in
//! `packages/waffle-relay/conformance/`.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::destination::{Target, canonical_destination};
use crate::js;

const MAC_PREFIX: &str = "waffle-relay-tcp-v1.";
pub const MAX_TOKEN_LENGTH: usize = 8192;
const MAX_LIFETIME_SECONDS: i64 = 86_400;
pub const MAX_SCOPE: usize = 128;
/// The TCP scope claim.
const DST_CLAIM: &str = "dst";
/// The UDP scope claim.
const UDP_CLAIM: &str = "udp";

/// Every token failure is reported only as `relay-auth`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rejected;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Claims {
    pub exp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    /// The TCP scope. Absent, it is the operator's TCP scope.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dst: Option<Vec<Target>>,
    /// The UDP scope, with the same keys. Absent, it grants no UDP.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub udp: Option<Vec<Target>>,
}

/// An HMAC key of at least 32 bytes.
#[derive(Clone)]
pub struct TokenKey(Vec<u8>);

impl TokenKey {
    pub fn new(secret: &[u8]) -> Option<TokenKey> {
        (secret.len() >= 32).then(|| TokenKey(secret.to_vec()))
    }

    pub fn bytes(&self) -> &[u8] {
        &self.0
    }

    fn mac(&self) -> Hmac<Sha256> {
        <Hmac<Sha256> as KeyInit>::new_from_slice(&self.0).expect("HMAC accepts any key length")
    }
}

impl std::fmt::Debug for TokenKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TokenKey(redacted)")
    }
}

pub fn verify(key: &TokenKey, token: &str, now: i64) -> Result<Claims, Rejected> {
    if js::length(token) > MAX_TOKEN_LENGTH {
        return Err(Rejected);
    }
    let parts: Vec<&str> = token.split('.').collect();
    let [version, payload, signature] = parts.as_slice() else {
        return Err(Rejected);
    };
    if *version != "v1" || payload.is_empty() || signature.is_empty() {
        return Err(Rejected);
    }
    let signature = decode(signature)?;
    let mut mac = key.mac();
    mac.update(MAC_PREFIX.as_bytes());
    mac.update(payload.as_bytes());
    mac.verify_slice(&signature).map_err(|_| Rejected)?;
    let text = String::from_utf8(decode(payload)?).map_err(|_| Rejected)?;
    let value: Value = serde_json::from_str(&text).map_err(|_| Rejected)?;
    claims_from(&value, now)
}

/// Mints a token for `claims`, normalizing them exactly as verification would.
pub fn mint(key: &TokenKey, claims: &Value, now: i64) -> Result<String, Rejected> {
    let claims = claims_from(claims, now)?;
    let json = serde_json::to_string(&claims).expect("claims serialize");
    let payload = URL_SAFE_NO_PAD.encode(json.as_bytes());
    let mut mac = key.mac();
    mac.update(MAC_PREFIX.as_bytes());
    mac.update(payload.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Ok(format!("v1.{payload}.{signature}"))
}

/// The admission subject: `sub`, or the base64url SHA-256 of the whole token.
pub fn subject(claims: &Claims, token: &str) -> String {
    match &claims.sub {
        Some(sub) => sub.clone(),
        None => URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes())),
    }
}

fn claims_from(value: &Value, now: i64) -> Result<Claims, Rejected> {
    let object = value.as_object().ok_or(Rejected)?;
    let exp = object
        .get("exp")
        .and_then(Value::as_number)
        .and_then(js::safe_integer)
        .filter(|&exp| exp > now && exp <= now + MAX_LIFETIME_SECONDS)
        .ok_or(Rejected)?;
    Ok(Claims {
        exp,
        sub: sub_from(object)?,
        dst: scope_from(object, DST_CLAIM)?,
        udp: scope_from(object, UDP_CLAIM)?,
    })
}

fn sub_from(object: &Map<String, Value>) -> Result<Option<String>, Rejected> {
    let Some(sub) = object.get("sub") else {
        return Ok(None);
    };
    let sub = sub.as_str().ok_or(Rejected)?;
    let valid = (1..=128).contains(&sub.len()) && js::printable(sub);
    valid.then(|| Some(sub.to_owned())).ok_or(Rejected)
}

/// A scope claim: absent, or at most [`MAX_SCOPE`] canonical destination keys.
fn scope_from(object: &Map<String, Value>, claim: &str) -> Result<Option<Vec<Target>>, Rejected> {
    let Some(scope) = object.get(claim) else {
        return Ok(None);
    };
    let entries = scope
        .as_array()
        .filter(|a| a.len() <= MAX_SCOPE)
        .ok_or(Rejected)?;
    entries
        .iter()
        .map(scope_entry)
        .collect::<Result<_, _>>()
        .map(Some)
}

fn scope_entry(entry: &Value) -> Result<Target, Rejected> {
    let object = entry.as_object().ok_or(Rejected)?;
    let host = object.get("host").and_then(Value::as_str).ok_or(Rejected)?;
    let port = object
        .get("port")
        .and_then(Value::as_number)
        .ok_or(Rejected)?;
    canonical_destination(host, js::safe_integer(port)).map_err(|_| Rejected)
}

/// Strict unpadded base64url: the value must re-encode to itself.
fn decode(value: &str) -> Result<Vec<u8>, Rejected> {
    let bytes = URL_SAFE_NO_PAD.decode(value).map_err(|_| Rejected)?;
    if URL_SAFE_NO_PAD.encode(&bytes) != value {
        return Err(Rejected);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    fn key() -> TokenKey {
        TokenKey::new(&[7u8; 32]).unwrap()
    }

    #[test]
    fn round_trip_normalizes_scope() {
        let token = mint(
            &key(),
            &json!({ "exp": 101, "sub": "account", "dst": [{ "host": "DB.Example.", "port": 5432 }] }),
            100,
        )
        .unwrap();
        let claims = verify(&key(), &token, 100).unwrap();
        assert_eq!(claims.exp, 101);
        assert_eq!(claims.sub.as_deref(), Some("account"));
        assert_eq!(
            claims.dst,
            Some(vec![Target {
                host: "db.example".into(),
                port: 5432
            }])
        );
        let payload = token.split('.').nth(1).unwrap();
        let json = String::from_utf8(URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
        assert_eq!(
            json,
            r#"{"exp":101,"sub":"account","dst":[{"host":"db.example","port":5432}]}"#
        );
    }

    #[test]
    fn udp_scope_round_trips_beside_tcp_scope() {
        let entry = json!({ "host": "DNS.Example.", "port": 53 });
        let token = mint(
            &key(),
            &json!({ "exp": 101, "udp": [entry], "dst": [] }),
            100,
        )
        .unwrap();
        let claims = verify(&key(), &token, 100).unwrap();
        let dns = Target {
            host: "dns.example".into(),
            port: 53,
        };
        assert_eq!((claims.dst, claims.udp), (Some(vec![]), Some(vec![dns])));
        let payload = token.split('.').nth(1).unwrap();
        let json = String::from_utf8(URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
        assert_eq!(
            json,
            r#"{"exp":101,"dst":[],"udp":[{"host":"dns.example","port":53}]}"#
        );
        let only_tcp = verify(
            &key(),
            &mint(&key(), &json!({ "exp": 101 }), 100).unwrap(),
            100,
        );
        assert_eq!(only_tcp.unwrap().udp, None);
        for bad in [
            json!(null),
            json!({}),
            json!([{ "host": "127.1", "port": 53 }]),
        ] {
            assert_eq!(
                mint(&key(), &json!({ "exp": 101, "udp": bad }), 100),
                Err(Rejected)
            );
        }
        let over = Value::Array(vec![json!({ "host": "a.example", "port": 53 }); 129]);
        assert_eq!(
            mint(&key(), &json!({ "exp": 101, "udp": over }), 100),
            Err(Rejected)
        );
    }

    #[test]
    fn expiry_lifetime_tampering_and_keys() {
        let token = mint(&key(), &json!({ "exp": 101 }), 100).unwrap();
        assert!(verify(&key(), &token, 100).is_ok());
        assert_eq!(verify(&key(), &token, 101), Err(Rejected));
        let other = TokenKey::new(&[8u8; 32]).unwrap();
        assert_eq!(verify(&other, &token, 100), Err(Rejected));
        assert_eq!(
            verify(&key(), &token.replacen("v1.", "v2.", 1), 100),
            Err(Rejected)
        );
        assert_eq!(verify(&key(), &format!("{token}="), 100), Err(Rejected));
        assert_eq!(verify(&key(), &format!("{token}.x"), 100), Err(Rejected));
        assert_eq!(mint(&key(), &json!({ "exp": 101.5 }), 100), Err(Rejected));
        assert_eq!(mint(&key(), &json!({ "exp": 86_501 }), 100), Err(Rejected));
        assert!(mint(&key(), &json!({ "exp": 86_500 }), 100).is_ok());
        assert_eq!(
            mint(&key(), &json!({ "exp": 101, "sub": "line\nbreak" }), 100),
            Err(Rejected)
        );
        assert_eq!(
            mint(&key(), &json!({ "exp": 101, "sub": "" }), 100),
            Err(Rejected)
        );
        assert_eq!(
            mint(&key(), &json!({ "exp": 101, "sub": null }), 100),
            Err(Rejected)
        );
        assert_eq!(
            mint(&key(), &json!({ "exp": 101, "dst": null }), 100),
            Err(Rejected)
        );
        assert_eq!(mint(&key(), &json!([101]), 100), Err(Rejected));
        assert!(TokenKey::new(&[0u8; 31]).is_none());
    }

    #[test]
    fn scope_is_bounded_and_canonical() {
        let entry = json!({ "host": "db.example", "port": 5432 });
        let full = Value::Array(vec![entry.clone(); 128]);
        assert!(mint(&key(), &json!({ "exp": 101, "dst": full }), 100).is_ok());
        let over = Value::Array(vec![entry; 129]);
        assert_eq!(
            mint(&key(), &json!({ "exp": 101, "dst": over }), 100),
            Err(Rejected)
        );
        let bad = json!({ "exp": 101, "dst": [{ "host": "127.1", "port": 80 }] });
        assert_eq!(mint(&key(), &bad, 100), Err(Rejected));
        let float = json!({ "exp": 101, "dst": [{ "host": "db.example", "port": 80.5 }] });
        assert_eq!(mint(&key(), &float, 100), Err(Rejected));
    }

    #[test]
    fn noncanonical_base64_is_rejected() {
        let token = mint(&key(), &json!({ "exp": 101 }), 100).unwrap();
        let (head, signature) = token.rsplit_once('.').unwrap();
        // Flip the unused low bits of the last character: decodes to the same bytes in lenient
        // decoders, so only the canonical re-encoding check rejects it.
        let last = signature.chars().last().unwrap();
        let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let index = alphabet.find(last).unwrap();
        let sibling = alphabet.chars().nth(index ^ 1).unwrap();
        let tampered = format!("{head}.{}{sibling}", &signature[..signature.len() - 1]);
        assert_eq!(verify(&key(), &tampered, 100), Err(Rejected));
        assert_eq!(verify(&key(), &"a".repeat(8193), 100), Err(Rejected));
    }

    #[test]
    fn subject_defaults_to_the_token_hash() {
        let claims = Claims {
            exp: 1,
            sub: None,
            dst: None,
            udp: None,
        };
        assert_eq!(
            subject(&claims, "abc"),
            "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"
        );
        let named = Claims {
            exp: 1,
            sub: Some("account".into()),
            dst: None,
            udp: None,
        };
        assert_eq!(subject(&named, "abc"), "account");
    }

    proptest! {
        #[test]
        fn verify_never_panics(token in "\\PC{0,200}") {
            let _ = verify(&key(), &token, 100);
        }

        #[test]
        fn verify_rejects_any_single_byte_change(position in 0usize..80, replacement in "[A-Za-z0-9_.-]") {
            let token = mint(&key(), &json!({ "exp": 101, "sub": "s" }), 100).unwrap();
            let position = position % token.len();
            let mut changed = token.clone();
            changed.replace_range(position..position + 1, &replacement);
            prop_assume!(changed != token);
            prop_assert_eq!(verify(&key(), &changed, 100), Err(Rejected));
        }
    }
}
