fn main() {
    println!("cargo::rerun-if-changed=pthread.c");
    cc::Build::new()
        .file("pthread.c")
        .warnings_into_errors(true)
        .compile("thread_probe");
}
