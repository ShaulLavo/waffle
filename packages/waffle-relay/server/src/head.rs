//! Reads a connection's request head before Hyper takes the socket.
//!
//! Hyper's HTTP/1 server reserves a 16 KiB read buffer and an 8 KiB response buffer while it
//! waits for a head, and its builder has no setting that shrinks either. A peer that opens a
//! connection and sends part of a head would hold both. The relay instead buffers the head itself,
//! growing by [`STEP`] as bytes arrive, and hands Hyper the connection only once Hyper would act on
//! what it has: a complete or malformed head, or a head at the limit. [`Replay`] gives Hyper the
//! buffered bytes before the socket, so Hyper parses, routes and refuses (400, 431) as before.
//!
//! The reader follows the order in which Hyper reads and parses, so both reach the same verdict on
//! the same bytes. Hyper makes one read per parse decision. Its first read takes up to
//! [`FIRST_READ`] bytes and parses them in full. After a partial head, Hyper parses again only when
//! newly read bytes hold a head terminator ([`ends`]). A malformed line in a later read therefore
//! goes unnoticed until the blank line arrives, and a peer that closes first gets no reply. [`read`]
//! makes the same reads and decisions, and [`Replay`] hands Hyper the same first read. A peer that
//! closes before Hyper would act is closed here, without a reply, as Hyper closed it. The parse
//! uses Hyper's parser, `httparse`, with Hyper's defaults: the default parser config and 100
//! headers.

use std::future::poll_fn;
use std::io;
use std::mem::MaybeUninit;
use std::pin::Pin;
use std::task::{Context, Poll, ready};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// How much the head buffer grows per read. Most request heads fit in one step.
pub const STEP: usize = 1024;
/// The most Hyper's first read takes: its initial read size.
pub const FIRST_READ: usize = 8192;
/// The most a later read takes: the relay's head limit. Hyper's buffer has grown to 16 KiB by its
/// second read.
const MAX_READ: usize = 16 * 1024;
/// Hyper's default header count limit.
const MAX_HEADERS: usize = 100;

/// A head ready for Hyper: complete, malformed or at the limit, with any bytes that came after it.
pub struct Head {
    bytes: Vec<u8>,
    /// How many of `bytes` Hyper's first read took.
    first_read: usize,
}

/// Reads from `io` until Hyper would act on the bytes read: a complete or malformed head, or a
/// partial head that reaches `limit`. Returns `None` if the peer closes first. Capacity grows by at
/// most [`STEP`] past the bytes read and never past `limit`.
pub async fn read<T: AsyncRead + Unpin>(io: &mut T, limit: usize) -> io::Result<Option<Head>> {
    let mut bytes = Vec::new();
    let mut first_read = None;
    loop {
        let checked = bytes.len();
        let cap = match first_read {
            None => FIRST_READ.min(limit),
            Some(_) => limit,
        };
        if read_once(io, &mut bytes, cap).await? == 0 {
            return Ok(None);
        }
        let first = *first_read.get_or_insert(bytes.len());
        // Hyper's first read parses in full; later reads parse only once a terminator arrives.
        let decided = (first == bytes.len() || ends(&bytes, checked)) && !partial(&bytes);
        if decided || bytes.len() >= limit {
            return Ok(Some(Head {
                bytes,
                first_read: first,
            }));
        }
    }
}

/// Makes one read from `io`, as Hyper makes one read per parse decision, and appends what it
/// returns to `bytes`, up to `cap` bytes in all. Returns the count read, zero once the peer has
/// closed. `bytes` grows to a whole number of [`STEP`]s, capped at `cap`.
async fn read_once<T: AsyncRead + Unpin>(
    io: &mut T,
    bytes: &mut Vec<u8>,
    cap: usize,
) -> io::Result<usize> {
    poll_fn(|cx| {
        // The read buffer lives on the stack for one poll, so a waiting connection holds none.
        let mut scratch = [MaybeUninit::<u8>::uninit(); MAX_READ];
        let room = (cap - bytes.len()).min(MAX_READ);
        let mut buf = ReadBuf::uninit(&mut scratch[..room]);
        ready!(Pin::new(&mut *io).poll_read(cx, &mut buf))?;
        let read = buf.filled();
        let grown = (bytes.len() + read.len()).next_multiple_of(STEP).min(cap);
        bytes.reserve_exact(grown - bytes.len());
        bytes.extend_from_slice(read);
        Poll::Ready(Ok(read.len()))
    })
    .await
}

