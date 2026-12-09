//! `POST /v1/dns` (ADR 008): one DNS question per request, answered only inside operator ∩ token
//! DNS scope.
//!
//! The route shares the issuer's Origin, CORS, preflight and bounded-body path. The request carries
//! a bearer relay token and one `application/dns-message` of at most [`MAX_MESSAGE_BYTES`]: a query
//! (QR 0, opcode QUERY) with exactly one class-IN question and no other records except OPT, and no
//! bytes after it.
//! Anything else is HTTP 400 (`protocol`), a larger body 413 and another content type 415.
//!
//! Every request is one attempt against the subject's per-minute rate and holds one of its
//! concurrent admissions until the reply. Then:
//!
//! - A name outside scope gets NXDOMAIN with EDE 18 (Prohibited), with no upstream query.
//! - A question type the relay does not carry gets NOTIMP, with no upstream query.
//! - Otherwise [`SystemResolver::exchange`](crate::resolver::SystemResolver::exchange) asks the
//!   relay's resolver within the open budget (`connectTimeoutMs`). A failure or timeout is SERVFAIL.
//! - The reply is rebuilt ([`reply`]) along the validated CNAME chain ([`crate::chain`]). An invalid
//!   chain is SERVFAIL. For a name without an operator override, a non-global A or AAAA answer
//!   turns it into NXDOMAIN with EDE 15 (Blocked).
//! - EDE 15 and 18 travel in the regenerated OPT, so a request without EDNS gets the bare NXDOMAIN.

pub mod reply;
pub mod scope;

use std::time::Duration;

use hickory_resolver::proto::op::{Message, MessageType, OpCode, Query, ResponseCode};
use hickory_resolver::proto::rr::DNSClass;
use hickory_resolver::proto::serialize::binary::{BinDecodable, BinDecoder};
use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{CONTENT_TYPE, HeaderMap, HeaderValue};
use hyper::{Request, Response, StatusCode};
use tokio::time::Instant;

use crate::error::TcpErrorCode;
use crate::issuer::{self, BodyError, Refused};
use crate::resolver::Exchange;
use crate::server::Relay;
use crate::token::{self, Claims};
use reply::{Extended, Outcome, SUPPORTED_TYPES};

/// The largest request message.
pub const MAX_MESSAGE_BYTES: usize = 4096;
/// The request and reply media type (RFC 8484).
pub const DNS_MESSAGE: &str = "application/dns-message";

/// Serves one request on the DNS route.
pub async fn respond(relay: &Relay, request: Request<Incoming>) -> Response<Full<Bytes>> {
    let revoked = || !relay.ready();
    issuer::with_origin(&relay.policy, request, &revoked, |request| {
        answer(relay, request)
    })
    .await
}

