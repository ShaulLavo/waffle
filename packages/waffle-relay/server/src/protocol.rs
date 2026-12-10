//! Protocol v1 framing and per-stream credit state (`docs/reference.md`, "TCP protocol v1").
//!
//! The open header is UTF-8 JSON text, decoded with the TypeScript server's JavaScript value rules.
//! After open, each WebSocket binary message is one frame: `0` DATA (1 to 65536 bytes), `1` FIN
//! and `2` CREDIT (a nonzero big-endian u32). [`FlowState`] is the shared credit ledger: every
//! check here is a protocol error on the wire.

use std::time::Duration;

use serde_json::{Map, Value};

use crate::error::TcpErrorCode;
use crate::js;

pub const TCP_PATH: &str = "/v1/tcp";
pub const TOKEN_PATH: &str = "/v1/tcp/token";
pub const SESSION_PATH: &str = "/v1/tcp/session";
pub const DNS_PATH: &str = "/v1/dns";
/// The protocol maximum for an open header; `tcp.limits.maxOpenBytes` may only lower it.
pub const MAX_OPEN_BYTES: usize = 8192;
pub const MAX_DATA_BYTES: usize = 65_536;
/// The most candidate names one open header may carry with a numeric `host` (ADR 008).
pub const MAX_PIN_NAMES: usize = 2;
pub const MIN_WINDOW: u32 = 16_384;
pub const MAX_WINDOW: u32 = 262_144;
/// The drain deadline after both FINs, and the close budget for a reset carrier.
pub const DRAIN: Duration = Duration::from_secs(5);

/// The fields of a parsed open header. `port` keeps the JavaScript number, narrowed by
/// [`js::safe_integer`]; the destination policy rejects anything that is not a valid port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenHeader {
    pub token: String,
    pub host: String,
    pub port: Option<i64>,
    pub window: u32,
    /// Candidate names for a numeric `host`, as sent; empty when the field is absent, which is
    /// the only way it can be empty.
    pub names: Vec<String>,
}

/// The open header was malformed (`protocol`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Malformed;

/// Parses the first text message, as the TypeScript `parseOpen` does: at most `maximum` bytes and
/// UTF-16 units, a JSON object with `v === 1`, string `token` and `host`, numeric `port`, an
/// integer `window` from 16384 through 262144, and an optional `names` array of one to
/// [`MAX_PIN_NAMES`] strings.
pub fn parse_open(text: &str, maximum: usize) -> Result<OpenHeader, Malformed> {
    if text.len() > maximum || js::length(text) > maximum {
        return Err(Malformed);
    }
    let value: Value = serde_json::from_str(text).map_err(|_| Malformed)?;
    let object = value.as_object().ok_or(Malformed)?;
    let version = object.get("v").and_then(Value::as_f64);
    if version != Some(1.0) {
        return Err(Malformed);
    }
    let token = string(object, "token")?;
    let host = string(object, "host")?;
    let port = object
        .get("port")
        .and_then(Value::as_number)
        .ok_or(Malformed)?;
    Ok(OpenHeader {
        token,
        host,
        port: js::safe_integer(port),
        window: window(object.get("window"))?,
        names: names(object.get("names"))?,
    })
}

fn names(value: Option<&Value>) -> Result<Vec<String>, Malformed> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let list = value.as_array().ok_or(Malformed)?;
    if list.is_empty() || list.len() > MAX_PIN_NAMES {
        return Err(Malformed);
    }
    list.iter()
        .map(|name| name.as_str().map(str::to_owned).ok_or(Malformed))
        .collect()
}

fn string(object: &Map<String, Value>, field: &str) -> Result<String, Malformed> {
    object
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or(Malformed)
}

fn window(value: Option<&Value>) -> Result<u32, Malformed> {
    let value = value.and_then(Value::as_number).ok_or(Malformed)?;
    js::safe_integer(value)
        .filter(|window| (i64::from(MIN_WINDOW)..=i64::from(MAX_WINDOW)).contains(window))
        .map(|window| window as u32)
        .ok_or(Malformed)
}

/// The success reply: the selected numeric target and the server's receive window.
pub fn open_reply(peer: std::net::SocketAddr, window: u32) -> String {
    let (address, family) = match peer.ip() {
        std::net::IpAddr::V4(v4) => (v4.to_string(), "IPv4"),
        std::net::IpAddr::V6(v6) => (crate::destination::whatwg_ipv6(&v6), "IPv6"),
    };
    serde_json::json!({
        "v": 1,
        "ok": true,
        "remote": { "address": address, "port": peer.port(), "family": family },
        "window": window,
    })
    .to_string()
}

/// A refusal reply; the code is one of the bounded open error codes.
pub fn refusal_reply(code: TcpErrorCode) -> String {
    serde_json::json!({ "v": 1, "ok": false, "code": code.as_str() }).to_string()
}

/// One decoded WebSocket frame. DATA borrows the message payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Frame<'a> {
    Data(&'a [u8]),
    Fin,
    Credit(u32),
}

