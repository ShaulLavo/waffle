// Final-link Rust proof for Waffle's shared Preview 1 command-cwd CRT startup.
// Intentionally declares no runtime_proc import, calls no set_current_dir(),
// and never reads PWD to set the working directory.
use std::io::Write;
use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};

const CTOR_REL_CAP: usize = 64;

unsafe extern "C" {
    fn getcwd(buf: *mut u8, size: usize) -> *mut u8;
    fn fopen(path: *const u8, mode: *const u8) -> *mut core::ffi::c_void;
    fn fread(ptr: *mut u8, size: usize, nmemb: usize, stream: *mut core::ffi::c_void) -> usize;
    fn fclose(stream: *mut core::ffi::c_void) -> i32;
}

static mut CTOR_CWD: [u8; 256] = [0; 256];
static CTOR_CWD_LEN: AtomicUsize = AtomicUsize::new(0);
static mut CTOR_REL: [u8; CTOR_REL_CAP] = [0; CTOR_REL_CAP];
static CTOR_REL_LEN: AtomicI32 = AtomicI32::new(-1);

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
    }
}

#[used]
#[unsafe(link_section = ".init_array")]
static STARTUP_CTOR: extern "C" fn() = record_startup_cwd;

fn read_ctor_cwd() -> String {
    let len = CTOR_CWD_LEN.load(Ordering::SeqCst);
    let bytes = unsafe { core::slice::from_raw_parts(core::ptr::addr_of!(CTOR_CWD) as *const u8, len) };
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

fn main() {
    let ctor_cwd = read_ctor_cwd();
    if ctor_cwd.is_empty() {
        std::process::exit(20);
    }
    let main_cwd = std::env::current_dir()
        .expect("current_dir must succeed")
        .to_string_lossy()
        .into_owned();
    let pwd = std::env::var("PWD").unwrap_or_else(|_| "<unset>".to_string());
    let stdout_only = std::env::args().nth(1).as_deref() == Some("--stdout-only");

    if stdout_only {
        if read_ctor_rel().is_some() {
            std::process::exit(30);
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
    let mut out = std::io::stdout().lock();
    writeln!(
        out,
        "ctor_cwd={ctor_cwd}\nctor_rel={ctor_rel}\nmain_cwd={main_cwd}\nmain_rel={main_rel}\npwd={pwd}"
    )
    .expect("stdout write");
}
