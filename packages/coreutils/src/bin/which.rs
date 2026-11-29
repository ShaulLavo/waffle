#[cfg(target_os = "wasi")]
#[path = "../which_query.rs"]
mod query;

#[cfg(target_os = "wasi")]
fn current_directory() -> String {
    let path = match std::env::current_dir() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("which: cannot determine working directory: {error}");
            std::process::exit(2);
        }
    };
    match path.into_os_string().into_string() {
        Ok(text) => text,
        Err(_) => {
            eprintln!("which: current working directory is not valid UTF-8");
            std::process::exit(2);
        }
    }
}

#[cfg(target_os = "wasi")]
fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let path = std::env::var("PATH").ok();
    let cwd = current_directory();
    let lookup = waffle_coreutils::which::Lookup {
        cwd: &cwd,
        path: path.as_deref(),
        registered: query::registered,
    };
    let status = lookup.run(&args, &mut std::io::stdout(), &mut std::io::stderr());
    std::process::exit(status);
}

#[cfg(not(target_os = "wasi"))]
fn main() {
    eprintln!("which requires a Waffle registered-executable query host");
    std::process::exit(2);
}