/// A frame or credit-ledger violation (`1008`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Violation;

pub fn parse_frame(message: &[u8]) -> Result<Frame<'_>, Violation> {
    match message {
        [0, payload @ ..] if !payload.is_empty() && payload.len() <= MAX_DATA_BYTES => {
            Ok(Frame::Data(payload))
        }
        [1] => Ok(Frame::Fin),
        [2, a, b, c, d] => {
            let credit = u32::from_be_bytes([*a, *b, *c, *d]);
            if credit == 0 {
                return Err(Violation);
            }
            Ok(Frame::Credit(credit))
        }
        _ => Err(Violation),
    }
}

pub fn credit_frame(bytes: u32) -> [u8; 5] {
    let [a, b, c, d] = bytes.to_be_bytes();
    [2, a, b, c, d]
}

pub const FIN_FRAME: [u8; 1] = [1];

/// The credit ledger of one open stream, ported from the TypeScript `TcpState`.
///
/// Download (relay to client): `handed` payload bytes were handed to the carrier; the client has
/// returned `credit_applied` of them. Upload (client to relay): `received` payload bytes arrived;
/// `consumed` were released by the target write path; `credit_handed` were credited back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowState {
    pub receive_window: u32,
    pub send_window: u32,
    pub local_fin: bool,
    pub remote_fin: bool,
    pub handed: u64,
    pub credit_applied: u64,
    pub received: u64,
    pub consumed: u64,
    pub credit_handed: u64,
}

impl FlowState {
    pub fn new(receive_window: u32, send_window: u32) -> FlowState {
        FlowState {
            receive_window,
            send_window,
            local_fin: false,
            remote_fin: false,
            handed: 0,
            credit_applied: 0,
            received: 0,
            consumed: 0,
            credit_handed: 0,
        }
    }

    /// Credit the client has granted and the relay has not used.
    pub fn send_credit(&self) -> u64 {
        u64::from(self.send_window) - (self.handed - self.credit_applied)
    }

    /// Bytes the client may still send.
    pub fn receive_credit(&self) -> u64 {
        u64::from(self.receive_window) - (self.received - self.credit_handed)
    }

    /// Upload bytes received and not yet released by the target write path.
    pub fn queued(&self) -> u64 {
        self.received - self.consumed
    }

    pub fn pending_credit(&self) -> u64 {
        self.consumed - self.credit_handed
    }

    /// Credit to send now: a quarter window of consumed bytes, or every consumed byte once the
    /// client's FIN has arrived and all bytes before it are consumed (the peer-FIN flush).
    pub fn due_credit(&self) -> u32 {
        let pending = self.pending_credit();
        let threshold = u64::from(self.receive_window).div_ceil(4);
        let flush = self.remote_fin && self.queued() == 0;
        if pending == 0 || (pending < threshold && !flush) {
            return 0;
        }
        // At most one window is ever pending.
        pending as u32
    }

    pub fn receive_data(&mut self, bytes: usize) -> Result<(), Violation> {
        let bytes = bytes as u64;
        if self.remote_fin || bytes == 0 || bytes > self.receive_credit() {
            return Err(Violation);
        }
        self.received += bytes;
        Ok(())
    }

    pub fn receive_fin(&mut self) -> Result<(), Violation> {
        if self.remote_fin {
            return Err(Violation);
        }
        self.remote_fin = true;
        Ok(())
    }

    pub fn apply_credit(&mut self, bytes: u32) -> Result<(), Violation> {
        let bytes = u64::from(bytes);
        if bytes == 0 || bytes > self.handed - self.credit_applied {
            return Err(Violation);
        }
        self.credit_applied += bytes;
        Ok(())
    }

    pub fn hand_data(&mut self, bytes: usize) {
        debug_assert!(!self.local_fin && bytes as u64 <= self.send_credit());
        self.handed += bytes as u64;
    }

    pub fn hand_credit(&mut self, bytes: u32) {
        debug_assert!(u64::from(bytes) <= self.pending_credit());
        self.credit_handed += u64::from(bytes);
    }

    pub fn consume(&mut self, bytes: usize) {
        debug_assert!(bytes as u64 <= self.queued());
        self.consumed += bytes as u64;
    }

