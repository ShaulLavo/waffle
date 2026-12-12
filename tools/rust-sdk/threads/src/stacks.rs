use std::ffi::c_void;
use std::io;
use std::ops::Range;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Barrier, Condvar, Mutex, OnceLock, RwLock};
use std::thread;

use super::{DROPS, LOCAL, initialize};

const MIB: usize = 1024 * 1024;
const OVERSIZED: usize = 32 * MIB;
const ERRORS: [i32; 4] = [libc::EBADF, libc::ENOENT, libc::EEXIST, libc::EPIPE];

static READERS: RwLock<()> = RwLock::new(());
static FIRST: OnceLock<i32> = OnceLock::new();

unsafe extern "C" {
    fn thread_stack(base: *mut *mut c_void) -> usize;
}

fn current_stack() -> Range<usize> {
    let mut base = std::ptr::null_mut();
    let len = unsafe { thread_stack(&mut base) };
    let range = base.addr()..base.addr() + len;
    assert!(range.contains(&(&raw const base).addr()));
    range
}

struct Sample {
    stack: Range<usize>,
    tls: usize,
    errno: usize,
}

fn worker(error: i32, barrier: &Barrier) -> Sample {
    let errno = unsafe { libc::__errno_location() };
    let sample = Sample {
        stack: current_stack(),
        tls: initialize(error),
        errno: errno.addr(),
    };
    let _reader = READERS.read().unwrap();
    unsafe { *errno = error };
    barrier.wait();
    let first = *FIRST.get_or_init(|| error);
    barrier.wait();
    assert_eq!(FIRST.get(), Some(&first));
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(error));
    assert_eq!(LOCAL.with(|local| local.0.get()), error);
    sample
}

fn refused(builder: thread::Builder) {
    let owner = Arc::new(());
    let captured = Arc::clone(&owner);
    let error = builder.spawn(move || drop(captured)).unwrap_err();
    assert_eq!(Arc::strong_count(&owner), 1);
    assert_eq!(error.raw_os_error(), Some(libc::EAGAIN));
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
}

fn hold_workers() -> Vec<Sample> {
    let barrier = Barrier::new(ERRORS.len() + 1);
    thread::scope(|scope| {
        let mut workers = Vec::new();
        let barrier = &barrier;
        for error in ERRORS {
            workers.push(scope.spawn(move || worker(error, barrier)));
        }
        barrier.wait();
        let tasks = format!("/proc/{}/task", std::process::id());
        let live = std::fs::read_dir(tasks)
            .unwrap()
            .try_fold(0, |count, task| task.map(|_| count + 1))
            .unwrap();
        assert_eq!(live, ERRORS.len() + 1);
        assert!(READERS.try_write().is_err());
        refused(thread::Builder::new().stack_size(OVERSIZED));
        refused(thread::Builder::new());
        barrier.wait();
        workers.into_iter().map(|w| w.join().unwrap()).collect()
    })
}

fn wake_on_default_stack() -> io::Result<usize> {
    let ready = Mutex::new(false);
    let wake = Condvar::new();
    thread::scope(|scope| {
        let guard = ready.lock().unwrap();
        let child = thread::Builder::new().spawn_scoped(scope, || {
            *ready.lock().unwrap() = true;
            wake.notify_one();
            current_stack().len()
        })?;
        let guard = wake.wait_while(guard, |ready| !*ready).unwrap();
        assert!(*guard);
        Ok(child.join().unwrap())
    })
}

pub fn check_live() {
    let mut samples = hold_workers();
    assert_eq!(DROPS.load(Ordering::SeqCst), ERRORS.len());
    assert!(READERS.try_write().is_ok());
    assert!(ERRORS.contains(FIRST.get().unwrap()));
    samples.sort_unstable_by_key(|sample| sample.stack.start);
    for pair in samples.windows(2) {
        assert!(pair[0].stack.end <= pair[1].stack.start);
        assert_eq!(pair[0].stack.len(), pair[1].stack.len());
    }
    for (index, sample) in samples.iter().enumerate() {
        for other in &samples[..index] {
            assert_ne!(sample.errno, other.errno);
            assert_ne!(sample.tls, other.tls);
        }
    }
}

pub fn check_recovery() -> io::Result<()> {
    // A fresh command leaves every Worker slot free, so the stack alone must fail.
    refused(thread::Builder::new().stack_size(OVERSIZED));
    let default = wake_on_default_stack()?;
    let larger = thread::Builder::new()
        .stack_size(2 * MIB)
        .spawn(current_stack)?;
    assert_eq!(larger.join().unwrap().len(), default + MIB);
    Ok(())
}
