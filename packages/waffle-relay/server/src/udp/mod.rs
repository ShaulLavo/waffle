//! `GET /v1/udp` (ADR 008): UDP over one WebSocket per guest UDP socket.
//!
//! The upgrade shares the TCP route's Origin check, lease and global stream slot. The first message
//! is the open, `{ v: 1, token, family }`, within `headerTimeoutMs`. The token must verify, the
//! subject must be admitted (one attempt and one concurrent slot), and the token must carry a
//! non-empty `udp` claim: a TCP-only token is refused with `relay-auth`. The relay then binds one
//! unconnected socket for the association and replies `{ v: 1, ok: true }`.
//!
//! [`association`] runs the datagrams; [`wire`] is the frame codec and [`leases`] the peer leases.
//! Each association logs `open` once its reply is handed over and one `close` with its tally.

pub mod association;
pub mod leases;
pub mod wire;

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures_util::SinkExt;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use crate::admission::{StreamAdmission, SubjectAdmission};
use crate::error::TcpErrorCode;
use crate::issuer::unix_seconds;
use crate::log::{Carrier as LogCarrier, Event, Logger};
use crate::protocol::DRAIN;
use crate::server::Relay;
use crate::stream::{End, Outcome, Record};
use crate::token;
use crate::websocket::{self, Io, OPEN_REFUSED};

pub use association::{ASSOCIATION_BYTES, Tally, TallySnapshot};
pub use wire::{MAX_MESSAGE_BYTES, UDP_PATH};

/// The server's UDP totals for diagnostics: live associations and the summed tally.
#[derive(Debug, Default)]
pub struct Totals {
    associations: AtomicU64,
    pub tally: Tally,
}

impl Totals {
    pub fn snapshot(&self) -> serde_json::Value {
        let mut value = serde_json::to_value(self.tally.snapshot()).expect("a tally serializes");
        value["associations"] = self.associations.load(Ordering::Relaxed).into();
        value
    }
}

/// One live association in [`Totals`].
struct Live<'a>(&'a Totals);

impl<'a> Live<'a> {
    fn new(totals: &'a Totals) -> Live<'a> {
        totals.associations.fetch_add(1, Ordering::Relaxed);
        Live(totals)
    }
}

impl Drop for Live<'_> {
    fn drop(&mut self) {
        self.0.associations.fetch_sub(1, Ordering::Relaxed);
    }
}

/// An association's WebSocket and what it holds. Fields drop in declaration order, so the socket
/// is gone before the admissions are released, however the task ends.
struct Held<S: Io> {
    ws: WebSocketStream<S>,
    record: Record,
    admission: Option<SubjectAdmission>,
}

/// Runs one association from its open to its close, logging exactly once at the end.
pub(crate) async fn serve<S: Io + Send>(
    ws: WebSocketStream<S>,
    relay: &Relay,
    logger: &Logger,
    reservation: StreamAdmission,
    id: u64,
) {
    let record = Record::new(id, LogCarrier::WebSocket, reservation);
    let mut held = Held {
        ws,
        record,
        admission: None,
    };
    match open(&mut held, relay).await {
        Ok(opened) => run(&mut held, relay, logger, opened).await,
        Err(Outcome::Refused(code)) => {
            logger.emit(held.record.denied(code));
            websocket::refuse(&mut held.ws, code, CloseCode::Library(OPEN_REFUSED)).await;
        }
        Err(Outcome::Ended(end)) => {
            websocket::finish_with(&mut held.ws, end, association::close_code(end)).await;
            logger.emit(Event::Close(
                held.record.event(Some(end.reason()), reset_code(end)),
            ));
        }
    }
}

/// An open the relay accepted, before its reply.
struct Opened {
    session: association::Session,
    socket: tokio::net::UdpSocket,
}

/// Reads and checks the open: token, subject admission, then the `udp` claim, then the socket.
async fn open<S: Io>(held: &mut Held<S>, relay: &Relay) -> Result<Opened, Outcome> {
    let text = websocket::read_open_text(&mut held.ws, relay).await?;
    let maximum = relay.policy.limits.max_open_bytes as usize;
    let header =
        wire::parse_open(&text, maximum).map_err(|_| Outcome::Refused(TcpErrorCode::Protocol))?;
    let now = unix_seconds();
    let claims = token::verify(&relay.policy.key, &header.token, now)
        .map_err(|_| Outcome::Refused(TcpErrorCode::RelayAuth))?;
    let subject = token::subject(&claims, &header.token);
    held.record.sub = Some(subject.clone());
    let admission = relay
        .admissions
        .subject(&subject, relay.monotonic_ms())
        .map_err(|_| Outcome::Refused(TcpErrorCode::Limit))?;
    held.admission = Some(admission);
    // An absent `udp` claim grants no UDP, and an empty one grants nothing.
    if claims.udp.as_ref().is_none_or(Vec::is_empty) {
        return Err(Outcome::Refused(TcpErrorCode::RelayAuth));
    }
    let socket =
        association::bind(header.family).map_err(|_| Outcome::Refused(TcpErrorCode::Limit))?;
    let lifetime = Duration::from_secs(claims.exp.saturating_sub(now).max(0) as u64);
    let session = association::Session {
        subject,
        claims,
        token_expires: tokio::time::Instant::now() + lifetime,
        family: header.family,
    };
    Ok(Opened { session, socket })
}

