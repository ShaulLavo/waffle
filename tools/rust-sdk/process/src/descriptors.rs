use super::COMMAND;
use std::fs::{File, TryLockError};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::process::Command;
use std::sync::OnceLock;

const LOCK: &str = "/work/lock";
static INHERITED_SIGPIPE: OnceLock<libc::sighandler_t> = OnceLock::new();

fn sigpipe() -> libc::sighandler_t {
    let mut action = std::mem::MaybeUninit::uninit();
    // SAFETY: a successful query initializes the output and leaves the handler unchanged.
    unsafe {
        assert_eq!(
            libc::sigaction(libc::SIGPIPE, std::ptr::null(), action.as_mut_ptr()),
            0
        );
        action.assume_init().sa_sigaction
    }
}

extern "C" fn record_disposition() {
    let _ = INHERITED_SIGPIPE.set(sigpipe());
}

// Observe the action set by posix_spawn before std resets SIGPIPE to ignore.
#[used]
#[unsafe(link_section = ".init_array")]
static RECORD: extern "C" fn() = record_disposition;

pub fn inspect_child() -> io::Result<()> {
    assert_eq!(INHERITED_SIGPIPE.get(), Some(&libc::SIG_DFL));
    assert_eq!(sigpipe(), libc::SIG_IGN);
    let fd: i32 = std::env::args().nth(2).unwrap().parse().unwrap();
    // SAFETY: F_GETFD never consumes a variadic argument.
    assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFD) }, -1);
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EBADF));
    let file = File::open(LOCK)?;
    assert!(matches!(file.try_lock(), Err(TryLockError::WouldBlock)));
    let mut contents = String::new();
    io::stdin().read_to_string(&mut contents)?;
    assert_eq!(contents, "inherited");
    Ok(())
}

pub fn check() -> io::Result<()> {
    assert_eq!(sigpipe(), libc::SIG_IGN);
    let (reader, mut writer) = io::pipe()?;
    drop(reader);
    assert_eq!(
        writer.write(b"x").unwrap_err().kind(),
        io::ErrorKind::BrokenPipe
    );
    let mut file = File::create_new(LOCK)?;
    file.write_all(b"inherited")?;
    file.lock()?;
    let clone = file.try_clone()?;
    let fd = clone.as_raw_fd();
    // SAFETY: F_GETFD only queries the live descriptor's flags.
    assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFD) }, libc::FD_CLOEXEC);
    let status = Command::new(COMMAND)
        .arg("inspect")
        .arg(fd.to_string())
        .stdin(File::open(LOCK)?)
        .status()?;
    assert!(status.success());
    drop(file);
    let contender = File::open(LOCK)?;
    assert!(matches!(
        contender.try_lock(),
        Err(TryLockError::WouldBlock)
    ));
    drop(clone);
    contender.try_lock()?;
    Ok(())
}
