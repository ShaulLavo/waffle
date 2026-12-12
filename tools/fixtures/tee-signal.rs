#![no_std]

#[path = "../../packages/coreutils/crates/tee/src/signal.rs"]
mod signal;

use signal::{SIG_ERR, SIG_IGN, SIGPIPE, signal};

#[unsafe(no_mangle)]
pub extern "C" fn check_tee_signals(
    pipe: i32,
    ignore: usize,
    error: usize,
    callback: usize,
) -> bool {
    if !matches!((pipe, ignore, error), (SIGPIPE, SIG_IGN, SIG_ERR)) {
        return false;
    }
    // SAFETY: C installed the callback and keeps it live through the restore.
    unsafe {
        let saved = signal(SIGPIPE, SIG_IGN);
        saved == callback && signal(SIGPIPE, saved) == SIG_IGN && signal(0, SIG_IGN) == SIG_ERR
    }
}