    /// Both FINs, all download data credited, all upload data consumed and credited.
    pub fn drained(&self) -> bool {
        self.local_fin
            && self.remote_fin
            && self.handed == self.credit_applied
            && self.received == self.consumed
            && self.pending_credit() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn frames_decode_and_reject() {
        assert_eq!(parse_frame(&[0, 1, 2]), Ok(Frame::Data(&[1, 2])));
        assert_eq!(parse_frame(&[1]), Ok(Frame::Fin));
        assert_eq!(parse_frame(&credit_frame(65536)), Ok(Frame::Credit(65536)));
        let largest = vec![0; MAX_DATA_BYTES + 1];
        assert!(parse_frame(&largest).is_ok());
        let oversized = vec![0; MAX_DATA_BYTES + 2];
        assert_eq!(parse_frame(&oversized), Err(Violation));
        for bad in [&[][..], &[0], &[1, 0], &[2, 0, 0, 0, 0], &[2, 0, 1], &[9]] {
            assert_eq!(parse_frame(bad), Err(Violation), "{bad:?}");
        }
    }

    #[test]
    fn open_headers_follow_javascript_values() {
        let header = r#"{"v":1.0,"token":"t","host":"db.example","port":5432.0,"window":16384}"#;
        assert_eq!(
            parse_open(header, MAX_OPEN_BYTES),
            Ok(OpenHeader {
                token: "t".into(),
                host: "db.example".into(),
                port: Some(5432),
                window: 16384,
                names: Vec::new(),
            })
        );
        let pinned = r#"{"v":1,"token":"t","host":"8.8.8.8","port":443,"window":16384,"names":["a.example","b.example"]}"#;
        assert_eq!(
            parse_open(pinned, MAX_OPEN_BYTES).unwrap().names,
            vec!["a.example".to_owned(), "b.example".to_owned()]
        );
        let fractional = r#"{"v":1,"token":"t","host":"h","port":1.5,"window":16384}"#;
        assert_eq!(parse_open(fractional, MAX_OPEN_BYTES).unwrap().port, None);
        for bad in [
            r#"{"v":1,"token":"t","host":"h","port":"1","window":16384}"#,
            r#"{"v":1,"token":1,"host":"h","port":1,"window":16384}"#,
            r#"{"v":1,"token":"t","host":"h","port":1,"window":16384.5}"#,
            r#"{"v":"1","token":"t","host":"h","port":1,"window":16384}"#,
            r#"{"v":1,"token":"t","host":"h","port":1,"window":16384,"names":"a.example"}"#,
            r#"{"v":1,"token":"t","host":"h","port":1,"window":16384,"names":[1]}"#,
            r#"{"v":1,"token":"t","host":"h","port":1,"window":16384,"names":null}"#,
            r#"{"v":1,"token":"t","host":"h","port":1,"window":16384,"names":["a","b","c"]}"#,
            r#"{"v":1,"token":"t","host":"h","port":1,"window":16384,"names":[]}"#,
            r#"{"v":1,"token":"t","host":"8.8.8.8","port":1,"window":16384,"names":[]}"#,
            "[]",
            "null",
        ] {
            assert_eq!(parse_open(bad, MAX_OPEN_BYTES), Err(Malformed), "{bad}");
        }
        assert_eq!(parse_open(header, 16), Err(Malformed));
    }

    #[test]
    fn replies_name_the_selected_peer() {
        let v6: std::net::SocketAddr = "[2001:db8::1]:443".parse().unwrap();
        let value: Value = serde_json::from_str(&open_reply(v6, 65536)).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "v": 1, "ok": true, "window": 65536,
                "remote": { "address": "2001:db8::1", "port": 443, "family": "IPv6" }
            })
        );
    }

    #[test]
    fn credit_coalesces_and_flushes_on_peer_fin() {
        let mut state = FlowState::new(16384, 16384);
        state.receive_data(100).unwrap();
        state.consume(100);
        assert_eq!(state.due_credit(), 0);
        state.receive_fin().unwrap();
        assert_eq!(state.due_credit(), 100);
        state.hand_credit(100);
        assert_eq!(state.due_credit(), 0);
        assert_eq!(state.receive_data(1), Err(Violation));
        assert_eq!(state.receive_fin(), Err(Violation));
    }

    #[test]
    fn credit_never_exceeds_what_was_handed() {
        let mut state = FlowState::new(16384, 16384);
        assert_eq!(state.apply_credit(1), Err(Violation));
        state.hand_data(10);
        assert_eq!(state.apply_credit(11), Err(Violation));
        state.apply_credit(10).unwrap();
        assert_eq!(state.send_credit(), 16384);
    }

    proptest! {
        /// Any message either decodes to a frame within protocol bounds or is a violation; the
        /// decoder never panics.
        #[test]
        fn arbitrary_messages_decode_or_violate(message in proptest::collection::vec(any::<u8>(), 0..80)) {
            match parse_frame(&message) {
                Ok(Frame::Data(payload)) => prop_assert!(!payload.is_empty() && message[0] == 0),
                Ok(Frame::Fin) => prop_assert_eq!(message.as_slice(), &[1u8][..]),
                Ok(Frame::Credit(credit)) => prop_assert!(credit > 0 && message.len() == 5),
                Err(Violation) => {}
            }
        }

        /// The receive ledger never admits more than the advertised window outstanding.
        #[test]
        fn receive_window_holds(steps in proptest::collection::vec((1usize..70_000, any::<bool>()), 1..60)) {
            let mut state = FlowState::new(65536, 65536);
            for (bytes, consume) in steps {
                if state.receive_data(bytes).is_ok() && consume {
                    let queued = state.queued() as usize;
                    state.consume(queued);
                    let due = state.due_credit();
                    if due > 0 {
                        state.hand_credit(due);
                    }
                }
                prop_assert!(state.received - state.credit_handed <= 65536);
            }
        }
    }
}
