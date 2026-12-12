//! S4 G2b. See dash/README.md for the fixture build.
#[path = "dash/host.rs"]
mod host;
#[path = "dash/instrument.rs"]
mod instrument;
mod oracle;

use host::{Host, Process};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use wafflify::abi::{self, Mode};
use wasmtime::{Instance, InstancePre, Module, Store};

const FORK_ROWS: &[(&str, &str)] = &[
    (
        "pipeline-read",
        r#"echo hello | { read x; echo "got $x"; }"#,
    ),
    (
        "pipeline-3",
        "echo 1 | { read a; echo $((a+1)); } | { read b; echo $((b+1)); }",
    ),
    ("command-subst", r#"x=$(echo inner); echo "x=$x""#),
    ("nested-subst", "echo $(echo $(echo deep) er)"),
    ("subshell-status", "( exit 3 ); echo $?"),
    (
        "subshell-isolation",
        "a=1; ( a=2; echo sub $a ); echo parent $a",
    ),
    (
        "subst-loop",
        "i=0; while [ $i -lt 3 ]; do x=$(echo $i); i=$((i+1)); done; echo $i $x",
    ),
    (
        "function-in-pipeline",
        r#"f() { echo "in f $1"; }; f 7 | { read l; echo "[$l]"; }"#,
    ),
    (
        "subshell-trap",
        "( trap 'echo sub-exit' EXIT; echo body ); echo after",
    ),
    (
        "pipeline-status",
        "true | false; echo $?; false | true; echo $?",
    ),
    (
        "subshell-set-e",
        "( set -e; false; echo unreachable ); echo $?",
    ),
    (
        "deep-nesting",
        "echo $( (echo a | { read v; echo $( (echo $v$v) ); }) )",
    ),
    (
        "function-return",
        "f() { echo $1; return 29; }; f first; echo $?",
    ),
    (
        "recursion",
        "f() { echo $1; [ $1 = 0 ] || f $(($1-1)); echo $1; }; f 4",
    ),
    (
        "exit-trap",
        "trap 'echo exit=$?' EXIT; echo before; exit 17",
    ),
    (
        "remove-trap",
        "trap 'echo wrong' EXIT; trap - EXIT; echo ok",
    ),
    ("read-eof", "read x || echo eof"),
    ("heredoc", "read a b <<EOF\none two three\nEOF\necho $b $a"),
    (
        "quoted-heredoc",
        "read -r x <<'END'\n$HOME\\test\nEND\necho \"$x\"",
    ),
    (
        "expanded-heredoc",
        "n=7; read x <<EOF\n$((n+3))\nEOF\necho $x",
    ),
    (
        "loop",
        "i=0; while [ $i -lt 5 ]; do echo $i; i=$((i+1)); done",
    ),
    ("arithmetic", "x=4; echo $((x*=3)) $((x%5)); echo $x"),
    ("stderr", "echo first; echo second >&2; echo third; exit 42"),
    ("bytes", "printf 'a\\000b'; printf 'err' >&2"),
    ("nonzero", "exit 255"),
    ("errexit", "set -e; echo prefix; false; echo unreachable"),
];

#[derive(Debug, Default, PartialEq, Eq)]
struct Output {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    status: i32,
}

#[derive(Clone)]
struct Image {
    memory: Arc<[u8]>,
    arena: i32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Capture {
    Fork,
    EverySyscall,
}

struct Program {
    module: Module,
    capture: Capture,
}

type Guest = Store<oracle::Host>;

fn restore(store: &mut Guest, instance: Instance, image: &Image) {
    let memory = instance
        .get_memory(&mut *store, oracle::MEMORY_EXPORT)
        .unwrap();
    let extra = image.memory.len() - memory.data_size(&*store);
    memory
        .grow(
            &mut *store,
            extra as u64 / u64::from(wafflify::runtime::PAGE_BYTES),
        )
        .unwrap();
    memory.data_mut(&mut *store).copy_from_slice(&image.memory);
    instance
        .get_typed_func::<i32, ()>(&mut *store, abi::REWIND_EXPORT)
        .unwrap()
        .call(store, image.arena)
        .unwrap();
}

/// Each invocation owns one store. Its only guest input after the first call is the image.
fn step(
    pre: &InstancePre<oracle::Host>,
    host: &Mutex<Host>,
    image: Option<&Image>,
    fuel: &mut u64,
    capture: Capture,
) -> Option<Image> {
    let mut store = Store::new(pre.module().engine(), oracle::Host::default());
    store.set_fuel(*fuel).unwrap();
    let instance = pre.instantiate(&mut store).unwrap();
    let before = host.lock().unwrap().trace.len();
    if let Some(image) = image {
        restore(&mut store, instance, image);
    }
    let result = instance
        .get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)
        .unwrap()
        .call(&mut store, ());
    let read = |store: &mut Guest, name| {
        instance
            .get_typed_func::<(), i32>(&mut *store, name)
            .unwrap()
            .call(store, ())
            .unwrap()
    };
    let mode = read(&mut store, abi::STATE_EXPORT) as u32;
    let mut state = host.lock().unwrap();
    if let Err(error) = result {
        assert!(
            state.exit.is_some(),
            "guest failed after {} syscalls: {error:?}",
            state.trace.len()
        );
    }
    if capture == Capture::EverySyscall {
        assert_eq!(
            state.trace.len() - before,
            usize::from(image.is_some()),
            "one syscall per fresh rewind"
        );
    }
    if mode == Mode::Normal.value() {
        state.exit.get_or_insert(0);
        return None;
    }
    assert_eq!(mode, Mode::Captured.value());
    assert!(state.exit.is_none());
    drop(state);
    let arena = read(&mut store, abi::ARENA_EXPORT);
    *fuel = store.get_fuel().unwrap();
    let memory = instance
        .get_memory(&mut store, oracle::MEMORY_EXPORT)
        .unwrap()
        .data(&store)
        .into();
    Some(Image { memory, arena })
}

fn run(program: &Program, script: &str) -> (Output, Vec<String>) {
    let host = Arc::new(Mutex::new(Host::new(script)));
    let pre = host::link(&program.module, &host);
    let mut parents: Vec<(Process, Image)> = Vec::new();
    let mut image = None;
    let mut fuel = oracle::TRANSFORMED_FUEL;
    loop {
        image = step(&pre, &host, image.as_ref(), &mut fuel, program.capture);
        let mut state = host.lock().unwrap();
        if state.forking {
            let captured = image.as_ref().expect("fork must capture");
            parents.push((state.fork(), captured.clone()));
            continue;
        }
        let Some(status) = state.exit.take() else {
            continue;
        };
        let Some((parent, saved)) = parents.pop() else {
            state.output.status = status;
            assert!(!state.trace.is_empty());
            return (
                std::mem::take(&mut state.output),
                std::mem::take(&mut state.trace),
            );
        };
        state.reap(parent, status);
        image = Some(saved);
    }
}

fn compile(input: &[u8], capture: Capture) -> Program {
    let instrumented;
    let wasm = match capture {
        Capture::Fork => input,
        Capture::EverySyscall => {
            instrumented = instrument::at_syscalls(input);
            &instrumented
        }
    };
    let processed = wafflify::process(wasm, &Default::default()).expect("wafflify process");
    assert!(processed.fork.is_some());
    let engine = oracle::engine();
    let module = Module::new(&engine.transformed, processed.bytes).unwrap();
    Program { module, capture }
}

// Exercise the syscall instrumentation and driver even on hosts without the SDK.
// The first call writes into memory. Its result is live underneath the next call.
const SMOKE: &str = r#"(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "runtime_proc" "fork_resume" (func (result i32)))
    (import "runtime_proc" "cwd" (func $cwd (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 2)
    (global (export "__waffle_fork_arena") i32 (i32.const 1024))
    (func (export "_start")
        i32.const 16 i32.const 1 call $cwd
        i32.const 16 i32.load8_u i32.add call $exit))"#;

#[test]
fn fresh_syscalls_preserve_arguments_and_memory() {
    let wasm = wat::parse_str(SMOKE).unwrap();
    let (output, trace) = run(&compile(&wasm, Capture::EverySyscall), "");
    assert_eq!(trace.len(), 2);
    assert_eq!(output.status, i32::from(b'/') + 1);
}

fn native(dir: &Path, script: &str) -> Output {
    let plain = Command::new(dir.join("dash"))
        .args(["-c", script])
        .env_clear()
        .output()
        .unwrap();
    Output {
        stdout: plain.stdout,
        stderr: plain.stderr,
        status: plain.status.code().unwrap(),
    }
}

/// G2a checks both CLI variants, then supplies the actual bytes from the
/// checkpoint-only run. No checked-in goldens or prior run can stand in for it.
fn fork_free(dir: &Path) -> Vec<(String, Output)> {
    let tool = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/wafflify-differential.ts");
    let results = Command::new("node")
        .arg(tool)
        .arg("test")
        .arg(dir)
        .arg("dash")
        .stderr(Stdio::inherit())
        .output()
        .expect("Node 26 and the dash differential");
    assert!(results.status.success(), "G2a failed: {}", results.status);
    type Control = (String, i32, Vec<u8>, Vec<u8>);
    serde_json::Deserializer::from_slice(&results.stdout)
        .into_iter::<Control>()
        .map(|row| {
            let (script, status, stdout, stderr) = row.expect("dash control result");
            (
                script,
                Output {
                    status,
                    stdout,
                    stderr,
                },
            )
        })
        .collect()
}

fn check_row(script: &str, expected: Output, control: &Program, test: &Program) -> usize {
    let (baseline, calls) = run(control, script);
    let (actual, rewound) = run(test, script);
    assert_eq!(
        baseline, expected,
        "fork-only dash differs from the reference"
    );
    assert_eq!(
        actual, expected,
        "round-trip dash differs from the reference"
    );
    assert_eq!(rewound, calls, "round trips changed the syscall sequence");
    calls.len()
}

#[test]
#[ignore = "build dash with tools/wafflify-differential.ts and set DASH_FIXTURES"]
fn every_syscall_rewinds_in_a_fresh_instance() {
    let dir = PathBuf::from(std::env::var_os("DASH_FIXTURES").expect("see tests/dash/README.md"));
    let wasm = std::fs::read(dir.join("dash.wasm")).unwrap();
    let rows = fork_free(&dir);
    assert!(rows.len() >= 48, "missing G2a controls");
    let total = rows.len() + FORK_ROWS.len();
    let control = compile(&wasm, Capture::Fork);
    let test = compile(&wasm, Capture::EverySyscall);
    let mut failures = Vec::new();
    let mut check = |name: &str, script: &str, expected| {
        eprintln!("running {name}");
        let row = || check_row(script, expected, &control, &test);
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(row)) {
            Ok(calls) => eprintln!("ok {name}: {calls} rewinds"),
            Err(_) => failures.push(name.to_owned()),
        }
    };
    for (script, expected) in rows {
        check(&script, &script, expected);
    }
    for &(name, script) in FORK_ROWS {
        check(name, script, native(&dir, script));
    }
    eprintln!("{} of {total} rows passed", total - failures.len());
    assert!(failures.is_empty(), "failed rows: {}", failures.join(", "));
}
