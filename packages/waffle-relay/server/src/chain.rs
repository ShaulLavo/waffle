//! CNAME chains in an upstream Answer section. Both resolver callers follow a chain only through
//! [`follow`]: the TCP open's address lookup and the `/v1/dns` reply rebuild (ADR 008).
//!
//! A chain starts at the question name. Each name on it owns at most one CNAME record, of class IN,
//! whose target is a name not yet on the chain, for at most [`MAX_CHAIN`] hops. Any other shape (a
//! non-IN link, competing targets, a loop, a ninth hop) is invalid as a whole, and the caller fails
//! closed rather than picking one reading of it.

use hickory_resolver::proto::rr::{DNSClass, Name, RData, Record};

/// The most CNAME hops one reply may hold from the question name.
pub const MAX_CHAIN: usize = 8;

/// A validated chain: its CNAME records in order from the question name, and the name it ends at.
#[derive(Debug, PartialEq, Eq)]
pub struct Chain<'a> {
    pub links: Vec<&'a Record>,
    pub end: &'a Name,
}

/// Follows the CNAME chain from `question` through `records`, or `None` when it is invalid.
pub fn follow<'a>(question: &'a Name, records: &'a [Record]) -> Option<Chain<'a>> {
    let mut links: Vec<&Record> = Vec::new();
    let mut visited = vec![question];
    let mut name = question;
    loop {
        let mut owned = records.iter().filter_map(|record| alias(record, name));
        let Some((link, target)) = owned.next() else {
            return Some(Chain { links, end: name });
        };
        let valid = link.dns_class == DNSClass::IN
            && owned.next().is_none()
            && !visited.contains(&target)
            && links.len() < MAX_CHAIN;
        if !valid {
            return None;
        }
        links.push(link);
        visited.push(target);
        name = target;
    }
}

fn alias<'a>(record: &'a Record, owner: &Name) -> Option<(&'a Record, &'a Name)> {
    match &record.data {
        RData::CNAME(target) if &record.name == owner => Some((record, &target.0)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::proto::rr::rdata::{A, CNAME};

    fn name(text: &str) -> Name {
        Name::from_ascii(text).unwrap()
    }

    fn cname(owner: &str, target: &str) -> Record {
        Record::from_rdata(name(owner), 60, RData::CNAME(CNAME(name(target))))
    }

    fn hops(count: usize) -> Vec<Record> {
        (0..count)
            .map(|hop| {
                cname(
                    &format!("h{hop}.example."),
                    &format!("h{}.example.", hop + 1),
                )
            })
            .collect()
    }

    #[test]
    fn a_chain_ends_at_the_first_name_without_a_cname() {
        let question = name("WWW.example.");
        let records = vec![
            cname("www.example.", "edge.example."),
            cname("edge.example.", "host.cdn.example."),
            cname("other.example.", "host.cdn.example."),
            Record::from_rdata(name("host.cdn.example."), 60, RData::A(A::new(8, 8, 8, 8))),
        ];
        let chain = follow(&question, &records).unwrap();
        assert_eq!(chain.links, vec![&records[0], &records[1]]);
        assert_eq!(chain.end, &name("host.cdn.example."));
        assert_eq!(follow(&question, &[]).unwrap().end, &question);
    }

    #[test]
    fn eight_hops_are_valid_and_a_ninth_is_not() {
        let eight = hops(8);
        let chain = follow(&eight[0].name, &eight).unwrap();
        assert_eq!(chain.links.len(), MAX_CHAIN);
        assert_eq!(chain.end, &name("h8.example."));
        let nine = hops(9);
        assert_eq!(follow(&nine[0].name, &nine), None);
    }

    #[test]
    fn loops_competing_targets_and_non_in_links_are_invalid() {
        let question = name("a.example.");
        let cycle = vec![
            cname("a.example.", "b.example."),
            cname("b.example.", "a.example."),
        ];
        let self_loop = vec![cname("a.example.", "a.example.")];
        let competing = vec![
            cname("a.example.", "b.example."),
            cname("a.example.", "c.example."),
        ];
        let mut chaos = cname("b.example.", "c.example.");
        chaos.dns_class = DNSClass::CH;
        let non_in = vec![cname("a.example.", "b.example."), chaos];
        for invalid in [cycle, self_loop, competing, non_in] {
            assert_eq!(follow(&question, &invalid), None, "{invalid:?}");
        }
    }
}
