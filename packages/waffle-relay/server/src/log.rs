//! Structured JSON-line events on stdout through one bounded queue.
//!
//! Producers never wait on the writer: when the queue is full an event is dropped and counted,
//! and the writer reports the count with a `log-dropped` event before its next line. Logs never
//! hold tokens, payloads, issuer credentials, raw error text or resolved override addresses.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use serde::Serialize;
use time::OffsetDateTime;
use time::format_description::BorrowedFormatItem;
use time::macros::format_description;
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::destination::Target;

/// Queue capacity in events.
pub const LOG_QUEUE: usize = 1024;

const TIME_FORMAT: &[BorrowedFormatItem<'static>] =
    format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z");

/// `Date.prototype.toISOString`.
pub fn timestamp(now: SystemTime) -> String {
    OffsetDateTime::from(now)
        .format(TIME_FORMAT)
        .expect("UTC timestamps format")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Endpoint {
    pub host: std::net::IpAddr,
    pub port: u16,
}

impl From<SocketAddr> for Endpoint {
    fn from(address: SocketAddr) -> Endpoint {
        Endpoint {
            host: address.ip(),
            port: address.port(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Carrier {
    WebSocket,
    WebTransport,
}

/// A refused open. It names the reason and is never a `close`, so operators can tell policy and
/// DNS refusals from carrier loss (qualification defect S2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Denied {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<Target>,
    pub carrier: Carrier,
    pub reason: &'static str,
    pub duration_ms: u64,
}

/// One admitted stream. `open` is logged once when its reply is handed to the carrier; `close` once
/// after its cleanup, for every stream that took a global admission and was not refused with a
/// reply (a refusal is a [`Denied`] event instead).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEvent {
    pub id: u64,
    pub sub: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<Target>,
    pub carrier: Carrier,
    pub sent_bytes: u64,
    pub received_bytes: u64,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    /// The code the relay ended the stream with: on WebSocket the close code minus 4000 for 4001
    /// to 4004; on WebTransport the application code of its reset, 3 for a protocol violation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_code: Option<u16>,
    /// A UDP association's datagram tally, on its `close` event. `sentBytes` and `receivedBytes`
    /// then count datagram payload to and from its peers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub udp: Option<crate::udp::TallySnapshot>,
}

/// The application's worst-case memory budget, logged once after the ready line. Each phase has a
/// count cap and a byte figure per unit taken from the pinned libraries' configured limits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    /// Accepted relay connections (pre-auth leases) and the bytes each may hold before upgrade
    /// or refusal.
    pub leases: u64,
    pub pre_auth_bytes: u64,
    /// Admitted streams (opening, open or draining) and the bytes each may hold. A UDP association
    /// takes a stream slot, so `streamBytes` is the larger of a TCP stream's and an association's.
    pub streams: u64,
    pub stream_bytes: u64,
    /// DNS lookups in flight (two per opening stream and one per relay lease serving `/v1/dns`)
    /// and the bytes each may hold.
    pub dns_lookups: u64,
    pub dns_bytes: u64,
    /// Log queue capacity in events and the bytes each may hold.
    pub log_events: u64,
    pub log_event_bytes: u64,
    /// WebTransport connection leases (0 without the carrier) and the bytes each connection may
    /// hold: its share of quinn's incoming queue, handshake state, the connection receive and send
    /// windows and the datagram buffers.
    pub quic_leases: u64,
    pub quic_lease_bytes: u64,
    /// How long an authenticated WebTransport session may remain without streams.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_idle_timeout_ms: Option<u32>,
    pub total_bytes: u64,
}

/// A WebTransport certificate event: `started`, `rotated`, `rotation-failed`,
/// `certificate-soon-expiring` or `certificate-expired`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointEvent {
    pub result: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub certificate_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_after: Option<String>,
    pub manual_action_required: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "kebab-case")]
pub enum Event {
    /// The one machine-readable ready line, with the bound ports.
    Ready {
        listen: Endpoint,
        #[serde(skip_serializing_if = "Option::is_none")]
        diagnostics: Option<Endpoint>,
        #[serde(skip_serializing_if = "Option::is_none")]
        webtransport: Option<Endpoint>,
    },
    Budget(Budget),
    Open(StreamEvent),
    Close(StreamEvent),
    Denied(Denied),
    #[serde(rename = "webtransport-endpoint")]
    WebTransport(EndpointEvent),
    SessionIdle,
    /// Shutdown finished; listeners are closed.
    Stopped,
    LogDropped {
        count: u64,
    },
}

#[derive(Serialize)]
struct Line<'a> {
    #[serde(flatten)]
    event: &'a Event,
    time: String,
}

