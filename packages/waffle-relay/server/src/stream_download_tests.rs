use super::*;
use crate::policy::{Limits, Policy};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpSocket};

/// Counts frame-sized allocations made, and those still live, on a thread that asked for counting.
struct FrameAllocations;

thread_local! {
    static COUNTED: Cell<Option<usize>> = const { Cell::new(None) };
    static LIVE: Cell<isize> = const { Cell::new(0) };
    static LARGEST: Cell<usize> = const { Cell::new(0) };
}

// SAFETY: every call forwards to the system allocator unchanged; counting touches only a
// const-initialised thread-local cell, which does not allocate.
unsafe impl GlobalAlloc for FrameAllocations {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout);
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        count(layout);
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        if let Ok(grown) = Layout::from_size_align(size, layout.align()) {
            count(grown);
        }
        unsafe { System.realloc(ptr, layout, size) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        release(layout);
        unsafe { System.dealloc(ptr, layout) }
    }
}

fn count(layout: Layout) {
    let _ = COUNTED.try_with(|counted| {
        let Some(seen) = counted.get() else { return };
        LARGEST.set(LARGEST.get().max(layout.size()));
        if layout.size() < MAX_DATA_BYTES {
            return;
        }
        counted.set(Some(seen + 1));
        LIVE.set(LIVE.get() + 1);
    });
}

fn release(layout: Layout) {
    if layout.size() < MAX_DATA_BYTES {
        return;
    }
    let _ = COUNTED.try_with(|counted| {
        if counted.get().is_some() {
            LIVE.set(LIVE.get() - 1);
        }
    });
}

#[global_allocator]
static ALLOCATOR: FrameAllocations = FrameAllocations;

const FRAMES: usize = 4;
const DOWNLOAD: usize = FRAMES * MAX_DATA_BYTES;

/// A client that copies each frame out and drops it at once, as the WebSocket carrier does.
#[derive(Default)]
struct DownloadClient {
    frames: usize,
    payload: Vec<u8>,
    fin: bool,
}

impl Carrier for DownloadClient {
    const KIND: log::Carrier = log::Carrier::WebSocket;
    const DATA_PREFIX: usize = 1;

    fn seal_data(frame: &mut [u8]) {
        frame[0] = 0;
    }

    fn reset_code(_: End) -> Option<u16> {
        unreachable!("the test drives the pump directly")
    }

    fn poll_opening_input(&mut self, _: &mut Context<'_>) -> Poll<End> {
        unreachable!("the test starts after open")
    }

    fn start_reply(&mut self, _: String) -> Result<(), End> {
        unreachable!("the test starts after open")
    }

    fn poll_input(&mut self, _: &mut Context<'_>, _: &mut Inbox) -> Poll<Result<(), End>> {
        Poll::Pending
    }

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), End>> {
        Poll::Ready(Ok(()))
    }

    fn start_frame(&mut self, frame: Bytes) -> Result<(), End> {
        // The client hands no credit, so the relay sends only DATA and FIN.
        match protocol::parse_frame(&frame) {
            Ok(Frame::Data(payload)) => {
                self.frames += 1;
                self.payload.extend_from_slice(payload);
            }
            Ok(Frame::Fin) => self.fin = true,
            _ => panic!("the relay sent a frame other than DATA or FIN"),
        }
        Ok(())
    }

    fn poll_flush(&mut self, _: &mut Context<'_>) -> Poll<Result<(), End>> {
        Poll::Ready(Ok(()))
    }
}

/// Steps the pump until it waits with `done` true.
fn poll_until(
    pump: &mut Pump<'_, DownloadClient>,
    cx: &mut Context<'_>,
    done: impl Fn(&Pump<'_, DownloadClient>) -> bool,
) -> Poll<()> {
    loop {
        match pump.poll_step(cx) {
            Poll::Ready(step) => pump.handle(step).unwrap(),
            Poll::Pending if done(pump) => return Poll::Ready(()),
            Poll::Pending => return Poll::Pending,
        }
    }
}

/// A target socket with the whole download already in its receive queue, so the pump never finds
/// it momentarily empty, and the source end that sent it.
async fn queued_download(sent: &[u8]) -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let socket = TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(4 * DOWNLOAD as u32).unwrap();
    let target = socket
        .connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let (mut source, _) = listener.accept().await.unwrap();
    source.write_all(sent).await.unwrap();
    let mut peeked = vec![0; DOWNLOAD];
    while target.peek(&mut peeked).await.unwrap() < DOWNLOAD {
        tokio::task::yield_now().await;
    }
    (target, source)
}

fn download() -> Vec<u8> {
    (0..DOWNLOAD).map(|index| (index % 251) as u8).collect()
}

