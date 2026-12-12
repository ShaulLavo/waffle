use std::backtrace::{Backtrace, BacktraceStatus};
use std::cell::Cell;
use std::hint::black_box;
use std::io::ErrorKind;
use std::random::{Rng, SystemRng};
use std::sync::{Condvar, Mutex, Once, RwLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ENOTSUP: i32 = 58;

pub fn check() {
    let start = Instant::now();
    assert!(SystemTime::now() > UNIX_EPOCH);
    let mut bytes = [0; 768];
    SystemRng.fill_bytes(&mut bytes);
    assert!(bytes.chunks(256).all(|chunk| chunk.iter().any(|&b| b != 0)));
    assert_eq!(
        Backtrace::force_capture().status(),
        BacktraceStatus::Unsupported
    );
    allocation();
    synchronization();
    assert!(Instant::now() >= start);
    assert_eq!(thread::available_parallelism().unwrap().get(), 1);
    let error = thread::Builder::new().spawn(|| ()).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Unsupported);
    assert_eq!(error.raw_os_error(), Some(ENOTSUP));
}

fn allocation() {
    #[repr(align(256))]
    struct Aligned(u8);
    let mut values = Vec::with_capacity(1);
    values.push(Aligned(42));
    assert!(black_box(values.as_ptr()).is_aligned());
    values.push(Aligned(99));
    assert!(black_box(values.as_ptr()).is_aligned());
    assert_eq!(values[0].0, 42);
}

fn synchronization() {
    thread_local!(static COUNT: Cell<usize> = const { Cell::new(0) });
    let once = Once::new();
    for _ in 0..2 {
        once.call_once(|| COUNT.set(COUNT.get() + 1));
    }
    assert_eq!(COUNT.get(), 1);
    let rw = RwLock::new(());
    let reader = rw.read().unwrap();
    assert!(rw.try_write().is_err());
    drop(reader);
    assert!(rw.try_write().is_ok());
    let lock = Mutex::new(());
    let guard = lock.lock().unwrap();
    assert!(lock.try_lock().is_err());
    let (_guard, timeout) = Condvar::new()
        .wait_timeout(guard, Duration::from_millis(1))
        .unwrap();
    assert!(timeout.timed_out());
    thread::park_timeout(Duration::from_millis(1));
}
