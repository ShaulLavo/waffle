#![cfg(not(target_os = "wasi"))]

use std::{
    collections::HashSet,
    fs::{self, File},
    io::{ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

const HEAD_USAGE_CORPUS: &str = include_str!("../../../fixtures/gnu-usage-contracts/corpus.tsv");

struct Scratch(PathBuf);

impl Scratch {
    fn new(label: &str) -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "waffle-utilities-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run_bin(binary: &str, args: &[&str], input: &[u8], cwd: &Path) -> Output {
    let mut child = Command::new(binary)
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(mut stdin) = child.stdin.take() {
        let result = stdin.write_all(input);
        if let Err(err) = result {
            assert_eq!(err.kind(), ErrorKind::BrokenPipe);
        }
    }
    child.wait_with_output().unwrap()
}

fn decode_hex(hex: &str) -> Vec<u8> {
    if hex == "-" {
        return Vec::new();
    }
    assert!(hex.is_ascii() && hex.len().is_multiple_of(2));
    (0..hex.len())
        .step_by(2)
        .map(|offset| u8::from_str_radix(&hex[offset..offset + 2], 16).unwrap())
        .collect()
}

#[test]
fn upstream_head_counts_lines_bytes_and_binary_data() {
    let scratch = Scratch::new("head-basic");
    for (args, input, expected) in [
        (vec!["-n2"], &b"one\ntwo\nthree"[..], &b"one\ntwo\n"[..]),
        (vec!["--bytes=3"], &b"\xff\0abc\n"[..], &b"\xff\0a"[..]),
        (vec!["-1"], &b"one\ntwo\n"[..], &b"one\n"[..]),
        (
            vec!["-n", "-1"],
            &b"one\ntwo\nthree"[..],
            &b"one\ntwo\n"[..],
        ),
        (vec!["-c", "-2"], &b"abcdef"[..], &b"abcd"[..]),
        (vec!["-z", "-n1"], &b"one\0two\0"[..], &b"one\0"[..]),
        (vec!["-c", "1KB"], &b"abc"[..], &b"abc"[..]),
    ] {
        let output = run_bin(env!("CARGO_BIN_EXE_head"), &args, input, &scratch.0);
        assert!(output.status.success(), "{args:?}: {output:?}");
        assert_eq!(output.stdout, expected, "{args:?}");
        assert!(output.stderr.is_empty(), "{args:?}: {output:?}");
    }
}

#[test]
fn upstream_head_reports_real_argument_errors_and_version() {
    let scratch = Scratch::new("head-meta");
    for args in [
        vec!["-n"],
        vec!["--lines=oops"],
        vec!["-c", "1J"],
        vec!["--not-an-option"],
    ] {
        let output = run_bin(env!("CARGO_BIN_EXE_head"), &args, b"", &scratch.0);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
    }
    let help = run_bin(env!("CARGO_BIN_EXE_head"), &["--help"], b"", &scratch.0);
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("--lines"));
    let version = run_bin(env!("CARGO_BIN_EXE_head"), &["--version"], b"", &scratch.0);
    assert!(version.status.success());
    assert!(String::from_utf8_lossy(&version.stdout).contains("0.13.0"));
}

#[test]
fn head_matches_additive_gnu_usage_contracts() {
    let scratch = Scratch::new("head-usage");
    let mut names = HashSet::new();
    let mut count = 0;
    for line in HEAD_USAGE_CORPUS
        .lines()
        .filter(|line| !line.starts_with('#'))
    {
        let row: Vec<&str> = line.split('\t').collect();
        assert_eq!(row.len(), 9, "corpus row columns: {line}");
        assert!(names.insert(row[0]), "duplicate corpus name: {}", row[0]);
        if row[1] != "head" {
            continue;
        }
        let args: Vec<String> = row[2]
            .split(':')
            .filter(|arg| !arg.is_empty())
            .map(|arg| String::from_utf8(decode_hex(arg)).unwrap())
            .collect();
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let input = decode_hex(row[4]);
        fs::write(scratch.0.join("input"), &input).unwrap();
        let stdin_bytes = if row[3] == "stdin" { &input[..] } else { b"" };
        let output = run_bin(
            env!("CARGO_BIN_EXE_head"),
            &arg_refs,
            stdin_bytes,
            &scratch.0,
        );
        assert_eq!(
            output.status.code(),
            Some(row[6].parse().unwrap()),
            "{}: status",
            row[0]
        );
        assert_eq!(output.stdout, decode_hex(row[7]), "{}: stdout", row[0]);
        assert_eq!(output.stderr, decode_hex(row[8]), "{}: stderr", row[0]);
        count += 1;
    }
    assert_eq!(count, 12, "head corpus case count");
}

#[test]
fn head_seekable_stdin_continuation_respects_nonzero_offsets_on_large_files() {
    let scratch = Scratch::new("head-seek-large");
    let path = scratch.0.join("large.txt");
    let mut payload = Vec::from(&b"0000\n"[..]);
    for _ in 0..20_000 {
        payload.extend_from_slice(b"aaaa\n");
    }
    payload.extend_from_slice(b"last\n");
    fs::write(&path, &payload).unwrap();

    // Negative line count starting from offset 5 (> 64 KiB seekable path).
    let mut file = File::open(&path).unwrap();
    file.seek(SeekFrom::Start(5)).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_head"))
        .args(["-n", "-1"])
        .stdin(Stdio::from(file.try_clone().unwrap()))
        .output()
        .unwrap();
    assert!(out.status.success());
    assert_eq!(out.stdout.len(), 20_000 * 5);
    assert!(out.stdout.starts_with(b"aaaa\n"));
    let mut rest = Vec::new();
    file.read_to_end(&mut rest).unwrap();
    assert_eq!(rest, b"last\n");

    // Negative byte count starting from offset 5 (> 64 KiB seekable path).
    let mut file = File::open(&path).unwrap();
    file.seek(SeekFrom::Start(5)).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_head"))
        .args(["-c", "-5"])
        .stdin(Stdio::from(file.try_clone().unwrap()))
        .output()
        .unwrap();
    assert!(out.status.success());
    assert_eq!(out.stdout.len(), 20_000 * 5);
    assert!(out.stdout.starts_with(b"aaaa\n"));
    let mut rest = Vec::new();
    file.read_to_end(&mut rest).unwrap();
    assert_eq!(rest, b"last\n");
}

#[test]
fn cat_mkdir_seq_tail_work_in_non_root_cwd_natively() {
    let scratch = Scratch::new("non-root");
    let sub = scratch.0.join("nested");
    fs::create_dir(&sub).unwrap();

    let mk = run_bin(
        env!("CARGO_BIN_EXE_mkdir"),
        &["-p", "-m", "0755", "a/b"],
        b"",
        &sub,
    );
    assert!(mk.status.success(), "{mk:?}");
    assert!(sub.join("a/b").is_dir());

    fs::write(sub.join("a/b/data"), b"one\ntwo\nthree\0").unwrap();
    let cat = run_bin(env!("CARGO_BIN_EXE_cat"), &["a/b/data"], b"", &sub);
    assert!(cat.status.success());
    assert_eq!(cat.stdout, b"one\ntwo\nthree\0");

    let tail = run_bin(env!("CARGO_BIN_EXE_tail"), &["-n2", "a/b/data"], b"", &sub);
    assert!(tail.status.success());
    assert_eq!(tail.stdout, b"two\nthree\0");

    let seq = run_bin(env!("CARGO_BIN_EXE_seq"), &["-w", "8", "10"], b"", &sub);
    assert!(seq.status.success());
    assert_eq!(seq.stdout, b"08\n09\n10\n");
}
