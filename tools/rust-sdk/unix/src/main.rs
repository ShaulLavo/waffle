#![feature(random, unix_mkfifo)]

#[cfg(any(not(unix), not(target_os = "waffle"), not(target_family = "wasm")))]
compile_error!("requires the wasm32 Waffle Unix target");
#[cfg(target_feature = "atomics")]
compile_error!("requires the private memory profile");

mod files;
mod private;

use std::env;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::FromRawFd;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const WORK: &str = "/work";
const INHERITED: i32 = 3;
static INITIAL_CWD: OnceLock<io::Result<PathBuf>> = OnceLock::new();

extern "C" fn record_cwd() {
    let _ = INITIAL_CWD.set(env::current_dir());
}

#[used]
#[unsafe(link_section = ".init_array")]
static CONSTRUCTOR: extern "C" fn() = record_cwd;

fn main() -> io::Result<()> {
    assert_eq!(env::consts::FAMILY, "unix");
    assert_eq!(env::consts::OS, "waffle");
    assert_eq!(env::consts::EXE_SUFFIX, "");
    assert_eq!(env::consts::EXE_EXTENSION, "");
    assert_eq!(
        INITIAL_CWD.get().unwrap().as_deref().unwrap(),
        Path::new(WORK)
    );
    assert_eq!(env::current_dir()?, Path::new(WORK));
    assert_eq!(env::var("PWD").unwrap(), "/forged");
    assert!(env::vars().any(|(key, value)| key == "PWD" && value == "/forged"));

    let mut args = env::args().skip(1);
    assert_eq!(args.next().as_deref(), Some(""));
    assert_eq!(args.next().as_deref(), Some("café"));
    let case = args.next();
    assert_eq!(args.next(), None);
    match case.as_deref() {
        None => {
            files::check()?;
            private::check();
            println!("waffle unix ok");
        }
        Some("--stdout-only") => stdout_only()?,
        Some("--fd3") => inherited_file()?,
        Some("--panic") => {
            println!("waffle panic");
            panic!("waffle intentional panic");
        }
        Some(name) => panic!("unknown case {name}"),
    }
    Ok(())
}

fn stdout_only() -> io::Result<()> {
    assert!(fs::metadata("/").is_err());
    assert!(fs::metadata(".").is_err());
    assert_eq!(io::stdin().read(&mut [0])?, 0);
    io::stderr().write_all(b"discarded\n")?;
    println!("waffle stdout ok");
    Ok(())
}

fn inherited_file() -> io::Result<()> {
    // The launcher transfers ownership of this writable descriptor before the root preopen.
    let mut inherited = unsafe { File::from_raw_fd(INHERITED) };
    assert!(fs::metadata(".")?.is_dir());
    assert!(fs::metadata(WORK)?.is_dir());
    inherited.write_all(b"inherited\n")?;
    println!("waffle fd3 ok");
    Ok(())
}
