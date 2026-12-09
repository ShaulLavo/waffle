//! Every `/v1/dns` reply is rebuilt from parts the relay checked (ADR 008): the header, the
//! client's question, and an Answer section holding only supported records for the question name
//! and its validated CNAME chain. Authority and Additional are never copied, and OPT is regenerated.

use hickory_resolver::proto::op::{Edns, Message, OpCode, ResponseCode};
use hickory_resolver::proto::rr::rdata::opt::EdnsOption;
use hickory_resolver::proto::rr::{DNSClass, Name, RData, Record, RecordType};

use crate::address::is_public;
use crate::resolver::MAX_CHAIN;

/// The record types a reply can carry. A question of another type gets NOTIMP.
pub const SUPPORTED_TYPES: [RecordType; 8] = [
    RecordType::A,
    RecordType::AAAA,
    RecordType::CNAME,
    RecordType::TXT,
    RecordType::MX,
    RecordType::SRV,
    RecordType::PTR,
    RecordType::CAA,
];
/// The EDNS option code of an Extended DNS Error (RFC 8914).
const EDE_OPTION: u16 = 15;
/// The UDP payload size the regenerated OPT advertises (the 2020 DNS flag day value).
const REPLY_PAYLOAD: u16 = 1232;

/// The RFC 8914 info codes the relay sends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Extended {
    /// 15: an answer for a name without an override held a non-global address.
    Blocked,
    /// 18: the name is outside operator ∩ token DNS scope.
    Prohibited,
}

impl Extended {
    fn info_code(self) -> u16 {
        match self {
            Extended::Blocked => 15,
            Extended::Prohibited => 18,
        }
    }
}

/// What the relay answers: a response code, the kept Answer records, and an optional EDE.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub code: ResponseCode,
    pub answers: Vec<Record>,
    pub extended: Option<Extended>,
}

impl Outcome {
    /// NXDOMAIN with an Extended DNS Error and no records.
    pub fn refused(extended: Extended) -> Outcome {
        Outcome {
            code: ResponseCode::NXDomain,
            answers: Vec::new(),
            extended: Some(extended),
        }
    }

    /// `code` with no records.
    pub fn empty(code: ResponseCode) -> Outcome {
        Outcome {
            code,
            answers: Vec::new(),
            extended: None,
        }
    }
}

/// Keeps the records that answer `question`: each CNAME link from the question name, up to
/// [`MAX_CHAIN`] hops, then the supported class-IN records owned by the chain's last name.
pub fn on_chain(question: &Name, answers: Vec<Record>) -> Vec<Record> {
    let (links, end) = chain(question, &answers);
    answers
        .into_iter()
        .filter(|record| record.dns_class == DNSClass::IN && kept(record, &links, &end))
        .collect()
}

/// Whether any kept A or AAAA record holds a non-global address.
pub fn rebinds(answers: &[Record]) -> bool {
    answers
        .iter()
        .filter_map(|record| record.data.ip_addr())
        .any(|address| !is_public(address))
}

/// Encodes the reply to `request`. The question is the client's own, and OPT is present only when
/// the request carried one.
pub fn encode(request: &Message, outcome: Outcome) -> Vec<u8> {
    let extended = outcome.extended;
    build(request, outcome)
        .to_vec()
        .unwrap_or_else(|_| failed(request, extended))
}

/// The same reply without records, for an Answer section that does not encode.
fn failed(request: &Message, extended: Option<Extended>) -> Vec<u8> {
    let outcome = Outcome {
        extended,
        ..Outcome::empty(ResponseCode::ServFail)
    };
    build(request, outcome)
        .to_vec()
        .expect("a reply without records encodes")
}

fn build(request: &Message, outcome: Outcome) -> Message {
    let mut reply = Message::response(request.metadata.id, OpCode::Query);
    reply.metadata.recursion_desired = request.metadata.recursion_desired;
    reply.metadata.recursion_available = true;
    reply.metadata.response_code = outcome.code;
    reply.add_queries(request.queries.iter().cloned());
    reply.add_answers(outcome.answers);
    if request.edns.is_some() {
        reply.set_edns(opt(outcome.extended));
    }
    reply
}

fn opt(extended: Option<Extended>) -> Edns {
    let mut edns = Edns::new();
    edns.set_max_payload(REPLY_PAYLOAD);
    if let Some(extended) = extended {
        let info = extended.info_code().to_be_bytes().to_vec();
        edns.options_mut()
            .insert(EdnsOption::Unknown(EDE_OPTION, info));
    }
    edns
}

/// The CNAME links from `question`, and the name the chain ends at.
fn chain(question: &Name, answers: &[Record]) -> (Vec<(Name, Name)>, Name) {
    let mut links = Vec::new();
    let mut name = question.clone();
    for _ in 0..MAX_CHAIN {
        let Some(target) = answers.iter().find_map(|record| alias(record, &name)) else {
            break;
        };
        links.push((name, target.clone()));
        name = target.clone();
    }
    (links, name)
}

