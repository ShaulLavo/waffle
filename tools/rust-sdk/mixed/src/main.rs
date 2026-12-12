#![no_std]
#![no_main]

use core::ffi::{c_char, c_int, c_long};
use core::panic::PanicInfo;

cfg_if::cfg_if! {
    if #[cfg(all(unix, target_family = "wasm", target_os = "waffle", target_arch = "wasm32"))] {
        const _: () = assert!(size_of::<c_long>() == 4);
    } else {
        compile_error!("expected Waffle Unix on wasm32");
    }
}

unsafe extern "C" {
    fn check_command(
        argc: c_int,
        argv: *mut *mut c_char,
        callback: extern "C" fn(c_long) -> c_int,
    ) -> c_int;
}

extern "C" fn negate(value: c_long) -> c_int {
    -value
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn __main_argc_argv(argc: c_int, argv: *mut *mut c_char) -> c_int {
    // SAFETY: the command CRT supplies argc valid C strings and a trailing null.
    unsafe { check_command(argc, argv, negate) }
}

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
