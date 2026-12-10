//! Admissions and leases. Both are global across carriers: one instance serves the WebSocket and
//! WebTransport listeners.
//!
//! - [`Leases`] bound work an unauthenticated peer can create. A lease is taken before the first
//!   allocation for that work (an accepted connection) and released by dropping it.
//! - [`Admissions`] bound admitted streams: a global count, a per-subject count, a per-subject
//!   fixed one-minute attempt window, and a bounded subject table. A UDP association is one admitted
//!   stream; each new destination it admits is one more attempt ([`Admissions::attempt`]), and its
//!   datagrams share the subject's fixed one-second datagram and byte windows
//!   ([`Admissions::datagram`]).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::policy::Limits;

const MINUTE_MS: u64 = 60_000;
const SECOND_MS: u64 = 1000;

/// An admission limit was reached (`limit`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LimitReached;

#[derive(Debug)]
struct Subject {
    active: u32,
    attempts: u32,
    start: u64,
    /// Datagrams and their payload bytes sent in the one-second window from `second`.
    datagrams: u32,
    bytes: u64,
    second: u64,
}

impl Subject {
    fn new(now_ms: u64) -> Subject {
        Subject {
            active: 0,
            attempts: 0,
            start: now_ms,
            datagrams: 0,
            bytes: 0,
            second: now_ms,
        }
    }

    /// Counts one attempt in the current minute; whether it stays within `per_minute`.
    fn count_attempt(&mut self, now_ms: u64, per_minute: u32) -> bool {
        if now_ms.saturating_sub(self.start) >= MINUTE_MS {
            self.attempts = 0;
            self.start = now_ms;
        }
        self.attempts += 1;
        self.attempts <= per_minute
    }
}

#[derive(Debug, Default)]
struct State {
    active: u32,
    subjects: HashMap<String, Subject>,
}

#[derive(Clone, Debug)]
pub struct Admissions {
    state: Arc<Mutex<State>>,
    max_connections: u32,
    per_subject: u32,
    attempts_per_minute: u32,
    max_subjects: usize,
    datagrams_per_second: u32,
    bytes_per_second: u64,
}

/// One admitted stream in the global count. Dropping it releases the slot exactly once.
#[derive(Debug)]
pub struct StreamAdmission {
    state: Arc<Mutex<State>>,
}

/// One admitted stream in its subject's count.
#[derive(Debug)]
pub struct SubjectAdmission {
    state: Arc<Mutex<State>>,
    key: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct AdmissionCounts {
    pub active: u32,
    pub subjects: usize,
}

impl Admissions {
    pub fn new(limits: &Limits) -> Admissions {
        Admissions {
            state: Arc::default(),
            max_connections: limits.max_connections,
            per_subject: limits.max_connections_per_subject,
            attempts_per_minute: limits.attempts_per_minute,
            max_subjects: limits.max_subjects as usize,
            datagrams_per_second: limits.udp_datagrams_per_second,
            bytes_per_second: limits.udp_bytes_per_second.into(),
        }
    }

    pub fn reserve(&self) -> Result<StreamAdmission, LimitReached> {
        let mut state = lock(&self.state);
        if state.active >= self.max_connections {
            return Err(LimitReached);
        }
        state.active += 1;
        Ok(StreamAdmission {
            state: self.state.clone(),
        })
    }

    /// Counts one attempt for `key` at monotonic time `now_ms`, then admits it if the subject is
    /// under both its rate and its concurrency limit. A refused attempt still counts toward the
    /// minute, as it did in the TypeScript server.
    pub fn subject(&self, key: &str, now_ms: u64) -> Result<SubjectAdmission, LimitReached> {
        let mut state = lock(&self.state);
        let subject = self.entry(&mut state, key, now_ms)?;
        let within = subject.count_attempt(now_ms, self.attempts_per_minute);
        if !within || subject.active >= self.per_subject {
            return Err(LimitReached);
        }
        subject.active += 1;
        Ok(SubjectAdmission {
            state: self.state.clone(),
            key: key.to_owned(),
        })
    }

    /// Counts one attempt for `key` without a concurrency slot: a UDP association's admission of a
    /// new destination, admitted or denied. The caller holds the subject's [`SubjectAdmission`].
    pub fn attempt(&self, key: &str, now_ms: u64) -> Result<(), LimitReached> {
        let mut state = lock(&self.state);
        let subject = held(&mut state, key)?;
        match subject.count_attempt(now_ms, self.attempts_per_minute) {
            true => Ok(()),
            false => Err(LimitReached),
        }
    }