async fn answer(
    relay: &Relay,
    request: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, Refused> {
    let bearer = issuer::require_bearer(&request)?;
    let claims = token::verify(&relay.policy.key, &bearer, issuer::unix_seconds())
        .map_err(|_| TcpErrorCode::RelayAuth)?;
    let subject = token::subject(&claims, &bearer);
    let _admission = relay
        .admissions
        .subject(&subject, relay.monotonic_ms())
        .map_err(|_| Refused(StatusCode::TOO_MANY_REQUESTS, TcpErrorCode::Limit.as_str()))?;
    if !dns_message(request.headers()) {
        return Err(protocol(StatusCode::UNSUPPORTED_MEDIA_TYPE));
    }
    let body = issuer::read_body(request.into_body(), MAX_MESSAGE_BYTES)
        .await
        .map_err(|error| match error {
            BodyError::TooLarge => protocol(StatusCode::PAYLOAD_TOO_LARGE),
            BodyError::Unreadable => protocol(StatusCode::BAD_REQUEST),
        })?;
    let message = decode(&body).ok_or_else(|| protocol(StatusCode::BAD_REQUEST))?;
    let question = question(&message).ok_or_else(|| protocol(StatusCode::BAD_REQUEST))?;
    let outcome = resolve(relay, &claims, question).await;
    Ok(reply_response(reply::encode(&message, outcome)))
}

fn protocol(status: StatusCode) -> Refused {
    Refused(status, TcpErrorCode::Protocol.as_str())
}

/// Exactly one `Content-Type: application/dns-message`, without parameters.
fn dns_message(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(CONTENT_TYPE).iter();
    let first = values.next().and_then(|value| value.to_str().ok());
    let single = values.next().is_none();
    single && first.is_some_and(|value| value.eq_ignore_ascii_case(DNS_MESSAGE))
}

/// The message the whole body spells. Trailing bytes after it make the request malformed.
fn decode(body: &[u8]) -> Option<Message> {
    let mut decoder = BinDecoder::new(body);
    let message = Message::read(&mut decoder).ok()?;
    decoder.is_empty().then_some(message)
}

/// The one question of a well-formed query.
fn question(message: &Message) -> Option<&Query> {
    let shaped = message.metadata.message_type == MessageType::Query
        && message.metadata.op_code == OpCode::Query
        && message.answers.is_empty()
        && message.authorities.is_empty()
        && message.additionals.is_empty()
        && message.signature.is_none();
    let [query] = message.queries.as_slice() else {
        return None;
    };
    (shaped && query.query_class() == DNSClass::IN).then_some(query)
}

async fn resolve(relay: &Relay, claims: &Claims, query: &Query) -> Outcome {
    let policy = &relay.policy;
    let name =
        scope::canonical_name(query.name()).filter(|name| scope::in_scope(policy, claims, name));
    let Some(name) = name else {
        return Outcome::refused(Extended::Prohibited);
    };
    if !SUPPORTED_TYPES.contains(&query.query_type()) {
        return Outcome::empty(ResponseCode::NotImp);
    }
    let budget = Duration::from_millis(policy.limits.connect_timeout_ms.into());
    let upstream = Query::query(query.name().clone(), query.query_type());
    let exchange =
        tokio::time::timeout_at(Instant::now() + budget, relay.resolver.exchange(&upstream)).await;
    let Ok(Exchange::Answered { code, answers }) = exchange else {
        return Outcome::empty(ResponseCode::ServFail);
    };
    let Some(answers) = reply::on_chain(query.name(), &answers) else {
        return Outcome::empty(ResponseCode::ServFail);
    };
    if !scope::overridden(policy, &name) && reply::rebinds(&answers) {
        return Outcome::refused(Extended::Blocked);
    }
    Outcome {
        code,
        answers,
        extended: None,
    }
}

fn reply_response(message: Vec<u8>) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(message)));
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(DNS_MESSAGE));
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::proto::op::Edns;
    use hickory_resolver::proto::rr::rdata::A;
    use hickory_resolver::proto::rr::{Name, Record, RecordType};

    fn query(name: &str, record_type: RecordType) -> Message {
        let mut message = Message::query();
        message.add_query(Query::query(Name::from_ascii(name).unwrap(), record_type));
        message
    }

    #[test]
    fn requests_have_one_class_in_question() {
        let good = query("db.example.", RecordType::A);
        assert!(question(&good).is_some());
        let mut with_opt = good.clone();
        with_opt.set_edns(Edns::new());
        assert!(question(&with_opt).is_some());

        let mut two = good.clone();
        two.add_query(Query::query(
            Name::from_ascii("b.example.").unwrap(),
            RecordType::A,
        ));
        let mut chaos = Query::query(Name::from_ascii("version.bind.").unwrap(), RecordType::TXT);
        chaos.set_query_class(DNSClass::CH);
        let mut chaos_message = Message::query();
        chaos_message.add_query(chaos);
        let mut response = good.clone();
        response.metadata.message_type = MessageType::Response;
        let mut update = good.clone();
        update.metadata.op_code = OpCode::Update;
        let record = Record::from_rdata(
            Name::from_ascii("db.example.").unwrap(),
            60,
            hickory_resolver::proto::rr::RData::A(A::new(8, 8, 8, 8)),
        );
        let mut answered = good.clone();
        answered.add_answer(record.clone());
        let mut additional = good.clone();
        additional.add_additional(record);
        for bad in [
            Message::query(),
            two,
            chaos_message,
            response,
            update,
            answered,
            additional,
        ] {
            assert!(question(&bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn the_body_is_exactly_one_message() {
        let body = query("db.example.", RecordType::A).to_vec().unwrap();
        assert!(decode(&body).is_some());
        let mut trailing = body.clone();
        trailing.push(0);
        assert!(decode(&trailing).is_none());
        assert!(decode(&body[..body.len() - 1]).is_none());
    }

    #[test]
    fn the_content_type_is_exact() {
        let headers = |values: &[&'static str]| {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append(CONTENT_TYPE, HeaderValue::from_static(value));
            }
            headers
        };
        assert!(dns_message(&headers(&["application/dns-message"])));
        assert!(dns_message(&headers(&["Application/DNS-Message"])));
        for bad in [
            &[][..],
            &["application/json"],
            &["application/dns-message; charset=x"],
            &["application/dns-message", "application/dns-message"],
        ] {
            assert!(!dns_message(&headers(bad)), "{bad:?}");
        }
    }
}
