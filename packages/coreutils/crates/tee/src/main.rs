extern crate uu_tee as upstream_tee;

mod uu_tee {
    #[cfg(target_os = "wasi")]
    const SIGPIPE: i32 = 13;

    #[cfg(target_os = "wasi")]
    type SignalHandler = Option<unsafe extern "C" fn(i32)>;

    #[cfg(target_os = "wasi")]
    unsafe extern "C" {
        fn __SIG_IGN(sig: i32);
        fn __SIG_ERR(sig: i32);
        fn signal(sig: i32, handler: SignalHandler) -> SignalHandler;
    }

    pub fn uumain(args: impl uucore::Args) -> i32 {
        #[cfg(target_os = "wasi")]
        {
            let collected: Vec<std::ffi::OsString> = args.collect();
            let _stdout_reservation = match reserve_closed_stdout() {
                Ok(reservation) => reservation,
                Err(error) => {
                    eprintln!("tee: cannot preserve closed stdout: {error}");
                    return 1;
                }
            };
            if let Err(error) = ignore_sigpipe_for_output_error(&collected) {
                eprintln!("tee: cannot ignore SIGPIPE: {error}");
                return 1;
            }
            return upstream_tee::uumain(collected.into_iter());
        }
        #[cfg(not(target_os = "wasi"))]
        upstream_tee::uumain(args)
    }

    #[cfg(target_os = "wasi")]
    fn ignore_sigpipe_for_output_error(args: &[std::ffi::OsString]) -> std::io::Result<()> {
        let Ok(matches) = upstream_tee::uu_app().try_get_matches_from(args) else {
            return Ok(());
        };
        let has_output_error = matches.get_flag("ignore-pipe-errors")
            || matches.get_one::<String>("output-error").is_some();
        if !has_output_error {
            return Ok(());
        }
        // SAFETY: `SIGPIPE`, `__SIG_IGN`, and `__SIG_ERR` match Waffle's wasi-libc `<signal.h>`.
        // `SIG_DFL` is null, so `Option<unsafe extern "C" fn(i32)>` models every valid return value.
        let previous = unsafe { signal(SIGPIPE, Some(__SIG_IGN)) };
        if matches!(
            previous,
            Some(handler) if std::ptr::fn_addr_eq(handler, __SIG_ERR as unsafe extern "C" fn(i32))
        ) {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(target_os = "wasi")]
    fn reserve_closed_stdout() -> std::io::Result<Option<std::fs::File>> {
        use rustix::fd::AsRawFd;
        match rustix::fs::fcntl_getfl(rustix::stdio::stdout()) {
            Ok(_) => return Ok(None),
            Err(rustix::io::Errno::BADF) => {}
            Err(error) => return Err(error.into()),
        }
        // Keep output opens from reusing fd1. This real read-only directory
        // rejects writes through the normal filesystem and supervisor path.
        let directory = std::fs::File::open(".")?;
        if directory.as_raw_fd() != 1 {
            return Err(std::io::Error::other("closed stdout was not reserved"));
        }
        Ok(Some(directory))
    }
}

uucore::bin!(uu_tee);
