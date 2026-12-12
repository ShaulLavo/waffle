#[cfg(not(all(target_os = "waffle", target_feature = "atomics", unix)))]
compile_error!("requires the shared Waffle Unix target");

mod stacks;

use std::cell::Cell;
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

unsafe extern "C" {
    fn run_pthread() -> libc::c_int;
}

static DROPS: AtomicUsize = AtomicUsize::new(0);

struct Local(Cell<i32>);

impl Drop for Local {
    fn drop(&mut self) {
        DROPS.fetch_add(1, Ordering::SeqCst);
    }
}

thread_local! {
    static LOCAL: Local = const { Local(Cell::new(0)) };
}

fn initialize(value: i32) -> usize {
    LOCAL.with(|local| {
        assert_eq!(local.0.replace(value), 0);
        std::ptr::from_ref(local).addr()
    })
}

#[unsafe(no_mangle)]
extern "C" fn rust_pthread(error: *mut libc::c_int) {
    initialize(libc::EACCES);
    assert_eq!(unsafe { libc::__errno_location() }, error);
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::EACCES)
    );
    assert_eq!(unsafe { libc::close(-1) }, -1);
}

fn joins() -> io::Result<()> {
    assert_eq!(unsafe { run_pthread() }, 0);
    assert_eq!(DROPS.load(Ordering::SeqCst), 1);

    fs::write("cursor", b"abc")?;
    let mut file = File::open("cursor")?;
    let fd = file.as_raw_fd();
    let mut copy = file.try_clone()?;
    let outer = thread::spawn(move || {
        initialize(libc::ENOENT);
        let mut first = [0];
        file.read_exact(&mut first).unwrap();
        let inner = thread::spawn(move || {
            initialize(libc::EBADF);
            let mut next = [0];
            file.read_exact(&mut next).unwrap();
            next[0]
        });
        let second = inner.join().unwrap();
        assert_eq!(DROPS.load(Ordering::SeqCst), 2);
        assert_eq!(LOCAL.with(|local| local.0.get()), libc::ENOENT);
        [first[0], second]
    });
    assert_eq!(&outer.join().unwrap(), b"ab");
    assert_eq!(DROPS.load(Ordering::SeqCst), 3);
    assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFD) }, -1);
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EBADF));
    let mut rest = Vec::new();
    copy.read_to_end(&mut rest)?;
    assert_eq!(rest, b"c");
    Ok(())
}

fn park() {
    loop {
        thread::park();
    }
}

fn main() -> io::Result<()> {
    assert_eq!(thread::available_parallelism()?.get(), 1);
    let mode = std::env::args().nth(1).unwrap();
    match mode.as_str() {
        "joins" => joins()?,
        "stacks" => stacks::check_live(),
        "recovery" => stacks::check_recovery()?,
        "wait" => thread::spawn(park).join().unwrap(),
        "trap" => thread::spawn(|| core::arch::wasm32::unreachable())
            .join()
            .unwrap(),
        _ => panic!("unknown case {mode}"),
    }
    // The host closes stdin when all joined Workers have released their memory aliases.
    assert_eq!(io::stdin().read(&mut [0])?, 0);
    println!("waffle threads {mode} ok");
    Ok(())
}