/// Whether `bytes` are the start of a request head that is not yet complete.
fn partial(bytes: &[u8]) -> bool {
    let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let parsed = httparse::Request::new(&mut headers).parse(bytes);
    matches!(parsed, Ok(httparse::Status::Partial))
}

/// Whether the bytes after `checked`, with the three before them, hold a head terminator: Hyper
/// 1.13's `is_complete_fast` (`src/proto/h1/role.rs`). See `docs/bun-patches.md`.
fn ends(bytes: &[u8], checked: usize) -> bool {
    let bytes = &bytes[checked.saturating_sub(3)..];
    bytes.iter().enumerate().any(|(index, &byte)| {
        let rest = &bytes[index + 1..];
        match byte {
            b'\r' => rest.starts_with(b"\n\r\n"),
            b'\n' => rest.starts_with(b"\n") || rest.starts_with(b"\r\n"),
            _ => false,
        }
    })
}

/// `io` with a head's bytes read first. The first read returns no more than Hyper's first read took
/// from the socket. The bytes are freed once they have been read.
pub struct Replay<T> {
    prefix: Vec<u8>,
    offset: usize,
    first_read: usize,
    io: T,
}

impl<T> Replay<T> {
    pub fn new(head: Head, io: T) -> Replay<T> {
        Replay {
            prefix: head.bytes,
            offset: 0,
            first_read: head.first_read,
            io,
        }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Replay<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let rest = &this.prefix[this.offset..];
        if rest.is_empty() {
            return Pin::new(&mut this.io).poll_read(cx, buf);
        }
        let mut count = rest.len().min(buf.remaining());
        if this.offset < this.first_read {
            count = count.min(this.first_read - this.offset);
        }
        buf.put_slice(&rest[..count]);
        this.offset += count;
        if this.offset == this.prefix.len() {
            this.prefix = Vec::new();
            this.offset = 0;
        }
        Poll::Ready(Ok(()))
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Replay<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().io).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().io).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (server, _) = listener.accept().await.unwrap();
        (client, server)
    }

    /// What a scripted socket does on one read.
    enum Step {
        /// Bytes waiting in the socket. A read takes as many as fit and leaves the rest waiting.
        Bytes(Vec<u8>),
        /// Nothing waiting: the read is pending until the next step.
        Wait,
    }

    /// A socket that plays its steps, one per read, then reports that the peer closed.
    struct Script(VecDeque<Step>);

    impl Script {
        /// `fragments` arriving one at a time, each after the reader has waited for it.
        fn fragments(fragments: &[&[u8]]) -> Script {
            let steps = fragments
                .iter()
                .flat_map(|fragment| [Step::Wait, Step::Bytes(fragment.to_vec())]);
            Script(steps.collect())
        }

        /// `fragments` each already waiting when the reader reads again.
        fn queued(fragments: &[&[u8]]) -> Script {
            let steps = fragments
                .iter()
                .map(|fragment| Step::Bytes(fragment.to_vec()));
            Script(steps.collect())
        }
    }

    impl AsyncRead for Script {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            match self.0.pop_front() {
                None => Poll::Ready(Ok(())),
                Some(Step::Wait) => {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                }
                Some(Step::Bytes(mut bytes)) => {
                    let count = bytes.len().min(buf.remaining());
                    buf.put_slice(&bytes[..count]);
                    if count < bytes.len() {
                        self.0.push_front(Step::Bytes(bytes.split_off(count)));
                    }
                    Poll::Ready(Ok(()))
                }
            }
        }
    }

    async fn read_script(mut script: Script, limit: usize) -> Option<Head> {
        read(&mut script, limit).await.unwrap()
    }

    async fn fragmented(fragments: &[&[u8]]) -> Option<Head> {
        read_script(Script::fragments(fragments), 16 * 1024).await
    }

    #[test]
    fn a_head_is_partial_until_its_blank_line() {
        assert!(partial(b""));
        assert!(partial(b"\r\n"));
        assert!(partial(b"GET / HTTP/1.1\r\nHost: a\r\n"));
        assert!(!partial(b"GET / HTTP/1.1\r\nHost: a\r\n\r\n"));
        assert!(!partial(b"GET / HTTP/1.1\nHost: a\n\n"));
        assert!(!partial(b"G\x01T / HTTP/1.1\r\n"));
        assert!(!partial(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"));
    }

    #[test]
    fn more_headers_than_hyper_allows_stop_the_read() {
        let mut head = b"GET / HTTP/1.1\r\n".to_vec();
        for index in 0..=MAX_HEADERS {
            head.extend(format!("X-{index}: a\r\n").as_bytes());
        }
        assert!(!partial(&head));
    }

    #[test]
    fn the_terminator_scan_matches_hyper() {
        assert!(ends(b"GET / HTTP/1.1\r\nHost: a\r\n\r\n", 20));
        assert!(ends(b"GET / HTTP/1.1\nHost: a\n\n", 20));
        assert!(ends(b"GET / HTTP/1.1\nHost: a\n\r\n", 20));
        // A terminator split by the previous check is still found.
        assert!(ends(b"GET / HTTP/1.1\r\nHost: a\r\n\r\n", 26));
        assert!(!ends(b"GET / HTTP/1.1\r\nHost: a\r\nX: b", 20));
        // Bytes more than three before the previous check are not scanned again.
        assert!(!ends(b"\r\n\r\nGET / HTTP/1.1\r\n", 8));
    }

    #[tokio::test]
    async fn a_malformed_line_in_a_later_read_waits_for_the_blank_line() {
        let start: &[u8] = b"GET / HTTP/1.1\r\nHost: a\r\n";
        let malformed: &[u8] = b"Bad Header: x\r\n";
        assert!(fragmented(&[start, malformed]).await.is_none());
        let head = fragmented(&[start, malformed, b"\r\n"]).await.unwrap();
        assert_eq!(head.first_read, start.len());
        assert!(head.bytes.ends_with(b"x\r\n\r\n"));
    }

    /// A short first read is a parse decision of its own, as in Hyper. The next fragment, already
    /// waiting when the reader reads again, is a later read that is only scanned for a terminator.
    #[tokio::test]
    async fn a_short_first_read_ends_the_full_parse() {
        let start: &[u8] = b"GET / HTTP/1.1\r\nHost: a\r\n";
        let malformed: &[u8] = b"Bad Header: x\r\n";
        let read = read_script(Script::queued(&[start, malformed]), 16 * 1024).await;
        assert!(read.is_none());
        let script = Script::queued(&[start, malformed, b"\r\n"]);
        let head = read_script(script, 16 * 1024).await.unwrap();
        assert_eq!(
            (head.first_read, head.bytes.len()),
            (start.len(), start.len() + 17)
        );
    }

    #[tokio::test]
    async fn a_malformed_first_read_is_handed_over_at_once() {
        let first: &[u8] = b"GET / HTTP/1.1\r\nBad Header: x\r\n";
        let head = fragmented(&[first]).await.unwrap();
        assert_eq!(
            (head.bytes.as_slice(), head.first_read),
            (first, first.len())
        );
        // The first read takes up to Hyper's first read size in one read, past the first step.
        let long = format!(
            "GET / HTTP/1.1\r\nX-Fill: {}\r\nBad Header: x\r\n",
            "a".repeat(5000)
        );
        let head = fragmented(&[long.as_bytes()]).await.unwrap();
        assert_eq!(head.first_read, long.len());
        assert!(head.bytes.capacity() <= long.len() + STEP);
    }

    #[tokio::test]
    async fn a_trickled_head_and_its_trailing_bytes_are_read_in_steps() {
        let head = format!("GET / HTTP/1.1\r\nX-Fill: {}\r\n\r\n", "a".repeat(3000));
        let mut fragments: Vec<&[u8]> = head.as_bytes().chunks(700).collect();
        fragments.push(b"tail");
        let read = fragmented(&fragments).await.unwrap();
        assert_eq!(read.bytes, head.as_bytes());
        assert!(read.bytes.capacity() <= read.bytes.len() + STEP);
        assert_eq!(read.first_read, 700);
    }

    #[tokio::test]
    async fn the_read_stops_at_the_limit_and_closes_at_eof() {
        let head = read_script(Script::queued(&[&[b'a'; 5000]]), 4096)
            .await
            .unwrap();
        assert_eq!((head.bytes.len(), head.bytes.capacity()), (4096, 4096));

        assert!(fragmented(&[b"GET / HT"]).await.is_none());
        assert!(fragmented(&[]).await.is_none());
    }

    #[tokio::test]
    async fn replay_reads_the_first_read_then_the_rest_then_the_stream() {
        let (mut client, server) = pair().await;
        let head = Head {
            bytes: b"head|".to_vec(),
            first_read: 2,
        };
        let mut replay = Replay::new(head, server);
        client.write_all(b"socket").await.unwrap();
        client.shutdown().await.unwrap();
        let mut first = [0; 4];
        assert_eq!(replay.read(&mut first).await.unwrap(), 2);
        assert_eq!(&first[..2], b"he");
        let mut rest = Vec::new();
        replay.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b"ad|socket");
        assert_eq!(replay.prefix.capacity(), 0);
        replay.write_all(b"reply").await.unwrap();
    }
}