async fn run<S: Io + Send>(held: &mut Held<S>, relay: &Relay, logger: &Logger, opened: Opened) {
    let handed = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => Err(crate::stream::SHUTDOWN),
        sent = tokio::time::timeout(DRAIN, held.ws.send(Message::text(wire::open_reply()))) => {
            sent.ok().and_then(Result::ok).ok_or(End::Lost)
        }
    };
    if let Err(end) = handed {
        websocket::finish_with(&mut held.ws, end, association::close_code(end)).await;
        logger.emit(Event::Close(
            held.record.event(Some(end.reason()), reset_code(end)),
        ));
        return;
    }
    logger.emit(Event::Open(held.record.event(None, None)));
    let _live = Live::new(&relay.udp);
    let tally = Tally::default();
    let now_ms = || relay.monotonic_ms();
    let cx = association::Context {
        policy: &relay.policy,
        admissions: &relay.admissions,
        resolver: &relay.resolver,
        now_ms: &now_ms,
        shutdown: &relay.shutdown,
    };
    let tallies = association::Tallies {
        local: &tally,
        total: &relay.udp.tally,
    };
    let ws = &mut held.ws;
    let (end, _) = association::run(&mut *ws, &cx, &opened.session, &opened.socket, tallies).await;
    drop(opened);
    websocket::finish_with(ws, end, association::close_code(end)).await;
    let snapshot = tally.snapshot();
    held.record.sent = snapshot.sent_bytes;
    held.record.received = snapshot.received_bytes;
    let mut event = held.record.event(Some(end.reason()), reset_code(end));
    event.udp = Some(snapshot);
    logger.emit(Event::Close(event));
}

/// The relay code a close carries: 4001 through 4004 less 4000.
fn reset_code(end: End) -> Option<u16> {
    match end {
        End::Reset(code, _) => Some(code),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::destination::Target;
    use crate::policy::{DestinationEntry, Limits, Policy};
    use crate::token::TokenKey;
    use crate::websocket::Route;
    use futures_util::StreamExt;
    use serde_json::{Value, json};
    use tokio_tungstenite::tungstenite::protocol::Role;

    const SECRET: [u8; 32] = [4; 32];

    fn relay() -> Relay {
        let entry = DestinationEntry {
            target: Target {
                host: "8.8.8.8".into(),
                port: 53,
            },
            connect: None,
            allow_mail: false,
            udp: true,
        };
        let policy = Policy::new(&SECRET, vec![entry], None, Limits::default(), Vec::new());
        Relay::for_tests(policy.unwrap())
    }

    fn token(claims: Value) -> String {
        let mut claims = claims;
        claims["exp"] = (unix_seconds() + 600).into();
        token::mint(&TokenKey::new(&SECRET).unwrap(), &claims, unix_seconds()).unwrap()
    }

    /// Opens an association with `open` as the first message and returns the reply and the close
    /// code the relay sent.
    async fn opened(relay: &Relay, open: String) -> (Value, Option<CloseCode>) {
        let (client, server) = tokio::io::duplex(1 << 16);
        let config = websocket::config(Route::Udp);
        let server = WebSocketStream::from_raw_socket(server, Role::Server, Some(config)).await;
        let mut client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let (logger, _writer) = Logger::start(tokio::io::sink());
        let reservation = relay.admissions.reserve().unwrap();
        let serving = serve(server, relay, &logger, reservation, 1);
        let talking = async {
            client.send(Message::text(open)).await.unwrap();
            let reply: Value = match client.next().await {
                Some(Ok(Message::Text(text))) => serde_json::from_str(&text).unwrap(),
                other => panic!("no reply: {other:?}"),
            };
            if reply["ok"] == true {
                client.close(None).await.unwrap();
            }
            let mut code = None;
            while let Some(Ok(message)) = client.next().await {
                if let Message::Close(Some(frame)) = message {
                    code = Some(frame.code);
                }
            }
            (reply, code)
        };
        let ((), outcome) = tokio::join!(serving, talking);
        outcome
    }

    fn open_text(token: &str, family: u8) -> String {
        json!({ "v": 1, "token": token, "family": family }).to_string()
    }

    #[tokio::test]
    async fn a_udp_claim_opens_an_association() {
        let relay = relay();
        let granted = token(json!({ "sub": "u", "udp": [{ "host": "8.8.8.8", "port": 53 }] }));
        let (reply, _) = opened(&relay, open_text(&granted, wire::FAMILY_V6)).await;
        assert_eq!(reply, json!({ "v": 1, "ok": true }));
        // The association released its slots and its live count.
        assert_eq!(relay.admissions.counts().active, 0);
        assert_eq!(relay.udp.snapshot()["associations"], 0);
    }

    #[tokio::test]
    async fn a_tcp_only_token_is_refused() {
        let relay = relay();
        let refused = json!({ "v": 1, "ok": false, "code": "relay-auth" });
        let tcp_only = token(json!({ "sub": "u", "dst": [{ "host": "8.8.8.8", "port": 53 }] }));
        let empty = token(json!({ "sub": "u", "udp": [] }));
        let no_scope = token(json!({ "sub": "u" }));
        for token in [tcp_only, empty, no_scope] {
            let (reply, code) = opened(&relay, open_text(&token, wire::FAMILY_V4)).await;
            assert_eq!(reply, refused);
            assert_eq!(code, Some(CloseCode::Library(OPEN_REFUSED)));
        }
        let (reply, _) = opened(&relay, open_text("v1.bad.token", wire::FAMILY_V4)).await;
        assert_eq!(reply, refused);
        assert_eq!(relay.admissions.counts().active, 0);
    }

    #[tokio::test]
    async fn a_malformed_open_is_a_protocol_refusal() {
        let relay = relay();
        let granted = token(json!({ "sub": "u", "udp": [{ "host": "8.8.8.8", "port": 53 }] }));
        let (reply, _) = opened(&relay, open_text(&granted, 5)).await;
        assert_eq!(reply, json!({ "v": 1, "ok": false, "code": "protocol" }));
    }
}