    /// Counts one outbound datagram of `bytes` payload bytes for `key` in its fixed one-second
    /// window. Over either per-second limit the datagram is dropped and not counted. The caller
    /// holds the subject's [`SubjectAdmission`].
    pub fn datagram(&self, key: &str, bytes: usize, now_ms: u64) -> Result<(), LimitReached> {
        let mut state = lock(&self.state);
        let subject = held(&mut state, key)?;
        if now_ms.saturating_sub(subject.second) >= SECOND_MS {
            subject.datagrams = 0;
            subject.bytes = 0;
            subject.second = now_ms;
        }
        let bytes = subject.bytes + bytes as u64;
        if subject.datagrams >= self.datagrams_per_second || bytes > self.bytes_per_second {
            return Err(LimitReached);
        }
        subject.datagrams += 1;
        subject.bytes = bytes;
        Ok(())
    }

    /// The subject's entry, after removing inactive subjects whose minute has ended. A new subject
    /// is refused while the table is full.
    fn entry<'a>(
        &self,
        state: &'a mut State,
        key: &str,
        now_ms: u64,
    ) -> Result<&'a mut Subject, LimitReached> {
        state.subjects.retain(|_, subject| {
            subject.active > 0 || now_ms.saturating_sub(subject.start) < MINUTE_MS
        });
        if !state.subjects.contains_key(key) && state.subjects.len() >= self.max_subjects {
            return Err(LimitReached);
        }
        Ok(state
            .subjects
            .entry(key.to_owned())
            .or_insert_with(|| Subject::new(now_ms)))
    }

    pub fn counts(&self) -> AdmissionCounts {
        let state = lock(&self.state);
        AdmissionCounts {
            active: state.active,
            subjects: state.subjects.len(),
        }
    }
}

impl Drop for StreamAdmission {
    fn drop(&mut self) {
        lock(&self.state).active -= 1;
    }
}

impl Drop for SubjectAdmission {
    fn drop(&mut self) {
        let mut state = lock(&self.state);
        if let Some(subject) = state.subjects.get_mut(&self.key) {
            subject.active -= 1;
        }
    }
}

/// The entry of a subject whose slot the caller holds: one lookup, no pruning. An active subject
/// is never pruned, so a missing one means no slot is held, and the caller is refused.
fn held<'a>(state: &'a mut State, key: &str) -> Result<&'a mut Subject, LimitReached> {
    state.subjects.get_mut(key).ok_or(LimitReached)
}

/// Admission state stays consistent even if a holder panicked: every critical section is a
/// handful of integer updates.
fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A fixed budget of pre-authentication work units.
#[derive(Clone, Debug)]
pub struct Leases {
    permits: Arc<Semaphore>,
    capacity: usize,
}

#[derive(Debug)]
pub struct Lease {
    _permit: OwnedSemaphorePermit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct LeaseCounts {
    pub active: usize,
    pub capacity: usize,
}

impl Leases {
    pub fn new(capacity: usize) -> Leases {
        Leases {
            permits: Arc::new(Semaphore::new(capacity)),
            capacity,
        }
    }

    pub fn try_take(&self) -> Option<Lease> {
        let permit = self.permits.clone().try_acquire_owned().ok()?;
        Some(Lease { _permit: permit })
    }

