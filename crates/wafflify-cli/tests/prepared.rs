//! A prepared program end to end (S4 §8.4): `wafflify process --receipt` prepares a module, and
//! the runtime's prepared load path, run under Bun, parses the receipt, compiles the module
//! without the rewrite and binds a symbol sidecar through the receipt's function map.
//!
//! The names the runtime gives each output function are checked against the fork transform's own
//! name section, which names each rewind copy after its function, so the map is checked against
//! an account that doesn't use it. The runtime's continuation ABI is checked against
//! `wafflify abi --json`.

use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use wafflify::runtime::{OUTLINED_SUFFIX, RESUME_BODY_SUFFIX, REWIND_COPY_SUFFIX};
use wasmparser::{KnownCustom, Name, Parser, Payload, TypeRef};

const CHECK: &str = "packages/waffle/tests/fixtures/prepared-check.ts";

const FORK: &str = r#"(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (func $work (result i32)
      (local i32)
      (loop $l
        (br_if $l (i32.lt_u (local.tee 0 (i32.add (local.get 0) (i32.const 1))) (i32.const 3))))
      (call $suspend (i32.const 1024) (i32.const 65536)))
    (func $outer (result i32) (call $work))
    (func $plain (result i32) (i32.const 9))
    (func $main (export "_start") (drop (call $outer)) (drop (call $plain))))"#;

const ORDINARY: &str = r#"(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (func $main (export "_start") (loop $l (br_if $l (i32.const 0))) (call $helper))
    (func $helper))"#;

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn scratch(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join("prepared")
        .join(name);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn run(command: &mut Command) -> String {
    let output = command.output().expect("the command starts");
    assert!(
        output.status.success(),
        "{command:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

/// Function names from `module`'s name section, by index, and its function import count.
fn names(module: &[u8]) -> (u32, BTreeMap<u32, String>) {
    let mut imported = 0;
    let mut names = BTreeMap::new();
    for payload in Parser::new(0).parse_all(module) {
        match payload.unwrap() {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    imported += u32::from(matches!(import.unwrap().ty, TypeRef::Func(_)));
                }
            }
            Payload::CustomSection(reader) => {
                let KnownCustom::Name(section) = reader.as_known() else {
                    continue;
                };
                for subsection in section.into_iter().flatten() {
                    let Name::Function(map) = subsection else {
                        continue;
                    };
                    for naming in map.into_iter().flatten() {
                        names.insert(naming.index, String::from(naming.name));
                    }
                }
            }
            _ => {}
        }
    }
    (imported, names)
}

fn definitions(module: &[u8]) -> u32 {
    Parser::new(0)
        .parse_all(module)
        .find_map(|payload| match payload.unwrap() {
            Payload::FunctionSection(reader) => Some(reader.count()),
            _ => None,
        })
        .unwrap_or(0)
}

/// Prepares `wat`, loads it through the runtime and returns the runtime's report and the names
/// the transform (or, for a module without the intrinsic, the source) gives each output function.
fn prepare_and_load(name: &str, wat: &str, fork: bool) -> (Value, Vec<Option<String>>) {
    let dir = scratch(name);
    let source = wat::parse_str(wat).unwrap();
    let input = dir.join("source.wasm");
    std::fs::write(&input, &source).unwrap();
    let (prepared, receipt) = (dir.join("prepared.wasm"), dir.join("receipt.json"));
    let cli = env!("CARGO_BIN_EXE_wafflify");
    run(Command::new(cli)
        .arg("process")
        .arg(&input)
        .arg("-o")
        .arg(&prepared)
        .args(["--json", "--receipt"])
        .arg(&receipt));
    let (imported, source_names) = names(&source);
    let definitions: Vec<Option<&String>> = (imported..imported + definitions(&source))
        .map(|index| source_names.get(&index))
        .collect();
    let sidecar = serde_json::json!({ "importedFunctions": imported, "names": definitions });
    let sidecar_path = dir.join("source-names.json");
    std::fs::write(&sidecar_path, sidecar.to_string()).unwrap();
    let bun = std::env::var("WAFFLIFY_BUN").unwrap_or_else(|_| String::from("bun"));
    let report = run(Command::new(bun)
        .current_dir(repository())
        .arg(CHECK)
        .arg(&prepared)
        .arg(&receipt)
        .arg(&sidecar_path));
    let report: Value = serde_json::from_str(&report).unwrap();
    // Before instrumentation: the transform's output, whose names follow its own renumbering,
    // or the source itself. Instrumentation adds one import, so its definitions sit one higher.
    let before = if fork {
        let transformed = dir.join("transformed.wasm");
        run(Command::new(cli)
            .arg("transform")
            .arg(&input)
            .arg("-o")
            .arg(&transformed)
            .arg("--json"));
        std::fs::read(transformed).unwrap()
    } else {
        source.clone()
    };
    let (before_imported, before_names) = names(&before);
    let known: Vec<&String> = definitions.iter().flatten().copied().collect();
    let lookups = report["lookups"].as_array().unwrap().len() as u32;
    let expected = (0..lookups)
        .map(|output| {
            let index = output
                .checked_sub(1)
                .filter(|index| *index >= before_imported)?;
            let named = before_names.get(&index)?;
            let base = source_name(named);
            known
                .contains(&&String::from(base))
                .then(|| String::from(base))
        })
        .collect();
    (report, expected)
}

/// A transform output function's name without a rewind copy's, a resume body's or an outlined
/// function's suffix.
fn source_name(named: &str) -> &str {
    if let Some((base, _)) = named.split_once(OUTLINED_SUFFIX) {
        return base;
    }
    [REWIND_COPY_SUFFIX, RESUME_BODY_SUFFIX]
        .iter()
        .find_map(|suffix| named.strip_suffix(suffix))
        .unwrap_or(named)
}

fn lookups(report: &Value) -> Vec<Option<String>> {
    report["lookups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().map(String::from))
        .collect()
}

#[test]
fn the_runtime_loads_a_prepared_fork_module_and_names_its_copies() {
    let (report, expected) = prepare_and_load("fork", FORK, true);
    assert_eq!(report["revision"], wafflify::REVISION);
    let abi = run(Command::new(env!("CARGO_BIN_EXE_wafflify")).args(["abi", "--json"]));
    assert_eq!(
        report["continuationAbi"],
        serde_json::from_str::<Value>(&abi).unwrap()
    );
    let names = lookups(&report);
    assert_eq!(names, expected);
    // The copies are named after their functions: `$work` and `$outer` appear twice.
    for function in ["work", "outer"] {
        let count = names
            .iter()
            .flatten()
            .filter(|name| *name == function)
            .count();
        assert_eq!(count, 2, "{function} in {names:?}");
    }
    assert_eq!(
        names
            .iter()
            .flatten()
            .filter(|name| *name == "plain")
            .count(),
        1
    );
}

#[test]
fn the_runtime_loads_a_prepared_ordinary_module() {
    let (report, expected) = prepare_and_load("ordinary", ORDINARY, false);
    let names = lookups(&report);
    assert_eq!(names, expected);
    assert_eq!(names.iter().flatten().count(), 2, "{names:?}");
}
