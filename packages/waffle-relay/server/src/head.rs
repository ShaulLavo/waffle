//! Reads a connection's request head before Hyper takes the socket.
//!
//! Hyper's HTTP/1 server reserves a 16 KiB read buffer and an 8 KiB response buffer while it
//! waits for a head, and its builder has no setting that shrinks either. A peer that opens a
//! connection and sends part of a head would hold both. The relay instead buffers the head itself,
//! growing by [`STEP`] as bytes arrive, until the head is complete, cannot parse, reaches the
//! limit or the peer closes. [`Replay`] then hands Hyper the buffered bytes before the socket, so
//! Hyper parses, routes and refuses (400, 431, a silent close at EOF) exactly as before.
//!
//! The parse uses Hyper's parser, `httparse`, with Hyper's defaults: the default parser config
//! and Hyper's default of 100 headers. Both therefore agree on when a head is complete.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;

/// How much the head buffer grows per read. Most request heads fit in one step.
pub const STEP: usize = 1024;
/// Hyper's default header count limit.
const MAX_HEADERS: usize = 100;

/// Reads from `stream` until the bytes read hold a complete head, fail to parse, reach `limit`, or
/// the peer closes, and returns them. Bytes after the head that arrived in the same read are
/// included. Capacity grows by at most [`STEP`] and never past `limit`.
pub async fn read(stream: &TcpStream, limit: usize) -> io::Result<Vec<u8>> {
    let mut buffer = Vec::new();
    loop {
        stream.readable().await?;
        if buffer.len() == buffer.capacity() {
            buffer.reserve_exact(STEP.min(limit - buffer.len()));
        }
        match stream.try_read_buf(&mut buffer) {
            Ok(0) => return Ok(buffer),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
            Err(error) => return Err(error),
        }
        if buffer.len() >= limit || !partial(&buffer) {
            return Ok(buffer);
        }
    }
}

/// Whether `bytes` are the start of a request head that is not yet complete.
fn partial(bytes: &[u8]) -> bool {
    let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let parsed = httparse::Request::new(&mut headers).parse(bytes);
    matches!(parsed, Ok(httparse::Status::Partial))
}

/// `io` with `prefix` read first. The prefix is freed once it has been read.
pub struct Replay<T> {
    prefix: Vec<u8>,
    offset: usize,
    io: T,
}

impl<T> Replay<T> {
    pub fn new(prefix: Vec<u8>, io: T) -> Replay<T> {
        Replay {
            prefix,
            offset: 0,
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
        let count = rest.len().min(buf.remaining());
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
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (server, _) = listener.accept().await.unwrap();
        (client, server)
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

    #[tokio::test]
    async fn a_trickled_head_and_its_trailing_bytes_are_read_in_steps() {
        let (mut client, server) = pair().await;
        let head = format!("GET / HTTP/1.1\r\nX-Fill: {}\r\n\r\n", "a".repeat(3000));
        let sending = async {
            for chunk in head.as_bytes().chunks(700) {
                client.write_all(chunk).await.unwrap();
                tokio::task::yield_now().await;
            }
            client.write_all(b"tail").await.unwrap();
        };
        let (read, ()) = tokio::join!(read(&server, 16 * 1024), sending);
        let read = read.unwrap();
        assert!(read.starts_with(head.as_bytes()));
        assert!(read.capacity() <= read.len() + STEP);
    }

    #[tokio::test]
    async fn the_read_stops_at_the_limit_and_at_eof() {
        let (mut client, server) = pair().await;
        client.write_all(&[b'a'; 5000]).await.unwrap();
        let read = read(&server, 4096).await.unwrap();
        assert_eq!((read.len(), read.capacity()), (4096, 4096));

        let (mut client, server) = pair().await;
        client.write_all(b"GET / HT").await.unwrap();
        client.shutdown().await.unwrap();
        assert_eq!(super::read(&server, 4096).await.unwrap(), b"GET / HT");
    }

    #[tokio::test]
    async fn replay_reads_the_prefix_then_the_stream() {
        let (mut client, server) = pair().await;
        let mut replay = Replay::new(b"head|".to_vec(), server);
        client.write_all(b"socket").await.unwrap();
        client.shutdown().await.unwrap();
        let mut first = [0; 3];
        replay.read_exact(&mut first).await.unwrap();
        assert_eq!(&first, b"hea");
        let mut rest = Vec::new();
        replay.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b"d|socket");
        assert_eq!(replay.prefix.capacity(), 0);
        replay.write_all(b"reply").await.unwrap();
    }
}
