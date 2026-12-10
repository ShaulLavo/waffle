//! The `GET /v1/udp` wire (ADR 008, `docs/reference.md` "UDP protocol v1").
//!
//! The open is UTF-8 JSON text, `{ v: 1, token, family }` with `family` 4 or 6, answered by
//! `{ v: 1, ok: true }` or the open refusal reply TCP uses. Then each binary message is one datagram.
//! Every multi-byte integer is big-endian.
//!
//! - Outbound (client to relay): `type u8 = 0`, `port u16`, `family u8`, a 4- or 16-byte address,
//!   `nameCount u8` (at most [`MAX_PIN_NAMES`]), then per name `len u8` (1 to [`MAX_NAME_BYTES`]) and
//!   its bytes, then the payload.
//! - Inbound (relay to client): `type u8 = 0`, `family u8`, `port u16`, a 4- or 16-byte address,
//!   then the payload.
//!
//! A payload is 0 to [`MAX_PAYLOAD_BYTES`] bytes, so one message is at most
//! [`MAX_MESSAGE_BYTES`]. A datagram to or from an IPv4 peer, an IPv4-mapped one included, carries
//! at most [`MAX_IPV4_PAYLOAD_BYTES`].

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use bytes::{BufMut, Bytes, BytesMut};
use serde_json::Value;

use crate::js;
use crate::protocol::{MAX_PIN_NAMES, Malformed, Violation};

pub const UDP_PATH: &str = "/v1/udp";
/// The largest UDP payload: an IPv6 datagram's 65,535-byte length less its 8-byte header.
pub const MAX_PAYLOAD_BYTES: usize = 65_527;
/// IPv4's 65,535-byte total length also counts its 20-byte header, leaving 65,507 bytes.
pub const MAX_IPV4_PAYLOAD_BYTES: usize = 65_507;
/// The longest name in an outbound frame: one hostname without its trailing dot.
pub const MAX_NAME_BYTES: usize = 253;
/// The datagram frame type, the only one in either direction.
pub const DATAGRAM: u8 = 0;
/// The open's and the frames' family values.
pub const FAMILY_V4: u8 = 4;
pub const FAMILY_V6: u8 = 6;
const V4_BYTES: usize = 4;
const V6_BYTES: usize = 16;
/// type, port, family, the largest address, name count, then two names with their lengths.
pub const MAX_OUTBOUND_HEADER: usize =
    1 + 2 + 1 + V6_BYTES + 1 + MAX_PIN_NAMES * (1 + MAX_NAME_BYTES);
/// type, family, port and the largest address.
pub const MAX_INBOUND_HEADER: usize = 1 + 1 + 2 + V6_BYTES;
/// The route's message cap: the largest payload behind the largest outbound header, 66,056 bytes.
pub const MAX_MESSAGE_BYTES: usize = MAX_PAYLOAD_BYTES + MAX_OUTBOUND_HEADER;

/// The largest payload a datagram to or from `peer` can carry. An IPv4-mapped peer is IPv4 on the
/// wire, so it gets the IPv4 limit.
pub fn max_payload(peer: IpAddr) -> usize {
    if peer.to_canonical().is_ipv4() {
        MAX_IPV4_PAYLOAD_BYTES
    } else {
        MAX_PAYLOAD_BYTES
    }
}

/// The address family of an association. A v6 association also reaches IPv4 peers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Family {
    V4,
    V6,
}

impl Family {
    fn from_wire(value: u8) -> Option<Family> {
        match value {
            FAMILY_V4 => Some(Family::V4),
            FAMILY_V6 => Some(Family::V6),
            _ => None,
        }
    }

    /// Whether an association of this family can send to `peer`.
    pub fn reaches(self, peer: IpAddr) -> bool {
        self == Family::V6 || peer.is_ipv4()
    }
}

/// A parsed UDP open header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UdpOpen {
    pub token: String,
    pub family: Family,
}

/// Parses the first text message: at most `maximum` bytes and UTF-16 units, a JSON object with
/// `v === 1`, a string `token` and `family` 4 or 6.
pub fn parse_open(text: &str, maximum: usize) -> Result<UdpOpen, Malformed> {
    if text.len() > maximum || js::length(text) > maximum {
        return Err(Malformed);
    }
    let value: Value = serde_json::from_str(text).map_err(|_| Malformed)?;
    let object = value.as_object().ok_or(Malformed)?;
    if object.get("v").and_then(Value::as_f64) != Some(1.0) {
        return Err(Malformed);
    }
    let token = object
        .get("token")
        .and_then(Value::as_str)
        .ok_or(Malformed)?;
    let family = object
        .get("family")
        .and_then(Value::as_number)
        .and_then(js::safe_integer)
        .and_then(|family| u8::try_from(family).ok())
        .and_then(Family::from_wire)
        .ok_or(Malformed)?;
    Ok(UdpOpen {
        token: token.to_owned(),
        family,
    })
}

/// The success reply.
pub fn open_reply() -> String {
    serde_json::json!({ "v": 1, "ok": true }).to_string()
}

