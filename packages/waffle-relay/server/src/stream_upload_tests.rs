use super::*;
use crate::policy::{Limits, Policy};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpSocket;

const WINDOW: u32 = 64 * 1024;
static PAYLOAD: [u8; WINDOW as usize] = [7; WINDOW as usize];

struct UploadClient;

impl Carrier for UploadClient {
    const KIND: log::Carrier = log::Carrier::WebSocket;
    const DATA_PREFIX: usize = 1;

    fn seal_data(_: &mut [u8]) {
        unreachable!("the target sends no data")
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

    fn start_frame(&mut self, frame: Vec<u8>) -> Result<(), End> {
        assert!(matches!(
            protocol::parse_frame(&frame),
            Ok(Frame::Credit(_) | Frame::Fin)
        ));
        Ok(())
    }

    fn poll_flush(&mut self, _: &mut Context<'_>) -> Poll<Result<(), End>> {
        Poll::Ready(Ok(()))
    }
}

fn unsent(target: &TcpStream) -> u64 {
    let mut bytes: libc::c_int = 0;
    // SAFETY: the live TCP fd supports SIOCOUTQNSD and bytes is a writable C int.
    let result = unsafe { libc::ioctl(target.as_raw_fd(), libc::SIOCOUTQNSD as _, &mut bytes) };
    assert_eq!(result, 0, "{}", io::Error::last_os_error());
    u64::try_from(bytes).unwrap()
}

fn poll_saturated(pump: &mut Pump<'_, UploadClient>, cx: &mut Context<'_>) -> Poll<()> {
    let window = u64::from(WINDOW);
    loop {
        // An eager client immediately spends all its remaining credit.
        let available = pump.inbox.state.receive_credit() as usize;
        if available > 0 {
            pump.inbox.data_start(available).unwrap();
            pump.inbox.data(&PAYLOAD[..available]);
        }
        let credit_before = pump.inbox.state.credit_handed;
        let step = pump.poll_step(cx);
        let queued = unsent(&pump.target);
        assert!(queued <= 2 * window, "unsent target bytes: {queued}");
        assert!(pump.inbox.state.queued() <= window);
        if pump.inbox.state.credit_handed > credit_before {
            assert!(
                check_target_writable(&pump.target).is_ok(),
                "returned credit while {queued} target bytes were unsent and the socket was blocked"
            );
        }
        match step {
            Poll::Ready(step) => pump.handle(step).unwrap(),
            Poll::Pending if queued >= window / 4 => return Poll::Ready(()),
            Poll::Pending => return Poll::Pending,
        }
    }
}

async fn slow_target() -> (TcpStream, TcpStream) {
    let listener = TcpSocket::new_v4().unwrap();
    // Set the receive buffer before the handshake so the target stalls without reading.
    listener.set_recv_buffer_size(4096).unwrap();
    listener.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let listener = listener.listen(1).unwrap();
    let target = dial(listener.local_addr().unwrap(), WINDOW).await.unwrap();
    let (reader, _) = listener.accept().await.unwrap();
    // Isolate the unsent limit from the size of the kernel's general send buffer.
    SockRef::from(&target)
        .set_send_buffer_size(1 << 20)
        .unwrap();
    (target, reader)
}

fn test_relay() -> Relay {
    let policy = Policy::new(&[3; 32], Vec::new(), None, Limits::default(), Vec::new()).unwrap();
    Relay::for_tests(policy)
}

#[tokio::test]
async fn slow_target_bounds_unsent_upload_and_withholds_credit() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, mut reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient;
        let mut pump = Pump::new(
            &mut client,
            target,
            FlowState::new(WINDOW, WINDOW),
            &counters,
            &relay,
        );
        poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
        let received = pump.inbox.state.received;
        assert_eq!(pump.inbox.state.receive_credit(), 0);
        assert_eq!(received - pump.inbox.state.credit_handed, u64::from(WINDOW));

        pump.inbox.fin().unwrap();
        reader.shutdown().await.unwrap();
        let mut contents = Vec::new();
        let (end, read) = tokio::join!(pump.run(), reader.read_to_end(&mut contents));
        assert_eq!(end, End::Fin);
        assert_eq!(read.unwrap() as u64, received);
        assert!(contents.iter().all(|&byte| byte == PAYLOAD[0]));
        assert_eq!(counters.credit_handed.load(Ordering::Relaxed), received);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn target_reset_does_not_credit_a_held_upload() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, mut reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient;
        let mut pump = Pump::new(
            &mut client,
            target,
            FlowState::new(WINDOW, WINDOW),
            &counters,
            &relay,
        );

        reader.shutdown().await.unwrap();
        let eof = poll_fn(|cx| pump.poll_target_read(cx)).await;
        assert!(matches!(eof, Step::TargetEof));
        pump.handle(eof).unwrap();
        poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
        assert!(pump.target_written >= (WINDOW / 4) as usize);
        let credit_before = pump.inbox.state.credit_handed;

        pump.inbox.fin().unwrap();
        SockRef::from(&reader)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(reader);
        pump.target.writable().await.unwrap();

        // Visit the held write first, then the carrier before the next target write.
        pump.turn = 2;
        let end = pump.run().await;
        assert_eq!(end, TARGET_RESET);
        assert_eq!(
            pump.inbox.state.credit_handed, credit_before,
            "returned upload credit after the target reset"
        );
    })
    .await
    .unwrap();
}
