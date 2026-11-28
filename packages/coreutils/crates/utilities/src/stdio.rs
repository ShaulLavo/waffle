#[cfg(not(target_os = "wasi"))]
pub fn initialize() {}

#[cfg(not(target_os = "wasi"))]
pub fn finish(_util: &str) {
    let _ = std::io::Write::flush(&mut std::io::stdout());
}

#[cfg(target_os = "wasi")]
mod wasi {
    use std::io::Write;
    use std::sync::atomic::{AtomicU16, Ordering};

    const EBADF: u16 = 8;
    const EPIPE: u16 = 64;
    const SIGPIPE_STATUS: u32 = 141;
    const FILETYPE_DIRECTORY: u8 = 3;

    static STDIN_INIT_ERRNO: AtomicU16 = AtomicU16::new(0);
    static STDOUT_INIT_ERRNO: AtomicU16 = AtomicU16::new(0);
    static CLOSED_STDOUT_WRITE: AtomicU16 = AtomicU16::new(0);

    #[repr(C)]
    struct IoVec {
        pointer: *const u8,
        length: usize,
    }

    #[repr(C)]
    struct Fdstat {
        filetype: u8,
        flags: u16,
        rights_base: u64,
        rights_inheriting: u64,
    }

    #[link(wasm_import_module = "wasi_snapshot_preview1")]
    unsafe extern "C" {
        fn fd_fdstat_get(fd: u32, stat: *mut Fdstat) -> u16;
        fn proc_exit(code: u32) -> !;
    }

    fn probe_descriptor(fd: u32) -> u16 {
        let mut stat = Fdstat {
            filetype: 0,
            flags: 0,
            rights_base: 0,
            rights_inheriting: 0,
        };
        unsafe { fd_fdstat_get(fd, &mut stat) }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn waffle_fd_is_dir(fd: u32) -> u8 {
        let mut stat = Fdstat {
            filetype: 0,
            flags: 0,
            rights_base: 0,
            rights_inheriting: 0,
        };
        let errno = unsafe { fd_fdstat_get(fd, &mut stat) };
        u8::from(errno == 0 && stat.filetype == FILETYPE_DIRECTORY)
    }

    pub fn initialize() {
        STDIN_INIT_ERRNO.store(probe_descriptor(0), Ordering::Relaxed);
        STDOUT_INIT_ERRNO.store(probe_descriptor(1), Ordering::Relaxed);
    }

    pub fn finish(util: &str) {
        if let Err(error) = std::io::stdout().flush() {
            eprintln!("{util}: write error: {error}");
            std::process::exit(1);
        }
        let errno = CLOSED_STDOUT_WRITE.load(Ordering::Relaxed);
        if errno != 0 {
            eprintln!(
                "{util}: write error: {}",
                std::io::Error::from_raw_os_error(i32::from(errno))
            );
            std::process::exit(1);
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn waffle_stdin_init_errno() -> u16 {
        STDIN_INIT_ERRNO.load(Ordering::Relaxed)
    }

    fn has_nonempty_payload(iovs: *const IoVec, count: usize) -> bool {
        if count == 0 || iovs.is_null() {
            return false;
        }
        unsafe { std::slice::from_raw_parts(iovs, count) }
            .iter()
            .any(|iov| iov.length > 0)
    }

    fn write_initially_closed_stdout(
        init_errno: u16,
        iovs: *const IoVec,
        count: usize,
        written: *mut usize,
    ) -> u16 {
        if !has_nonempty_payload(iovs, count) {
            if !written.is_null() {
                unsafe { *written = 0 };
            }
            return 0;
        }
        CLOSED_STDOUT_WRITE.store(init_errno, Ordering::Relaxed);
        init_errno
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn __wrap___wasi_fd_write(
        fd: u32,
        iovs: *const IoVec,
        count: usize,
        written: *mut usize,
    ) -> u16 {
        unsafe extern "C" {
            fn __real___wasi_fd_write(
                fd: u32,
                iovs: *const IoVec,
                count: usize,
                written: *mut usize,
            ) -> u16;
        }
        let init_errno = STDOUT_INIT_ERRNO.load(Ordering::Relaxed);
        if fd == 1 && init_errno != 0 {
            return write_initially_closed_stdout(init_errno, iovs, count, written);
        }
        let result = unsafe { __real___wasi_fd_write(fd, iovs, count, written) };
        if fd == 1 && has_nonempty_payload(iovs, count) {
            if result == EPIPE {
                unsafe { proc_exit(SIGPIPE_STATUS) };
            }
            if result == EBADF {
                CLOSED_STDOUT_WRITE.store(EBADF, Ordering::Relaxed);
            }
        }
        result
    }
}

#[cfg(target_os = "wasi")]
pub use wasi::{finish, initialize};
