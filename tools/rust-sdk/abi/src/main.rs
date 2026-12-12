#![no_std]
#![no_main]

use libc::{c_char, c_int, clockid_t};

unsafe extern "C" {
    fn check_value(i: usize, actual: u32);
    fn check_startup(
        err: *mut c_int,
        env: *mut *mut c_char,
        mono: clockid_t,
        real: clockid_t,
    ) -> bool;
    fn fail(line: u32, file: *const u8, len: usize) -> !;
    fn passed();
}

fn check(i: usize, actual: u32) {
    unsafe { check_value(i, actual) }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __main_argc_argv(argc: c_int, argv: *mut *mut c_char) -> c_int {
    // Keep the first function-address relocation ahead of the libc symbol checks.
    let first = signals::handler as *const () as usize;
    const FIRST_CALLABLE: usize = 1;
    assert_eq!(first, FIRST_CALLABLE);
    include!(concat!(env!("OUT_DIR"), "/facts.rs"));
    assert!(argc > 0 && !argv.is_null());
    unsafe {
        assert!(!(*argv).is_null() && (*argv.add(argc as usize)).is_null());
        assert!(check_startup(
            libc::__errno_location(),
            libc::environ,
            libc::CLOCK_MONOTONIC,
            libc::CLOCK_REALTIME
        ));
    }
    signals::round_trip(first, signals::with_info);
    macros::compare();
    files::round_trip();
    sockets::round_trip();
    terminal::round_trip();
    threads::creation(threads::entry);
    unsafe { passed() }
    libc::EXIT_SUCCESS
}

mod files;
mod macros;
mod signals;
mod sockets;
mod terminal;
mod threads;

#[panic_handler]
fn panic(info: &core::panic::PanicInfo<'_>) -> ! {
    let Some(location) = info.location() else {
        unsafe { fail(0, b"abi".as_ptr(), 3) }
    };
    let file = location.file();
    unsafe { fail(location.line(), file.as_ptr(), file.len()) }
}
