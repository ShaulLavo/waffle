//! Admissions and leases. Both are global across carriers: one instance serves the WebSocket and
//! WebTransport listeners.
//!
//! - [`Leases`] bound work an unauthenticated peer can create. A lease is taken before the first
//!   allocation for that work (an accepted connection) and released by dropping it.
//! - [`Admissions`] bound admitted streams: a global count, a per-subject count, a per-subject
//!   fixed one-minute attempt window, and a bounded subject table.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::policy::Limits;

const MINUTE_MS: u64 = 60_000;

/// An admission limit was reached (`limit`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LimitReached;

#[derive(Debug)]
struct Subject {
    active: u32,
    attempts: u32,
    start: u64,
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
        state.subjects.retain(|_, subject| {
            subject.active > 0 || now_ms.saturating_sub(subject.start) < MINUTE_MS
        });
        if !state.subjects.contains_key(key) && state.subjects.len() >= self.max_subjects {
            return Err(LimitReached);
        }
        let subject = state.subjects.entry(key.to_owned()).or_insert(Subject {
            active: 0,
            attempts: 0,
            start: now_ms,
        });
        if now_ms.saturating_sub(subject.start) >= MINUTE_MS {
            subject.attempts = 0;
            subject.start = now_ms;
        }
        subject.attempts += 1;
        if subject.attempts > self.attempts_per_minute || subject.active >= self.per_subject {
            return Err(LimitReached);
        }
        subject.active += 1;
        Ok(SubjectAdmission {
            state: self.state.clone(),
            key: key.to_owned(),
        })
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
