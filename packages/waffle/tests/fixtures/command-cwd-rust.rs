// Final-link Rust proof for Waffle's shared Preview 1 command-cwd CRT startup.
// Intentionally declares no runtime_proc import, calls no set_current_dir(),
// and never reads PWD to set the working directory. The shared startup sets the
// working directory before constructors run. A constructor and main then each run
// a relative open and a relative rename through Rust std; `--rename-cwd FROM TO`
// renames the working directory and repeats both through it. Its C twin is
// command-cwd-guest.c; both print the same report.
use std::io::Write;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};

/// What the constructor saw through std before main ran.
struct CtorReport {
    cwd: Option<String>,
    rel: Option<String>,
    rename: i32,
    sequence: usize,
}

static STARTUP_SEQUENCE: AtomicUsize = AtomicUsize::new(0);
static CTOR_REPORT: OnceLock<CtorReport> = OnceLock::new();

extern "C" fn record_startup_cwd() {
    let report = CtorReport {
        cwd: std::env::current_dir()
            .ok()
            .map(|path| path.to_string_lossy().into_owned()),
        rel: std::fs::read_to_string("rel.txt").ok(),
        rename: rename_errno("ctor-from.txt", "ctor-to.txt"),
        sequence: STARTUP_SEQUENCE.fetch_add(1, Ordering::SeqCst),
    };
    let _ = CTOR_REPORT.set(report);
}

#[used]
#[unsafe(link_section = ".init_array")]
static STARTUP_CTOR: extern "C" fn() = record_startup_cwd;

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
    let main_sequence = STARTUP_SEQUENCE.fetch_add(1, Ordering::SeqCst);
    let ctor = CTOR_REPORT.get().unwrap_or_else(|| std::process::exit(26));
    if ctor.sequence >= main_sequence {
        std::process::exit(26);
    }
    let ctor_cwd = ctor.cwd.clone().unwrap_or_else(|| std::process::exit(20));
    let main_cwd = current_dir();
    let pwd = std::env::var("PWD").unwrap_or_else(|_| "<unset>".to_string());
    let args: Vec<String> = std::env::args().collect();
    let stdout_only = args.get(1).map(String::as_str) == Some("--stdout-only");
    let ctor_rename = ctor.rename;

    if stdout_only {
        if ctor.rel.is_some() {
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

    let ctor_rel = ctor.rel.clone().unwrap_or_else(|| std::process::exit(22));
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
