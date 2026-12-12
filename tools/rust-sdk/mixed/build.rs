use std::env;

fn main() {
    assert_ne!(env::var("HOST"), env::var("TARGET"));
    assert_eq!(env::var("CARGO_CFG_TARGET_OS").unwrap(), "waffle");
    assert_eq!(env::var("CARGO_CFG_TARGET_ARCH").unwrap(), "wasm32");
    assert_eq!(env::var("CARGO_CFG_TARGET_ENV").unwrap(), "");
    assert_eq!(env::var("CARGO_CFG_TARGET_ABI").unwrap(), "");
    let families = env::var("CARGO_CFG_TARGET_FAMILY").unwrap();
    assert!(families.split(',').eq(["unix", "wasm"]));
    let mut c = cc::Build::new();
    let threads = env::var("TARGET").unwrap().ends_with("-threads");
    assert_eq!(
        env::var_os("CARGO_CFG_TARGET_HAS_THREADS").is_some(),
        threads
    );
    let features = env::var("CARGO_CFG_TARGET_FEATURE").unwrap();
    assert_eq!(features.split(',').any(|name| name == "atomics"), threads);
    if threads {
        c.define("EXPECT_THREADS", None);
    }
    let compiler = c.get_compiler();
    let args = compiler.args().iter().map(|arg| arg.to_str().unwrap());
    let target = args
        .clone()
        .filter_map(|arg| arg.strip_prefix("--target="))
        .next_back();
    let sysroot = args
        .filter_map(|arg| arg.strip_prefix("--sysroot="))
        .next_back();
    let expected = if threads {
        "wasm32-wasip1-threads"
    } else {
        "wasm32-wasip1"
    };
    assert_eq!(target, Some(expected));
    assert_eq!(sysroot, Some(env!("WAFFLE_C_SYSROOT")));
    c.file("probe.c")
        .warnings_into_errors(true)
        .compile("probe");
}
