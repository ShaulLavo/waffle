//! The `runtime_proc` imports a guest may name, with their exact signatures: the table the
//! TypeScript loader keeps as `RUNTIME_PROC_SIGNATURES` (`packages/waffle/core/preview1-abi.ts`).
//! The interrupt differential test compares the two.

use crate::abi::{FORK_RESERVE_IMPORT, FORK_RESUME_IMPORT};
use wasmparser::ValType::{self, I32, I64};

/// One import's name and signature.
pub struct Signature {
    pub name: &'static str,
    pub params: &'static [ValType],
    pub results: &'static [ValType],
}

const fn import(name: &'static str, params: &'static [ValType]) -> Signature {
    Signature {
        name,
        params,
        results: &[I32],
    }
}

/// Every `runtime_proc` import, in the TypeScript table's order.
pub const RUNTIME_PROC_SIGNATURES: &[Signature] = &[
    import("getpid", &[]),
    import("process_id", &[]),
    import("thread_id", &[]),
    import("thread_id_of", &[I32]),
    import("parent_process_id", &[]),
    import("cwd", &[I32, I32]),
    import("exec_access", &[I32, I32, I32, I32]),
    import("spawn", &[I32, I32]),
    import("exec", &[I32, I32]),
    import("fork_begin", &[]),
    import("fork_exit", &[I32]),
    import("fork_restore", &[]),
    import(FORK_RESERVE_IMPORT, &[]),
    import(FORK_RESUME_IMPORT, &[]),
    import("spawn_error", &[I32, I32, I32]),
    import("job_of", &[I32]),
    import("pipe", &[I32]),
    import("pipe2", &[I32, I32]),
    import("tty_openpt", &[I32, I32]),
    import("tty_open_peer", &[I32, I32, I32]),
    import("tty_ioctl", &[I32, I32, I32]),
    import("dup", &[I32]),
    import("fd_dup", &[I32, I32, I32]),
    import("fd_cloexec", &[I32, I32]),
    import("fill_stdio", &[I32]),
    import("fd_kind", &[I32]),
    import("inherited_fd", &[I32]),
    import("fd_reopen", &[I32, I32, I32, I64, I32]),
    import("read", &[I32, I32, I32]),
    import("write", &[I32, I32, I32]),
    import("waitid", &[I32, I32, I32, I32]),
    import("wait_job", &[I32, I32, I32]),
    import("kill", &[I32, I32]),
    import("kill_job", &[I32, I32]),
    import("setpgid", &[I32, I32]),
    import("setsid", &[]),
    import("getpgid", &[I32]),
    import("getsid", &[I32]),
    import("kill_group", &[I32, I32]),
    import("probe_process", &[I32]),
    import("start_status", &[I32]),
    import("release_start_status", &[I32]),
    import("poll", &[I32, I32, I32, I32]),
    import("interrupted", &[]),
    import("signal", &[I32, I32]),
    import("default_signal", &[I32]),
    import("signal_mask", &[I32, I32, I32]),
    import("signal_pending", &[I32]),
    import("claim_signal", &[I32]),
    import("sigsuspend", &[I32, I32]),
    import("itimer_get", &[I32, I32]),
    import("itimer_set", &[I32, I32, I32]),
    import("timer_create", &[I32, I32, I32, I32, I32, I32]),
    import("timer_settime", &[I32, I32, I32, I32]),
    import("timer_gettime", &[I32, I32]),
    import("timer_getoverrun", &[I32]),
    import("timer_delete", &[I32]),
    import("clock_nanosleep", &[I32, I32, I32, I32]),
];

/// The signature of the `runtime_proc` import `name`, if a guest may import it.
pub fn runtime_proc(name: &str) -> Option<&'static Signature> {
    RUNTIME_PROC_SIGNATURES
        .iter()
        .find(|signature| signature.name == name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::interrupt::{HOST_MODULE, InterruptOptions, instrument};
    use alloc::format;

    #[test]
    fn continuation_imports_take_no_arguments_and_return_i32() {
        for name in [FORK_RESERVE_IMPORT, FORK_RESUME_IMPORT] {
            let signature = runtime_proc(name).expect("libc fork import");
            assert!(signature.params.is_empty(), "{name}");
            assert_eq!(signature.results, &[I32], "{name}");
        }
    }

    #[test]
    fn continuation_imports_reject_a_parameter_or_a_wrong_result() {
        for name in [FORK_RESERVE_IMPORT, FORK_RESUME_IMPORT] {
            for ty in ["(param i32) (result i32)", "(result i64)", ""] {
                let module = wat::parse_str(format!(
                    r#"(module (import "{HOST_MODULE}" "{name}" (func {ty})))"#
                ))
                .unwrap();
                let error = instrument(&module, &InterruptOptions::default(), &[]).unwrap_err();
                assert_eq!(
                    error.reason,
                    format!("invalid {HOST_MODULE}.{name} signature")
                );
            }
        }
    }
}
