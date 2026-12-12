fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("wasi") {
        return;
    }
    for bin in ["cat", "dd", "head", "mkdir", "seq", "tail"] {
        println!("cargo:rustc-link-arg-bin={bin}=-Wl,--wrap=__wasi_fd_write");
    }
}