/// One outbound datagram. Names and payload borrow the message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outbound<'a> {
    pub peer: SocketAddr,
    pub names: Vec<&'a str>,
    pub payload: &'a [u8],
}

/// Decodes one outbound message. Anything else is a protocol violation: another type, port 0, an
/// unknown family, a short address, more than two names, an empty, overlong or non-UTF-8 name, a
/// payload over the peer's [`max_payload`], or a message over [`MAX_MESSAGE_BYTES`]. The socket
/// could never send such a payload, so it is refused before it spends rate or admission budget.
pub fn parse_outbound(message: &[u8]) -> Result<Outbound<'_>, Violation> {
    if message.len() > MAX_MESSAGE_BYTES {
        return Err(Violation);
    }
    let mut reader = Reader(message);
    if reader.u8()? != DATAGRAM {
        return Err(Violation);
    }
    let port = reader.u16()?;
    let family = Family::from_wire(reader.u8()?).ok_or(Violation)?;
    let address = reader.address(family)?;
    if port == 0 {
        return Err(Violation);
    }
    let count = usize::from(reader.u8()?);
    if count > MAX_PIN_NAMES {
        return Err(Violation);
    }
    let names = (0..count)
        .map(|_| reader.name())
        .collect::<Result<Vec<_>, _>>()?;
    let payload = reader.0;
    if payload.len() > max_payload(address) {
        return Err(Violation);
    }
    Ok(Outbound {
        peer: SocketAddr::new(address, port),
        names,
        payload,
    })
}

/// The buffer [`inbound`] allocates for a payload of `length` bytes.
pub const fn inbound_capacity(length: usize) -> usize {
    MAX_INBOUND_HEADER + length
}

/// Encodes one inbound datagram from `from`. An IPv4-mapped source is reported as IPv4.
pub fn inbound(from: SocketAddr, payload: &[u8]) -> Bytes {
    let address = from.ip().to_canonical();
    let mut frame = BytesMut::with_capacity(inbound_capacity(payload.len()));
    frame.put_u8(DATAGRAM);
    match address {
        IpAddr::V4(v4) => {
            frame.put_u8(FAMILY_V4);
            frame.put_u16(from.port());
            frame.put_slice(&v4.octets());
        }
        IpAddr::V6(v6) => {
            frame.put_u8(FAMILY_V6);
            frame.put_u16(from.port());
            frame.put_slice(&v6.octets());
        }
    }
    frame.put_slice(payload);
    frame.freeze()
}

