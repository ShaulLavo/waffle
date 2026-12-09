// Final-link Rust proof for Waffle's shared Preview 1 command-cwd CRT startup.
// Intentionally declares no runtime_proc import, calls no set_current_dir(),
// and never reads PWD to set the working directory. A constructor (through libc)
// and main (through std) each run a relative open and a relative rename;
// `--rename-cwd FROM TO` then renames the working directory and repeats both
// through it. Its C twin is command-cwd-guest.c; both print the same report.
use std::io::Write;
use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};

const CTOR_REL_CAP: usize = 64;

unsafe extern "C" {
    fn getcwd(buf: *mut u8, size: usize) -> *mut u8;
    fn fopen(path: *const u8, mode: *const u8) -> *mut core::ffi::c_void;
    fn fread(ptr: *mut u8, size: usize, nmemb: usize, stream: *mut core::ffi::c_void) -> usize;
    fn fclose(stream: *mut core::ffi::c_void) -> i32;
    fn rename(from: *const u8, to: *const u8) -> i32;
}

static mut CTOR_CWD: [u8; 256] = [0; 256];
static CTOR_CWD_LEN: AtomicUsize = AtomicUsize::new(0);
static mut CTOR_REL: [u8; CTOR_REL_CAP] = [0; CTOR_REL_CAP];
static CTOR_REL_LEN: AtomicI32 = AtomicI32::new(-1);
static CTOR_RENAME_ERRNO: AtomicI32 = AtomicI32::new(-1);

fn last_errno() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(-1)
}

extern "C" fn record_startup_cwd() {
    unsafe {
        let cwd_ptr = core::ptr::addr_of_mut!(CTOR_CWD) as *mut u8;
        if !getcwd(cwd_ptr, 256).is_null() {
            let mut len = 0usize;
            while len < 256 && *cwd_ptr.add(len) != 0 {
                len += 1;
            }
            CTOR_CWD_LEN.store(len, Ordering::SeqCst);
        }
        let stream = fopen(b"rel.txt\0".as_ptr(), b"rb\0".as_ptr());
        if !stream.is_null() {
            let rel_ptr = core::ptr::addr_of_mut!(CTOR_REL) as *mut u8;
            let count = fread(rel_ptr, 1, CTOR_REL_CAP, stream);
            let _ = fclose(stream);
            CTOR_REL_LEN.store(count as i32, Ordering::SeqCst);
        }
        let renamed = rename(b"ctor-from.txt\0".as_ptr(), b"ctor-to.txt\0".as_ptr());
        let errno = if renamed == 0 { 0 } else { last_errno() };
        CTOR_RENAME_ERRNO.store(errno, Ordering::SeqCst);
    }
}

#[used]
#[unsafe(link_section = ".init_array")]
static STARTUP_CTOR: extern "C" fn() = record_startup_cwd;

fn read_ctor_cwd() -> String {
    let len = CTOR_CWD_LEN.load(Ordering::SeqCst);
    let bytes =
        unsafe { core::slice::from_raw_parts(core::ptr::addr_of!(CTOR_CWD) as *const u8, len) };
    String::from_utf8(bytes.to_vec()).expect("ctor cwd must be UTF-8")
}

fn read_ctor_rel() -> Option<String> {
    let len = CTOR_REL_LEN.load(Ordering::SeqCst);
    if len < 0 {
        return None;
    }
    let bytes = unsafe {
        core::slice::from_raw_parts(core::ptr::addr_of!(CTOR_REL) as *const u8, len as usize)
    };
    Some(String::from_utf8(bytes.to_vec()).expect("ctor rel must be UTF-8"))
}

fn rename_errno(from: &str, to: &str) -> i32 {
    match std::fs::rename(from, to) {
        Ok(()) => 0,
        Err(error) => error.raw_os_error().unwrap_or(-1),
    }
}

fn current_dir() -> String {
    std::env::current_dir()
        .expect("current_dir must succeed")
        .to_string_lossy()
        .into_owned()
}

fn main() {
    let ctor_cwd = read_ctor_cwd();
    if ctor_cwd.is_empty() {
        std::process::exit(20);
    }
    let main_cwd = current_dir();
    let pwd = std::env::var("PWD").unwrap_or_else(|_| "<unset>".to_string());
    let args: Vec<String> = std::env::args().collect();
    let stdout_only = args.get(1).map(String::as_str) == Some("--stdout-only");
    let ctor_rename = CTOR_RENAME_ERRNO.load(Ordering::SeqCst);

    if stdout_only {
        if read_ctor_rel().is_some() {
            std::process::exit(30);
        }
        if ctor_rename == 0 {
            std::process::exit(34);
        }
        if rename_errno("main-from.txt", "main-to.txt") == 0 {
            std::process::exit(35);
        }
        if std::fs::read_to_string("rel.txt").is_ok() {
            std::process::exit(31);
        }
        if std::fs::read_to_string("/fixture").is_ok() {
            std::process::exit(32);
        }
        let mut out = std::io::stdout().lock();
        writeln!(
            out,
            "ctor_cwd={ctor_cwd}\nmain_cwd={main_cwd}\npwd={pwd}\nctor_fs_denied=1\nmain_fs_denied=1"
        )
        .expect("stdout write");
        return;
    }

    let ctor_rel = read_ctor_rel().unwrap_or_else(|| std::process::exit(22));
    let main_rel = std::fs::read_to_string("rel.txt").unwrap_or_else(|_| std::process::exit(23));
    let main_rename = rename_errno("main-from.txt", "main-to.txt");
    let mut out = std::io::stdout().lock();
    writeln!(
        out,
        "ctor_cwd={ctor_cwd}\nctor_rel={ctor_rel}\nctor_rename={ctor_rename}\nmain_cwd={main_cwd}\nmain_rel={main_rel}\nmain_rename={main_rename}\npwd={pwd}"
    )
    .expect("stdout write");
    if args.len() == 4 && args[1] == "--rename-cwd" {
        let cwd_rename = rename_errno(&args[2], &args[3]);
        let moved_cwd = current_dir();
        let moved_rel =
            std::fs::read_to_string("rel.txt").unwrap_or_else(|_| std::process::exit(25));
        let moved_rename = rename_errno("moved-from.txt", "moved-to.txt");
        writeln!(
            out,
            "cwd_rename={cwd_rename}\nmoved_cwd={moved_cwd}\nmoved_rel={moved_rel}\nmoved_rename={moved_rename}"
        )
        .expect("stdout write");
    }
}