fn alias<'a>(record: &'a Record, owner: &Name) -> Option<&'a Name> {
    match &record.data {
        RData::CNAME(target) if &record.name == owner => Some(&target.0),
        _ => None,
    }
}

fn kept(record: &Record, links: &[(Name, Name)], end: &Name) -> bool {
    if let RData::CNAME(target) = &record.data {
        return links
            .iter()
            .any(|(owner, next)| owner == &record.name && next == &target.0);
    }
    SUPPORTED_TYPES.contains(&record.record_type()) && &record.name == end
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::proto::op::Query;
    use hickory_resolver::proto::rr::rdata::{A, AAAA, CNAME, NS, TXT};

    fn name(text: &str) -> Name {
        Name::from_ascii(text).unwrap()
    }

    fn record(owner: &str, data: RData) -> Record {
        Record::from_rdata(name(owner), 60, data)
    }

    fn a(owner: &str, address: &str) -> Record {
        record(owner, RData::A(A(address.parse().unwrap())))
    }

    fn cname(owner: &str, target: &str) -> Record {
        record(owner, RData::CNAME(CNAME(name(target))))
    }

    #[test]
    fn only_the_question_and_its_chain_are_kept() {
        let answers = vec![
            cname("www.example.", "edge.example."),
            cname("edge.example.", "host.cdn.example."),
            a("host.cdn.example.", "8.8.8.8"),
            // Off the chain: another owner, a second alias of a chain name's sibling.
            a("other.example.", "8.8.4.4"),
            cname("other.example.", "host.cdn.example."),
            // On a chain name that is not the end: not an answer for the question.
            a("edge.example.", "1.1.1.1"),
            // Unsupported type at the end of the chain.
            record("host.cdn.example.", RData::NS(NS(name("ns.example.")))),
        ];
        let kept = on_chain(&name("WWW.example."), answers.clone());
        assert_eq!(kept, answers[..3].to_vec());
    }

    #[test]
    fn a_chain_stops_after_eight_hops() {
        let hops: Vec<Record> = (0..10)
            .map(|hop| {
                cname(
                    &format!("h{hop}.example."),
                    &format!("h{}.example.", hop + 1),
                )
            })
            .chain([a("h10.example.", "8.8.8.8"), a("h8.example.", "8.8.4.4")])
            .collect();
        let kept = on_chain(&name("h0.example."), hops.clone());
        let mut expected = hops[..8].to_vec();
        expected.push(hops[11].clone());
        assert_eq!(kept, expected);
    }

    #[test]
    fn supported_types_survive_and_private_addresses_rebind() {
        let text = record(
            "t.example.",
            RData::TXT(TXT::try_new([b"v".to_vec()].into_iter()).unwrap()),
        );
        assert_eq!(
            on_chain(&name("t.example."), vec![text.clone()]),
            vec![text]
        );
        assert!(!rebinds(&[a("a.example.", "8.8.8.8")]));
        for private in ["10.0.0.1", "127.0.0.1", "169.254.169.254"] {
            assert!(rebinds(&[a("a.example.", private)]), "{private}");
        }
        let mapped = record(
            "a.example.",
            RData::AAAA(AAAA("::ffff:8.8.8.8".parse().unwrap())),
        );
        assert!(rebinds(&[mapped]));
    }

    fn request(edns: bool) -> Message {
        let mut request = Message::query();
        request.metadata.id = 77;
        request.metadata.recursion_desired = true;
        request.add_query(Query::query(name("Db.Example."), RecordType::A));
        if edns {
            request.set_edns(Edns::new());
        }
        request
    }

    #[test]
    fn replies_are_rebuilt_with_a_regenerated_opt() {
        let refused = Message::from_vec(&encode(
            &request(true),
            Outcome::refused(Extended::Prohibited),
        ))
        .unwrap();
        assert_eq!(refused.metadata.id, 77);
        assert_eq!(refused.metadata.response_code, ResponseCode::NXDomain);
        assert!(refused.metadata.recursion_desired && refused.metadata.recursion_available);
        assert_eq!(refused.queries, request(true).queries);
        assert!(refused.answers.is_empty() && refused.authorities.is_empty());
        let edns = refused.edns.unwrap();
        assert_eq!(edns.max_payload(), REPLY_PAYLOAD);
        let ede = edns.option(EDE_OPTION.into()).unwrap();
        assert_eq!(*ede, EdnsOption::Unknown(EDE_OPTION, vec![0, 18]));

        let plain = Outcome {
            code: ResponseCode::NoError,
            answers: vec![a("db.example.", "8.8.8.8")],
            extended: None,
        };
        let answered = Message::from_vec(&encode(&request(false), plain)).unwrap();
        assert!(answered.edns.is_none());
        assert_eq!(answered.answers, vec![a("db.example.", "8.8.8.8")]);
    }
}
