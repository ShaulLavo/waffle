//! The shared vectors generated from the TypeScript implementation in
//! `packages/waffle-relay/conformance/vectors/` (gate A6, policy half).
//! `WAFFLE_RELAY_VECTORS` overrides the directory.

use std::collections::BTreeSet;
use std::path::PathBuf;

use serde_json::Value;
use waffle_relay_server::address::is_public;
use waffle_relay_server::destination::canonical_destination;
use waffle_relay_server::error::TcpErrorCode;
use waffle_relay_server::js;
use waffle_relay_server::token::{self, TokenKey};

fn vectors(name: &str) -> Value {
    let directory = std::env::var_os("WAFFLE_RELAY_VECTORS")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../conformance/vectors")
        });
    let path = directory.join(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap()
}

fn list<'a>(value: &'a Value, field: &str) -> &'a Vec<Value> {
    value[field]
        .as_array()
        .unwrap_or_else(|| panic!("{field} is a list"))
}

#[test]
fn tokens_mint_byte_identically_and_verify_the_same() {
    let file = vectors("tokens.json");
    let key = TokenKey::new(file["secret"].as_str().unwrap().as_bytes()).unwrap();
    let now = file["now"].as_i64().unwrap();
    for vector in list(&file, "valid") {
        let expected = vector["token"].as_str().unwrap();
        assert_eq!(
            token::mint(&key, &vector["claims"], now).as_deref(),
            Ok(expected)
        );
        let claims = token::verify(&key, expected, now).unwrap();
        assert_eq!(
            serde_json::to_value(&claims).unwrap(),
            vector["verified"],
            "{expected}"
        );
    }
    for vector in list(&file, "invalid") {
        assert_eq!(vector["result"], "relay-auth");
        let rejected = token::verify(&key, vector["token"].as_str().unwrap(), now);
        assert!(rejected.is_err(), "{} verified", vector["label"]);
    }
}

#[test]
fn destinations_canonicalize_and_reject_the_same() {
    for vector in list(&vectors("destinations.json"), "vectors") {
        let input = &vector["input"];
        let host = input["host"].as_str().unwrap();
        let port = input["port"].as_number().and_then(js::safe_integer);
        let result = canonical_destination(host, port);
        match vector.get("canonical") {
            Some(canonical) => assert_eq!(
                serde_json::to_value(result.unwrap()).unwrap(),
                *canonical,
                "{input}"
            ),
            None => {
                assert_eq!(vector["result"], "destination-denied");
                assert!(result.is_err(), "{input} was accepted as {result:?}");
            }
        }
    }
}

#[test]
fn addresses_classify_the_same() {
    for vector in list(&vectors("addresses.json"), "vectors") {
        let address = vector["address"].as_str().unwrap();
        let public = is_public(address.parse().unwrap());
        assert_eq!(Value::Bool(public), vector["public"], "{address}");
    }
}

#[test]
fn open_error_codes_are_the_same_set() {
    let codes = vectors("codes.json");
    let shared: BTreeSet<&str> = codes["openErrors"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let native: BTreeSet<&str> = TcpErrorCode::ALL.iter().map(|code| code.as_str()).collect();
    assert_eq!(native, shared);
}

#[test]
fn open_headers_parse_as_the_typescript_reference_does() {
    use waffle_relay_server::protocol::{MAX_OPEN_BYTES, parse_open};
    let file = vectors("open.json");
    let text = |value: &Value| value.to_string();
    let request = parse_open(&text(&file["request"]), MAX_OPEN_BYTES).unwrap();
    assert!(request.names.is_empty());
    let pinned = parse_open(&text(&file["pinned"]), MAX_OPEN_BYTES).unwrap();
    let names: Vec<&str> = list(&file["pinned"], "names")
        .iter()
        .map(|name| name.as_str().unwrap())
        .collect();
    assert_eq!(pinned.names, names);
    for vector in list(&file, "invalid") {
        let open = vector["text"].as_str().unwrap();
        assert!(
            parse_open(open, MAX_OPEN_BYTES).is_err(),
            "{}",
            vector["label"]
        );
    }
}