#[derive(Clone)]
pub struct Logger {
    sender: mpsc::Sender<Event>,
    dropped: Arc<AtomicU64>,
}

impl Logger {
    /// Starts the writer task. Dropping every `Logger` clone ends it after the queue drains.
    pub fn start<W>(output: W) -> (Logger, JoinHandle<()>)
    where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (sender, receiver) = mpsc::channel(LOG_QUEUE);
        let dropped = Arc::new(AtomicU64::new(0));
        let writer = tokio::spawn(write_lines(receiver, output, dropped.clone()));
        (Logger { sender, dropped }, writer)
    }

    pub fn emit(&self, event: Event) {
        if self.sender.try_send(event).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

async fn write_lines<W>(mut receiver: mpsc::Receiver<Event>, mut output: W, dropped: Arc<AtomicU64>)
where
    W: AsyncWrite + Unpin,
{
    while let Some(event) = receiver.recv().await {
        let count = dropped.swap(0, Ordering::Relaxed);
        if count > 0 {
            write_event(&mut output, &Event::LogDropped { count }).await;
        }
        write_event(&mut output, &event).await;
        if receiver.is_empty() {
            let _ = output.flush().await;
        }
    }
    let _ = output.flush().await;
}

/// A failed write loses that line only; logging never holds a connection open.
async fn write_event<W: AsyncWrite + Unpin>(output: &mut W, event: &Event) {
    let line = Line {
        event,
        time: timestamp(SystemTime::now()),
    };
    let mut text = serde_json::to_string(&line).expect("events serialize");
    text.push('\n');
    let _ = output.write_all(text.as_bytes()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn timestamps_match_iso_strings() {
        let at = UNIX_EPOCH + Duration::from_millis(1_764_763_200_123);
        assert_eq!(timestamp(at), "2025-12-03T12:00:00.123Z");
    }

    #[test]
    fn denials_are_their_own_event() {
        let event = Event::Denied(Denied {
            id: 7,
            sub: Some("account".into()),
            destination: Some(Target {
                host: "db.example".into(),
                port: 5432,
            }),
            carrier: Carrier::WebSocket,
            reason: "destination-denied",
            duration_ms: 3,
        });
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "event": "denied",
                "id": 7,
                "sub": "account",
                "destination": { "host": "db.example", "port": 5432 },
                "carrier": "websocket",
                "reason": "destination-denied",
                "durationMs": 3
            })
        );
    }

    #[tokio::test]
    async fn ready_line_is_written_and_flushed() {
        let (reader, writer) = tokio::io::duplex(4096);
        let (logger, task) = Logger::start(writer);
        logger.emit(Event::Ready {
            listen: Endpoint {
                host: "127.0.0.1".parse().unwrap(),
                port: 4000,
            },
            diagnostics: None,
            webtransport: None,
        });
        drop(logger);
        task.await.unwrap();
        let mut text = String::new();
        tokio::io::AsyncReadExt::read_to_string(&mut { reader }, &mut text)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(value["event"], "ready");
        assert_eq!(
            value["listen"],
            serde_json::json!({ "host": "127.0.0.1", "port": 4000 })
        );
        assert!(value["time"].as_str().unwrap().ends_with('Z'));
    }
}