/// The unread rest of a message.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, length: usize) -> Result<&'a [u8], Violation> {
        if self.0.len() < length {
            return Err(Violation);
        }
        let (head, rest) = self.0.split_at(length);
        self.0 = rest;
        Ok(head)
    }

    fn u8(&mut self) -> Result<u8, Violation> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, Violation> {
        let bytes = self.take(2)?;
        Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
    }

    fn address(&mut self, family: Family) -> Result<IpAddr, Violation> {
        match family {
            Family::V4 => {
                let octets: [u8; V4_BYTES] =
                    self.take(V4_BYTES)?.try_into().map_err(|_| Violation)?;
                Ok(IpAddr::V4(Ipv4Addr::from(octets)))
            }
            Family::V6 => {
                let octets: [u8; V6_BYTES] =
                    self.take(V6_BYTES)?.try_into().map_err(|_| Violation)?;
                Ok(IpAddr::V6(Ipv6Addr::from(octets)))
            }
        }
    }

    fn name(&mut self) -> Result<&'a str, Violation> {
        let length = usize::from(self.u8()?);
        if length == 0 || length > MAX_NAME_BYTES {
            return Err(Violation);
        }
        std::str::from_utf8(self.take(length)?).map_err(|_| Violation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An outbound message, built field by field.
    fn outbound(port: u16, family: u8, address: &[u8], names: &[&str], payload: &[u8]) -> Vec<u8> {
        let mut message = vec![DATAGRAM];
        message.extend_from_slice(&port.to_be_bytes());
        message.push(family);
        message.extend_from_slice(address);
        message.push(names.len() as u8);
        for name in names {
            message.push(name.len() as u8);
            message.extend_from_slice(name.as_bytes());
        }
        message.extend_from_slice(payload);
        message
    }

    #[test]
    fn the_caps_are_the_adr_figures() {
        assert_eq!(MAX_OUTBOUND_HEADER, 529);
        assert_eq!(MAX_INBOUND_HEADER, 20);
        assert_eq!(MAX_MESSAGE_BYTES, 66_056);
    }

    #[test]
    fn opens_name_a_token_and_a_family() {
        let open = parse_open(r#"{"v":1,"token":"t","family":6}"#, 8192).unwrap();
        assert_eq!(
            open,
            UdpOpen {
                token: "t".into(),
                family: Family::V6
            }
        );
        assert_eq!(
            parse_open(r#"{"v":1.0,"token":"t","family":4.0}"#, 8192)
                .unwrap()
                .family,
            Family::V4
        );
        for bad in [
            r#"{"v":1,"token":"t","family":5}"#,
            r#"{"v":1,"token":"t","family":"4"}"#,
            r#"{"v":1,"token":"t","family":4.5}"#,
            r#"{"v":1,"token":"t"}"#,
            r#"{"v":2,"token":"t","family":4}"#,
            r#"{"v":1,"token":1,"family":4}"#,
            "[]",
        ] {
            assert_eq!(parse_open(bad, 8192), Err(Malformed), "{bad}");
        }
        assert_eq!(
            parse_open(r#"{"v":1,"token":"t","family":4}"#, 16),
            Err(Malformed)
        );
        assert_eq!(open_reply(), r#"{"ok":true,"v":1}"#);
    }

    #[test]
    fn the_largest_outbound_message_decodes() {
        let longest = "a".repeat(MAX_NAME_BYTES);
        let payload = vec![7; MAX_PAYLOAD_BYTES];
        let message = outbound(53, FAMILY_V6, &[0x20; 16], &[&longest, &longest], &payload);
        assert_eq!(message.len(), MAX_MESSAGE_BYTES);
        let decoded = parse_outbound(&message).unwrap();
        assert_eq!(
            decoded.peer,
            "[2020:2020:2020:2020:2020:2020:2020:2020]:53"
                .parse()
                .unwrap()
        );
        assert_eq!(decoded.names, vec![longest.as_str(), longest.as_str()]);
        assert_eq!(decoded.payload.len(), MAX_PAYLOAD_BYTES);
        let mut over = message.clone();
        over.push(0);
        assert_eq!(parse_outbound(&over), Err(Violation));
    }

    #[test]
    fn an_ipv4_peer_carries_at_most_the_ipv4_payload() {
        let largest = vec![7; MAX_IPV4_PAYLOAD_BYTES];
        let over = vec![7; MAX_IPV4_PAYLOAD_BYTES + 1];
        let mapped = Ipv4Addr::new(8, 8, 8, 8).to_ipv6_mapped().octets();
        let v4 = outbound(53, FAMILY_V4, &[8, 8, 8, 8], &[], &largest);
        assert_eq!(
            parse_outbound(&v4).unwrap().payload.len(),
            MAX_IPV4_PAYLOAD_BYTES
        );
        let v6 = outbound(53, FAMILY_V6, &[0x20; 16], &[], &over);
        assert_eq!(
            parse_outbound(&v6).unwrap().payload.len(),
            MAX_IPV4_PAYLOAD_BYTES + 1
        );
        for bad in [
            outbound(53, FAMILY_V4, &[8, 8, 8, 8], &[], &over),
            outbound(53, FAMILY_V6, &mapped, &[], &over),
        ] {
            assert_eq!(parse_outbound(&bad), Err(Violation));
        }
    }

    #[test]
    fn an_empty_datagram_is_a_record() {
        let message = outbound(53, FAMILY_V4, &[8, 8, 8, 8], &[], &[]);
        let decoded = parse_outbound(&message).unwrap();
        assert_eq!(decoded.peer, "8.8.8.8:53".parse().unwrap());
        assert!(decoded.names.is_empty() && decoded.payload.is_empty());
    }

    #[test]
    fn malformed_outbound_messages_violate() {
        let name = "a".repeat(MAX_NAME_BYTES + 1);
        for bad in [
            vec![],
            vec![1, 0, 53, 4, 8, 8, 8, 8, 0],
            outbound(0, FAMILY_V4, &[8, 8, 8, 8], &[], b"x"),
            outbound(53, 5, &[8, 8, 8, 8], &[], b"x"),
            outbound(53, FAMILY_V6, &[8, 8, 8, 8], &[], b""),
            outbound(53, FAMILY_V4, &[8, 8, 8, 8], &["a", "b", "c"], b"x"),
            outbound(53, FAMILY_V4, &[8, 8, 8, 8], &[""], b"x"),
            outbound(53, FAMILY_V4, &[8, 8, 8, 8], &[&name], b"x"),
            vec![0, 0, 53, 4, 8, 8, 8, 8],
            vec![0, 0, 53, 4, 8, 8, 8, 8, 1, 3, b'a'],
            vec![0, 0, 53, 4, 8, 8, 8, 8, 1, 1, 0xff],
        ] {
            assert_eq!(parse_outbound(&bad), Err(Violation), "{bad:?}");
        }
    }

    #[test]
    fn inbound_frames_carry_the_canonical_source() {
        let v4 = inbound("[::ffff:8.8.4.4]:53".parse().unwrap(), b"hi");
        assert_eq!(&v4[..], &[0, 4, 0, 53, 8, 8, 4, 4, b'h', b'i']);
        let v6 = inbound("[2001:4860::8888]:443".parse().unwrap(), &[]);
        assert_eq!(v6.len(), MAX_INBOUND_HEADER);
        assert_eq!(&v6[..4], &[0, 6, 1, 187]);
        let largest = inbound(
            "[2001:4860::8888]:443".parse().unwrap(),
            &vec![1; MAX_PAYLOAD_BYTES],
        );
        assert_eq!(largest.len(), MAX_INBOUND_HEADER + MAX_PAYLOAD_BYTES);
    }
}
