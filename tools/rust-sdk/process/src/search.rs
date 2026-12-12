use super::{CHILD, STATUS, no_children};
use std::env;
use std::io;
use std::path::Path;
use std::process::{self, Command};

const PARENT_PATH: &str = "/missing";

pub fn child() -> io::Result<()> {
    assert_eq!(env::current_dir()?, Path::new(CHILD));
    assert_eq!(env::var_os("PATH"), env::args_os().nth(2));
    process::exit(STATUS);
}

fn launch(command: &mut Command, expected: Option<&str>) -> io::Result<()> {
    command.current_dir(CHILD).arg("check-path");
    if let Some(value) = expected {
        command.arg(value);
    }
    assert_eq!(command.status()?.code(), Some(STATUS));
    assert_eq!(env::current_dir()?, Path::new("/work"));
    assert_eq!(env::var("PATH").as_deref(), Ok(PARENT_PATH));
    Ok(())
}

pub fn check() -> io::Result<()> {
    // The only copy of tool is in the child's working directory.
    for value in [
        "",
        ":/missing",
        "/missing::/absent",
        "/missing:",
        "../child",
    ] {
        launch(Command::new("tool").env("PATH", value), Some(value))?;
    }
    launch(
        Command::new("./tool").env("PATH", "/missing"),
        Some("/missing"),
    )?;
    launch(Command::new("test-command").env_remove("PATH"), None)?;
    launch(Command::new("test-command").env_clear(), None)?;
    launch(Command::new("tool").env_clear().env("PATH", "."), Some("."))?;

    let denied = Command::new("denied")
        .current_dir(CHILD)
        .env("PATH", "/work:/missing")
        .spawn()
        .unwrap_err();
    assert_eq!(denied.kind(), io::ErrorKind::PermissionDenied);
    no_children();
    println!("search ok");
    Ok(())
}