    pub fn counts(&self) -> LeaseCounts {
        LeaseCounts {
            active: self.capacity - self.permits.available_permits(),
            capacity: self.capacity,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn admissions(max: u32, per_subject: u32, per_minute: u32, subjects: u32) -> Admissions {
        Admissions::new(&Limits {
            max_connections: max,
            max_connections_per_subject: per_subject,
            attempts_per_minute: per_minute,
            max_subjects: subjects,
            ..Limits::default()
        })
    }

    #[test]
    fn global_slots_release_once() {
        let admissions = admissions(1, 1, 2, 1);
        let held = admissions.reserve().unwrap();
        assert_eq!(admissions.reserve().unwrap_err(), LimitReached);
        drop(held);
        assert_eq!(admissions.counts().active, 0);
        drop(admissions.reserve().unwrap());
    }

    #[test]
    fn subject_concurrency_rate_and_table() {
        let admissions = admissions(1, 1, 2, 1);
        let first = admissions.subject("a", 0).unwrap();
        assert_eq!(admissions.subject("a", 1).unwrap_err(), LimitReached);
        drop(first);
        // Two attempts used this minute.
        assert_eq!(admissions.subject("a", 2).unwrap_err(), LimitReached);
        // The table holds "a" until its minute ends.
        assert_eq!(admissions.subject("b", 3).unwrap_err(), LimitReached);
        let next = admissions.subject("b", 60_001).unwrap();
        assert_eq!(admissions.counts().subjects, 1);
        drop(next);
    }

    #[test]
    fn minute_rollover_restores_attempts() {
        let admissions = admissions(64, 16, 2, 8);
        drop(admissions.subject("a", 0).unwrap());
        drop(admissions.subject("a", 10).unwrap());
        assert!(admissions.subject("a", 59_999).is_err());
        drop(admissions.subject("a", 60_000).unwrap());
    }

    #[test]
    fn active_subjects_are_never_evicted() {
        let admissions = admissions(64, 16, 30, 1);
        let held = admissions.subject("a", 0).unwrap();
        assert!(admissions.subject("b", 120_000).is_err());
        drop(held);
        drop(admissions.subject("b", 120_000).unwrap());
    }

    #[test]
    fn default_and_checkpoint_policies() {
        // A7: default 16 concurrent / 30 per minute, checkpoint 4 / 12.
        for (concurrent, per_minute) in [(16, 30), (4, 12)] {
            let admissions = admissions(64, concurrent, per_minute, 4096);
            let held: Vec<_> = (0..concurrent)
                .map(|i| admissions.subject("s", u64::from(i)).unwrap())
                .collect();
            assert!(admissions.subject("s", 100).is_err());
            drop(held);
            let used = concurrent + 1;
            for i in used..per_minute {
                drop(admissions.subject("s", 200 + u64::from(i)).unwrap());
            }
            assert!(admissions.subject("s", 1_000).is_err());
            drop(admissions.subject("s", 60_000).unwrap());
        }
    }

    #[test]
    fn attempts_share_the_subject_minute() {
        let admissions = admissions(64, 16, 3, 8);
        let held = admissions.subject("a", 0).unwrap();
        // The open was one attempt; two more fit, the fourth is refused until the minute ends.
        assert_eq!(admissions.attempt("a", 1), Ok(()));
        assert_eq!(admissions.attempt("a", 2), Ok(()));
        assert_eq!(admissions.attempt("a", 3), Err(LimitReached));
        // A refused attempt still counts, and refuses a concurrent open too.
        assert_eq!(admissions.subject("a", 4).unwrap_err(), LimitReached);
        assert_eq!(admissions.attempt("a", 60_000), Ok(()));
        drop(held);
    }

    #[test]
    fn datagrams_share_per_second_windows() {
        let admissions = Admissions::new(&Limits {
            udp_datagrams_per_second: 2,
            udp_bytes_per_second: 100,
            ..Limits::default()
        });
        let _held = admissions.subject("a", 0).unwrap();
        assert_eq!(admissions.datagram("a", 60, 0), Ok(()));
        // 60 + 50 bytes is over the byte window; the refused datagram is not counted.
        assert_eq!(admissions.datagram("a", 50, 1), Err(LimitReached));
        assert_eq!(admissions.datagram("a", 0, 2), Ok(()));
        // An empty datagram is still a datagram.
        assert_eq!(admissions.datagram("a", 0, 3), Err(LimitReached));
        assert_eq!(admissions.datagram("a", 100, 1000), Ok(()));
    }

    #[test]
    fn datagrams_and_attempts_look_up_only_a_held_subject() {
        let admissions = admissions(64, 16, 30, 8);
        // `b` is inactive and its minute has ended: a path that inserts would prune it.
        drop(admissions.subject("b", 0).unwrap());
        let _held = admissions.subject("a", 60_000).unwrap();
        assert_eq!(admissions.counts().subjects, 1);
        drop(admissions.subject("b", 60_000).unwrap());
        assert_eq!(admissions.datagram("a", 1, 200_000), Ok(()));
        assert_eq!(admissions.attempt("a", 200_000), Ok(()));
        assert_eq!(admissions.counts().subjects, 2);
        // Without a held slot there is nothing to count against.
        assert_eq!(admissions.datagram("c", 1, 200_000), Err(LimitReached));
        assert_eq!(admissions.attempt("c", 200_000), Err(LimitReached));
        assert_eq!(admissions.counts().subjects, 2);
    }

    #[test]
    fn leases_are_bounded() {
        let leases = Leases::new(2);
        let a = leases.try_take().unwrap();
        let _b = leases.try_take().unwrap();
        assert!(leases.try_take().is_none());
        assert_eq!(
            leases.counts(),
            LeaseCounts {
                active: 2,
                capacity: 2
            }
        );
        drop(a);
        assert!(leases.try_take().is_some());
    }
}
