//! The `transform` command's cutoff gate, run through the built binary.

use std::path::{Path, PathBuf};
use std::process::Command;

/// A function whose sites all sit in one `try_table` over the optimizing tier's cutoff. The pass
/// cuts no run from inside a `try_table` body, so its resume body stays over the cutoff: a breach.
fn shielded() -> Vec<u8> {
    let mut body = String::new();
    for statement in 0..15_000u32 {
        if statement % 1500 == 700 {
            body.push_str("(drop (call $fork))\n");
        } else {
            body.push_str(&format!(
                "(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))\n"
            ));
        }
    }
    wat::parse_str(format!(
        r#"(module
            (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) (local $acc i32)
              (block $caught (try_table (catch_all $caught) {body}))
              (local.get $acc))
            (func (export "_start") (call $log (call $work))))"#
    ))
    .expect("the fixture parses")
}

/// A fresh directory for one test's files.
fn scratch(name: &str) -> PathBuf {
    let directory = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::create_dir_all(&directory).expect("scratch directory");
    directory
}

/// Runs `wafflify transform` on `input` into `output` with `flags`, and returns whether it
/// succeeded and what it printed to standard error.
fn transform(input: &Path, output: &Path, flags: &[&str]) -> (bool, String) {
    let run = Command::new(env!("CARGO_BIN_EXE_wafflify"))
        .arg("transform")
        .arg(input)
        .arg("-o")
        .arg(output)
        .arg("--json")
        .args(flags)
        .output()
        .expect("wafflify runs");
    (
        run.status.success(),
        String::from_utf8_lossy(&run.stderr).into_owned(),
    )
}

#[test]
fn a_breach_fails_and_writes_nothing_unless_allowed() {
    let directory = scratch("cutoff-gate");
    let input = directory.join("shielded.wasm");
    std::fs::write(&input, shielded()).expect("input written");

    let refused = directory.join("refused.wasm");
    let (succeeded, stderr) = transform(&input, &refused, &[]);
    assert!(!succeeded, "a breach must fail the command");
    assert!(stderr.contains("--allow-over-cutoff"), "{stderr}");
    assert!(!refused.exists(), "a refused module must not be written");

    let allowed = directory.join("allowed.wasm");
    let (succeeded, stderr) = transform(&input, &allowed, &["--allow-over-cutoff"]);
    assert!(succeeded, "{stderr}");
    let written = std::fs::read(&allowed).expect("the allowed module is written");
    assert!(written.starts_with(b"\0asm"));
}