fn test_relay() -> Relay {
    let policy = Policy::new(&[3; 32], Vec::new(), None, Limits::default(), Vec::new()).unwrap();
    Relay::for_tests(policy)
}

// The current-thread runtime keeps the pump on the counting thread.
#[tokio::test(flavor = "current_thread")]
async fn a_download_reuses_one_read_buffer_and_releases_it_when_the_target_is_quiet() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let sent = download();
        let (target, _source) = queued_download(&sent).await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = DownloadClient::default();
        // Credit for twice the download, so the pump runs out of target data, not credit.
        let state = FlowState::new(64 * 1024, 2 * DOWNLOAD as u32);
        // The client's payload copy needs room up front, so only the relay's reads are counted.
        client.payload.reserve(DOWNLOAD);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        COUNTED.set(Some(0));
        let drained = |pump: &Pump<'_, DownloadClient>| pump.inbox.state.handed == DOWNLOAD as u64;
        poll_fn(|cx| poll_until(&mut pump, cx, drained)).await;
        let allocations = COUNTED.replace(None);

        // A target with nothing to read leaves the stream without a read buffer.
        assert_eq!(pump.read_buffer.capacity(), 0);
        drop(pump);
        assert_eq!(client.payload, sent);
        // Every frame after the first was read into the allocation the previous one released.
        assert!(client.frames >= FRAMES, "{} frames", client.frames);
        assert_eq!(
            allocations,
            Some(1),
            "frame-sized allocations for {} frames",
            client.frames
        );
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn a_download_releases_its_read_buffer_at_the_target_eof() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let sent = download();
        let (target, source) = queued_download(&sent).await;
        // The target's FIN follows the whole download in the receive queue.
        drop(source);
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = DownloadClient::default();
        client.payload.reserve(DOWNLOAD);
        let state = FlowState::new(64 * 1024, 2 * DOWNLOAD as u32);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        LIVE.set(0);
        COUNTED.set(Some(0));
        // Checked at the step that reports the EOF, before any later poll could release the
        // buffer instead.
        let live_at_eof = poll_fn(|cx| {
            loop {
                match ready!(pump.poll_step(cx)) {
                    Step::TargetEof => return Poll::Ready(LIVE.get()),
                    step => pump.handle(step).unwrap(),
                }
            }
        })
        .await;
        COUNTED.set(None);

        // The client dropped every frame, so the read that found the EOF holds the only buffer.
        assert_eq!(
            live_at_eof, 0,
            "frame-sized allocations live at the target EOF"
        );
        assert!(pump.pending.is_none());
        pump.handle(Step::TargetEof).unwrap();
        let finished = |pump: &Pump<'_, DownloadClient>| pump.inbox.state.local_fin;
        poll_fn(|cx| poll_until(&mut pump, cx, finished)).await;
        drop(pump);
        assert!(client.fin);
        assert_eq!(client.payload, sent);
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn a_download_out_of_send_credit_releases_its_read_buffer() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let sent = download();
        let (target, _source) = queued_download(&sent).await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = DownloadClient::default();
        // Credit for half the download: the target still has data when credit runs out.
        let credit = DOWNLOAD / 2;
        let state = FlowState::new(64 * 1024, credit as u32);
        client.payload.reserve(DOWNLOAD);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        LIVE.set(0);
        COUNTED.set(Some(0));
        let stalled = |pump: &Pump<'_, DownloadClient>| pump.inbox.state.handed == credit as u64;
        poll_fn(|cx| poll_until(&mut pump, cx, stalled)).await;

        let live = LIVE.get();
        COUNTED.set(None);

        // The stream waits for credit with nothing pending, and the client dropped every frame, so
        // no frame-sized allocation outlives the reads.
        assert!(pump.pending.is_none());
        assert_eq!(live, 0, "frame-sized allocations still live");
        drop(pump);
        assert_eq!(client.payload, sent[..credit]);
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn a_small_send_window_bounds_the_read_buffer() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let sent = download();
        let (target, _source) = queued_download(&sent).await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = DownloadClient::default();
        client.payload.reserve(DOWNLOAD);
        // A 16 KiB window: no DATA frame, and so no read buffer, may be larger.
        let window = 16 * 1024;
        let state = FlowState::new(64 * 1024, window as u32);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        LARGEST.set(0);
        COUNTED.set(Some(0));
        let stalled = |pump: &Pump<'_, DownloadClient>| pump.inbox.state.handed == window as u64;
        poll_fn(|cx| poll_until(&mut pump, cx, stalled)).await;
        let largest = LARGEST.get();
        COUNTED.set(None);

        drop(pump);
        assert_eq!(client.payload, sent[..window]);
        assert_eq!(largest, DownloadClient::DATA_PREFIX + window);
    })
    .await
    .unwrap();
}
