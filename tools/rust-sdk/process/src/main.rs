#![feature(process_chroot, process_setsid, setgroups)]

mod descriptors;
mod search;

use std::env;
use std::fs::{self, Permissions};
use std::io::{self, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{self, Command, Stdio};

const COMMAND: &str = "/bin/test-command";
const CHILD: &str = "/work/child";
const STATUS: i32 = 7;
const PAYLOAD: usize = 128 * 1024;

fn main() -> io::Result<()> {
    match env::args().nth(1).as_deref() {
        Some("search") => search::check()?,
        Some("check-path") => search::child()?,
        Some("return") => process::exit(STATUS),
        Some("streams") => write_streams()?,
        Some("hold") => {
            io::stdout().write_all(b"!")?;
            io::stdout().flush()?;
            io::stdin().read_exact(&mut [0])?;
        }
        Some("inspect") => descriptors::inspect_child()?,
        Some("exec") => return Err(Command::new(COMMAND).arg("return").exec()),
        Some(mode) => panic!("unexpected child mode {mode}"),
        None => {
            spawn_failures()?;
            unsupported();
            streams()?;
            descriptors::check()?;
            kill_and_wait()?;
            let replaced = Command::new(COMMAND).arg("exec").status()?;
            assert_eq!(replaced.code(), Some(STATUS));
            no_children();
            println!("process ok");
        }
    }
    Ok(())
}

fn write_streams() -> io::Result<()> {
    assert_eq!(env::current_dir()?, Path::new(CHILD));
    assert_eq!(env::var("VALUE").as_deref(), Ok("café"));
    assert_eq!(env::args().nth(2).as_deref(), Some(""));
    // Exceed either pipe's capacity. Draining stdout to EOF first would deadlock.
    io::stdout().write_all(&vec![b'o'; PAYLOAD])?;
    io::stderr().write_all(&vec![b'e'; PAYLOAD])?;
    process::exit(STATUS)
}

fn streams() -> io::Result<()> {
    let output = Command::new("test-command")
        .args(["streams", ""])
        .current_dir(CHILD)
        .env("VALUE", "café")
        .output()?;
    assert_eq!(output.status.code(), Some(STATUS));
    assert_eq!(output.stdout, vec![b'o'; PAYLOAD]);
    assert_eq!(output.stderr, vec![b'e'; PAYLOAD]);
    assert_eq!(env::current_dir()?, Path::new("/work"));
    assert!(env::var_os("VALUE").is_none());
    Ok(())
}

fn no_children() {
    let mut status = 0;
    // SAFETY: waitpid writes into a live status word. No child may be waitable here.
    let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
    assert_eq!(pid, -1);
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::ECHILD)
    );
}

fn spawn_failures() -> io::Result<()> {
    fs::write("denied", b"not executable")?;
    fs::set_permissions("denied", Permissions::from_mode(0o644))?;
    fs::write("invalid", b"\0asm")?;
    fs::set_permissions("invalid", Permissions::from_mode(0o755))?;
    for (path, errno) in [
        ("./missing", libc::ENOENT),
        ("./denied", libc::EACCES),
        ("./invalid", libc::ENOEXEC),
    ] {
        let err = Command::new(path).spawn().unwrap_err();
        assert_eq!(err.raw_os_error(), Some(errno), "{path}: {err}");
        no_children();
    }
    Ok(())
}

fn unsupported() {
    let reject = |command: &mut Command| {
        command.arg("return");
        assert_eq!(
            command.spawn().unwrap_err().kind(),
            io::ErrorKind::Unsupported
        );
        no_children();
    };
    reject(Command::new(COMMAND).uid(1000));
    reject(Command::new(COMMAND).gid(1000));
    reject(Command::new(COMMAND).groups(&[]));
    reject(Command::new(COMMAND).chroot("/"));
    reject(Command::new(COMMAND).process_group(0));
    reject(Command::new(COMMAND).setsid(true));
    // SAFETY: the empty closure performs no work in the child.
    unsafe { reject(Command::new(COMMAND).pre_exec(|| Ok(()))) };
}

fn kill_and_wait() -> io::Result<()> {
    let mut child = Command::new(COMMAND)
        .arg("hold")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut ready = [0];
    child.stdout.as_mut().unwrap().read_exact(&mut ready)?;
    assert_eq!(ready, *b"!");
    assert_eq!(child.try_wait()?, None);
    child.kill()?;
    let status = child.wait()?;
    assert_eq!(status.signal(), Some(libc::SIGKILL));
    assert_eq!(child.try_wait()?, Some(status));
    no_children();
    Ok(())
}
