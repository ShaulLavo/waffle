//! One private instance per call. Rust owns all buffers, including the input the host fills.
//! No caller-supplied pointer is ever dereferenced. Dropping the instance frees the whole heap.
#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use wafflify::interrupt::Profile;
use wafflify::{MAX_INPUT_BYTES, ProcessOptions};
use wafflify_cli::{check_cutoff, receipt_json};

#[derive(Default)]
struct Call {
    input: Vec<u8>,
    output: Vec<u8>,
    message: String,
}

thread_local! {
    static CALL: RefCell<Call> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    if length > MAX_INPUT_BYTES {
        return std::ptr::null_mut();
    }
    CALL.with_borrow_mut(|call| {
        call.input.resize(length, 0);
        call.input.as_mut_ptr()
    })
}

fn prepare(input: &[u8], profile: Profile) -> Result<(Vec<u8>, String), String> {
    let mut options = ProcessOptions::default();
    options.interrupt.profile = profile;
    let result = wafflify::process(input, &options).map_err(|error| error.to_string())?;
    check_cutoff(
        result.cutoff_breaches,
        &format!("largest body {} bytes", result.largest_body_bytes),
    )?;
    let receipt = receipt_json(input, &result, profile).to_string();
    Ok((result.bytes, receipt))
}

/// The message is the receipt on success or a UTF-8 diagnostic on failure.
#[unsafe(no_mangle)]
pub extern "C" fn process(supervised: bool) -> bool {
    let profile = if supervised {
        Profile::Supervised
    } else {
        Profile::Ordinary
    };
    CALL.with_borrow_mut(|call| {
        let input = std::mem::take(&mut call.input);
        match prepare(&input, profile) {
            Ok((bytes, receipt)) => {
                call.output = bytes;
                call.message = receipt;
                true
            }
            Err(error) => {
                call.output.clear();
                call.message = error;
                false
            }
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    CALL.with_borrow(|call| call.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    CALL.with_borrow(|call| call.output.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn message() -> *const u8 {
    CALL.with_borrow(|call| call.message.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn message_len() -> usize {
    CALL.with_borrow(|call| call.message.len())
}
