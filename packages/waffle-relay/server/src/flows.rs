//! Per-flow counters for `GET /diagnostics`. A flow is registered when its open reply is handed to
//! the carrier and removed when its stream task ends, so an empty registry is part of gate A3.
//!
//! The stream task is the only writer of its counters; diagnostics reads them with relaxed loads,
//! which is enough for a snapshot taken at a test barrier.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

/// The conformance contract's `FlowDiagnostics`. Each field names the rows that read it.
#[derive(Default, Debug)]
pub struct FlowCounters {
    /// Upload bytes still held by the upload pump, including writes awaiting writability (A2).
    pub to_target: AtomicU64,
    /// Download bytes handed to the carrier and not yet credited by the client (group 6, A4).
    pub to_client: AtomicU64,
    /// Target bytes read and not yet handed to the carrier (group 6, A4).
    pub server_buffered: AtomicU64,
    /// Cumulative target bytes read (group 6).
    pub target_read: AtomicU64,
    /// Cumulative download payload handed to the carrier (group 6).
    pub payload_handed: AtomicU64,
    /// Cumulative upload credit handed to the carrier (group 6).
    pub credit_handed: AtomicU64,
    /// Cumulative download credit received from the client and applied (group 6).
    pub credit_applied: AtomicU64,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FlowSnapshot {
    pub to_target_bytes: u64,
    pub to_client_bytes: u64,
    pub server_buffered_bytes: u64,
    pub target_read_bytes: u64,
    pub payload_handed_to_carrier: u64,
    pub credit_handed_to_carrier: u64,
    pub credit_applied: u64,
}

impl FlowCounters {
    fn snapshot(&self) -> FlowSnapshot {
        let read = |counter: &AtomicU64| counter.load(Ordering::Relaxed);
        FlowSnapshot {
            to_target_bytes: read(&self.to_target),
            to_client_bytes: read(&self.to_client),
            server_buffered_bytes: read(&self.server_buffered),
            target_read_bytes: read(&self.target_read),
            payload_handed_to_carrier: read(&self.payload_handed),
            credit_handed_to_carrier: read(&self.credit_handed),
            credit_applied: read(&self.credit_applied),
        }
    }
}

#[derive(Default, Debug)]
pub struct Flows {
    entries: Mutex<HashMap<u64, Arc<FlowCounters>>>,
}

/// Removes its flow from the registry when dropped.
#[derive(Debug)]
pub struct Registration {
    flows: Arc<Flows>,
    id: u64,
    pub counters: Arc<FlowCounters>,
}

impl Flows {
    pub fn register(self: &Arc<Self>, id: u64) -> Registration {
        let counters = Arc::new(FlowCounters::default());
        self.lock().insert(id, counters.clone());
        Registration {
            flows: self.clone(),
            id,
            counters,
        }
    }

    pub fn snapshot(&self) -> Vec<FlowSnapshot> {
        self.lock().values().map(|flow| flow.snapshot()).collect()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<FlowCounters>>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.flows.lock().remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registrations_leave_on_drop() {
        let flows = Arc::new(Flows::default());
        let one = flows.register(1);
        one.counters.target_read.store(7, Ordering::Relaxed);
        assert_eq!(flows.snapshot()[0].target_read_bytes, 7);
        drop(one);
        assert!(flows.snapshot().is_empty());
    }
}
