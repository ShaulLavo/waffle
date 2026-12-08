//! Lookup-only use of Waffle's executable access queries. Source admission accepts
//! this runtime_proc import; no candidate module is loaded.
#[link(wasm_import_module = "runtime_proc")]
unsafe extern "C" {
    fn exec_access(
        path: *const u8,
        length: usize,
        cwd: *const u8,
        cwd_length: usize,
    ) -> i32;
}

pub fn registered(path: &str, cwd: &str) -> Result<bool, i32> {
    let result = unsafe { exec_access(path.as_ptr(), path.len(), cwd.as_ptr(), cwd.len()) };
    match result {
        0 => Ok(true),
        -2 | -32 | -44 | -45 | -54 => Ok(false),
        errno if errno < 0 => Err(errno),
        _ => Err(-28),
    }
}
