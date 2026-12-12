//! The interrupt pass against the TypeScript rewriter it ports (S4 §8.2), run by Bun as an
//! oracle (`packages/waffle/tests/fixtures/interrupt-oracle.ts`).
//!
//! On every module the rewriter accepts, the pass must accept it too and produce the same bytes.
//! On a module the rewriter refuses by its own rules, the pass must refuse it for the same reason;
//! only a refusal by the engine's validator, which is the host's, may go unmatched. Where
//! wasmparser refuses an encoding that an engine accepts, the fixture names both refusals. On fork
//! modules the pass also writes the fork transform's branch hints, which the rewriter drops; the
//! comparison removes that one section, and checks that the hints name the input's hinted
//! branches.
//!
//! `WAFFLIFY_BUN` names the Bun binary (default `bun`). `WAFFLIFY_FUZZ_CASES` and
//! `WAFFLIFY_FUZZ_SEED` widen the generated runs.

mod common;
mod oracle;
mod sweep;

use arbitrary::Unstructured;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use sweep::{Applied, Pass, Sweep};
use wafflify::hints::BRANCH_HINT_SECTION;
use wafflify::interrupt::{self, InterruptOptions, Policy, Profile, signatures};
use wafflify::{TransformError, TransformOptions, transform};
use wasm_encoder::reencode::Reencode;
use wasmparser::{KnownCustom, Operator, Parser, Payload};

const ORACLE: &str = "packages/waffle/tests/fixtures/interrupt-oracle.ts";
const STATUS_REWRITTEN: u8 = 0;
const STATUS_REFUSED: u8 = 1;
const STATUS_FACTS: u8 = 2;
const GENERATED_CASES: u64 = 600;
const FORK_CASES: u64 = 200;
const CASE_BYTES: usize = 8192;

/// The rewriter, running in Bun.
struct Rewriter {
    child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Rewriter {
    fn start() -> Rewriter {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let bun = std::env::var("WAFFLIFY_BUN").unwrap_or_else(|_| String::from("bun"));
        let mut child = Command::new(&bun)
            .arg(root.join(ORACLE))
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap_or_else(|error| panic!("the differential test runs `{bun}`: {error}"));
        let stdin = BufWriter::new(child.stdin.take().expect("piped stdin"));
        let stdout = BufReader::new(child.stdout.take().expect("piped stdout"));
        Rewriter {
            child,
            stdin,
            stdout,
        }
    }

    fn request(&mut self, header: &str, module: &[u8]) -> (u8, Vec<u8>) {
        for frame in [header.as_bytes(), module] {
            let length = u32::try_from(frame.len()).expect("frame fits a u32");
            self.stdin.write_all(&length.to_le_bytes()).unwrap();
            self.stdin.write_all(frame).unwrap();
        }
        self.stdin.flush().unwrap();
        let mut status = [0u8; 1];
        let mut length = [0u8; 4];
        self.stdout.read_exact(&mut status).unwrap();
        self.stdout.read_exact(&mut length).unwrap();
        let mut payload = vec![0u8; u32::from_le_bytes(length) as usize];
        self.stdout.read_exact(&mut payload).unwrap();
        (status[0], payload)
    }

    fn rewrite(&mut self, module: &[u8], options: &InterruptOptions) -> Result<Vec<u8>, String> {
        let header = format!(
            r#"{{"profile":"{}","interval":{},"policy":"{}"}}"#,
            options.profile.name(),
            options.interval,
            options.policy.name()
        );
        match self.request(&header, module) {
            (STATUS_REWRITTEN, bytes) => Ok(bytes),
            (STATUS_REFUSED, message) => Err(String::from_utf8_lossy(&message).into_owned()),
            (status, _) => panic!("oracle answered status {status}"),
        }
    }
}

impl Drop for Rewriter {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// How one module came out of both passes.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Clone, Copy)]
enum Outcome {
    /// Both rewrote it, to the same bytes.
    Same,
    /// Both refused it: for the same reason, or with a validator's reason on either side. The
    /// pass enforces the rewriter's feature list through wasmparser's validator, so the rewriter's
    /// opcode rules surface there as validation errors.
    BothRefused,
    /// Only the engine's validator refused it, in TypeScript: wasmparser and the engine may
    /// disagree on validity, never on the rewriter's own rules.
    OnlyTypeScriptRefused,
}

/// The TypeScript rewriter's refusals that come from the engine's `WebAssembly.validate`, not
/// from its own rules.
const ENGINE_REFUSALS: [&str; 2] = [
    "Cannot instrument WebAssembly: original module is not valid WebAssembly",
    "Cannot instrument WebAssembly: rewritten module failed validation",
];

fn engine_refused(reason: &str) -> bool {
    ENGINE_REFUSALS.contains(&reason)
}

/// The pass's refusals that come from wasmparser's validator, with its message after the colon.
const VALIDATOR_REFUSAL: &str =
    "Cannot instrument WebAssembly: original module is not valid WebAssembly: ";

/// Compares one module under `options`. `Err` names a difference.
fn compare(
    rewriter: &mut Rewriter,
    module: &[u8],
    options: &InterruptOptions,
) -> Result<Outcome, String> {
    let expected = rewriter.rewrite(module, options);
    let actual = interrupt::instrument(module, options, &[]);
    match (expected, actual) {
        (Ok(expected), Ok(actual)) if expected == actual.bytes => Ok(Outcome::Same),
        (Ok(expected), Ok(actual)) => Err(format!(
            "outputs differ: {} bytes from TypeScript, {} from Rust, first at {:?}",
            expected.len(),
            actual.bytes.len(),
            first_difference(&expected, &actual.bytes)
        )),
        (Ok(_), Err(error)) => Err(format!("only Rust refused: {error}")),
        (Err(expected), Err(actual))
            if engine_refused(&expected)
                || actual.to_string().starts_with(VALIDATOR_REFUSAL)
                || expected == actual.to_string() =>
        {
            Ok(Outcome::BothRefused)
        }
        (Err(expected), Err(actual)) => Err(format!(
            "refused for different reasons: \"{expected}\" in TypeScript, \"{actual}\" in Rust"
        )),
        (Err(expected), Ok(_)) if engine_refused(&expected) => Ok(Outcome::OnlyTypeScriptRefused),
        (Err(expected), Ok(_)) => Err(format!("only TypeScript refused: {expected}")),
    }
}

fn first_difference(left: &[u8], right: &[u8]) -> Option<usize> {
    left.iter()
        .zip(right)
        .position(|(a, b)| a != b)
        .or((left.len() != right.len()).then_some(left.len().min(right.len())))
}

fn options(profile: Profile, interval: u32, policy: Policy) -> InterruptOptions {
    InterruptOptions {
        profile,
        interval,
        policy,
    }
}

/// The port names the rewriter revision it matches, so a change to the rewriter fails here until
/// the port follows; the interval and the `runtime_proc` table are the rewriter's too.
#[test]
fn revision_interval_and_signatures_match_typescript() {
    let mut rewriter = Rewriter::start();
    let (status, facts) = rewriter.request(r#"{"facts":true}"#, &[]);
    assert_eq!(status, STATUS_FACTS);
    let facts: serde_json::Value = serde_json::from_slice(&facts).unwrap();
    assert_eq!(facts["revision"], interrupt::REWRITER_REVISION);
    assert_eq!(facts["interval"], interrupt::INTERVAL);
    let code = |ty: &wasmparser::ValType| match ty {
        wasmparser::ValType::I32 => 0x7f,
        wasmparser::ValType::I64 => 0x7e,
        other => panic!("unexpected value type {other:?}"),
    };
    let rust: Vec<serde_json::Value> = signatures::RUNTIME_PROC_SIGNATURES
        .iter()
        .map(|signature| {
            serde_json::json!({
                "name": signature.name,
                "params": signature.params.iter().map(code).collect::<Vec<_>>(),
                "results": signature.results.iter().map(code).collect::<Vec<_>>(),
            })
        })
        .collect();
    assert_eq!(serde_json::Value::Array(rust), facts["signatures"]);
}

/// What the pass does with a fixture, under the ordinary and the supervised profile: rewrite it,
/// or refuse it for a reason that starts with the one given.
#[derive(Debug, Clone, Copy)]
enum Expect {
    Rewritten,
    Refused(&'static str),
    /// Both refuse it, each for its own reason: the pass for the first, the rewriter for the
    /// second.
    RefusedApart(&'static str, &'static str),
}

use Expect::{Refused, RefusedApart, Rewritten};

const NO_SHARED_MEMORY: &str =
    "supervised threads require one imported shared env.memory with a maximum";
/// Rewritten as an ordinary guest; a supervised thread needs a shared memory it doesn't have.
const ORDINARY_ONLY: [Expect; 2] = [Rewritten, Refused(NO_SHARED_MEMORY)];

/// The rewriter's wording for a type outside its one-byte lists.
const VALUE_TYPE: &str = "unsupported value type (GC or typed reference)";
const REFERENCE_TYPE: &str = "unsupported typed reference or GC heap type";
const BLOCK_TYPE: &str = "unsupported block type (GC or typed reference)";

const fn both(expect: Expect) -> [Expect; 2] {
    [expect, expect]
}

/// Hand-written modules for each rule the rewriter has, under each profile and policy.
const FIXTURES: &[(&str, &str, [Expect; 2])] = &[
    ("empty", "(module)", ORDINARY_ONLY),
    (
        "loops and calls",
        r#"(module
            (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
            (memory (export "memory") 1)
            (global $g (mut i32) (i32.const 7))
            (table 4 funcref)
            (elem (i32.const 0) func $a $b)
            (elem declare func $b)
            (func $a (export "_start")
              (local i32)
              (loop $l (local.set 0 (i32.add (local.get 0) (i32.const 1)))
                (br_if $l (i32.lt_u (local.get 0) (i32.const 10))))
              (call $b) (drop (ref.func $b)) (call $exit (i32.const 0)))
            (func $b (block (loop (br 1)))))"#,
        ORDINARY_ONLY,
    ),
    (
        "defined start",
        r#"(module (global (mut i32) (i32.const 0)) (func $s (global.set 0 (i32.const 1))) (start $s))"#,
        ORDINARY_ONLY,
    ),
    (
        "imported start",
        r#"(module (import "env" "init" (func $init)) (start $init) (func (export "f")))"#,
        ORDINARY_ONLY,
    ),
    (
        "element and data forms",
        r#"(module
            (memory 1)
            (table $t 4 funcref)
            (table $u 4 externref)
            (global $f funcref (ref.func $a))
            (func $a)
            (func $b (result i32) (i32.const 3))
            (elem (i32.const 0) $a)
            (elem (table $t) (i32.const 1) func $b)
            (elem func $a $b)
            (elem declare func $a)
            (elem (i32.const 2) funcref (ref.func $a) (ref.null func))
            (elem (table $t) (i32.const 3) funcref (ref.func $b))
            (elem funcref (ref.func $a) (item ref.func $b))
            (elem declare funcref (ref.func $b))
            (elem (table $u) (i32.const 0) externref (ref.null extern))
            (data (i32.const 0) "abc")
            (data $p "passive")
            (data (memory 0) (i32.const 8) "def")
            (func (export "use") (memory.init $p (i32.const 0) (i32.const 0) (i32.const 1)) (data.drop $p)))"#,
        ORDINARY_ONLY,
    ),
    (
        "exceptions and tail calls",
        r#"(module
            (import "env" "tag" (tag $i))
            (tag $e (param i32))
            (export "e" (tag $e))
            (func $thrower (throw $e (i32.const 1)))
            (func $tail (return_call $thrower))
            (func (export "f") (result i32)
              (block $h (result i32 exnref)
                (try_table (catch_ref $e $h) (call $tail))
                (return (i32.const 0)))
              (drop) (return))
            (func (param exnref) (throw_ref (local.get 0))))"#,
        ORDINARY_ONLY,
    ),
    (
        "runtime_proc imports",
        r#"(module
            (import "runtime_proc" "getpid" (func (result i32)))
            (import "runtime_proc" "fd_reopen" (func (param i32 i32 i32 i64 i32) (result i32)))
            (func (export "f")))"#,
        ORDINARY_ONLY,
    ),
    (
        "public thread identity at start",
        r#"(module
            (import "env" "memory" (memory 1 2 shared))
            (import "runtime_proc" "thread_id" (func $tid (result i32)))
            (func $s (drop (call $tid))) (start $s))"#,
        both(Rewritten),
    ),
    (
        "wrong thread identity result",
        r#"(module (import "runtime_proc" "thread_id" (func (result i64))))"#,
        both(Refused("invalid runtime_proc.thread_id signature")),
    ),
    (
        "peer thread lookup at start",
        r#"(module
            (import "env" "memory" (memory 1 2 shared))
            (import "runtime_proc" "thread_id_of" (func $peer (param i32) (result i32)))
            (func $s (drop (call $peer (i32.const 1)))) (start $s))"#,
        both(Rewritten),
    ),
    (
        "peer thread lookup without its selector",
        r#"(module (import "runtime_proc" "thread_id_of" (func (result i32))))"#,
        both(Refused("invalid runtime_proc.thread_id_of signature")),
    ),
    (
        "peer thread lookup with a wide selector",
        r#"(module (import "runtime_proc" "thread_id_of" (func (param i64) (result i32))))"#,
        both(Refused("invalid runtime_proc.thread_id_of signature")),
    ),
    (
        "unknown runtime_proc import",
        r#"(module (import "runtime_proc" "nope" (func (result i32))))"#,
        both(Refused("unsupported runtime_proc import nope")),
    ),
    (
        "wrong runtime_proc signature",
        r#"(module (import "runtime_proc" "getpid" (func (param i32) (result i32))))"#,
        both(Refused("invalid runtime_proc.getpid signature")),
    ),
    (
        "runtime_proc fatal import",
        r#"(module (import "runtime_proc" "__waffle_fatal" (func (result i32))))"#,
        both(Refused("unsupported runtime_proc import __waffle_fatal")),
    ),
    (
        "runtime_proc global",
        r#"(module (import "runtime_proc" "getpid" (global i32)))"#,
        both(Refused("runtime_proc.getpid must be a function import")),
    ),
    (
        "threads",
        r#"(module
            (import "env" "memory" (memory 1 2 shared))
            (import "env" "g" (global (mut i64)))
            (func (export "w") (param i32) (result i32)
              (drop (memory.atomic.notify (local.get 0) (i32.const 1)))
              (atomic.fence)
              (drop (memory.atomic.wait64 offset=8 (local.get 0) (i64.const 0) (i64.const -1)))
              (memory.atomic.wait32 offset=4294967295 (local.get 0) (i32.const 0) (i64.const -1))))"#,
        [
            Refused("atomic.wait is unbounded and unsupported"),
            Rewritten,
        ],
    ),
    (
        "threads without waits",
        r#"(module
            (import "env" "memory" (memory 1 2 shared))
            (func (export "w") (param i32) (result i32)
              (i32.atomic.rmw.add (local.get 0) (i32.const 1))))"#,
        both(Rewritten),
    ),
    (
        "defined memory under supervision",
        r#"(module (memory 1 2 shared) (func (export "f")))"#,
        ORDINARY_ONLY,
    ),
    (
        "simd",
        r#"(module (memory 1)
            (func (export "f") (param i32) (result v128)
              (v128.store offset=16 (local.get 0) (v128.const i32x4 1 2 3 4))
              (i8x16.shuffle 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15
                (v128.load (local.get 0)) (v128.load32_lane 1 (local.get 0) (v128.const i64x2 0 0)))))"#,
        ORDINARY_ONLY,
    ),
    (
        "relaxed simd",
        r#"(module (func (result v128) (i8x16.relaxed_swizzle (v128.const i64x2 0 0) (v128.const i64x2 0 0))))"#,
        both(Refused(
            "original module is not valid WebAssembly: relaxed SIMD",
        )),
    ),
    (
        "legacy exceptions",
        r#"(module (tag $e) (func try nop catch $e end))"#,
        both(Refused(
            "original module is not valid WebAssembly: legacy_exceptions",
        )),
    ),
    (
        "multi-value and typed select",
        r#"(module
            (func $p (result i32 i64) (i32.const 1) (i64.const 2))
            (func (export "f") (result i64)
              (call $p) (select (result i64) (i64.const 3) (i32.const 0)) (drop) (drop) (i64.const 0)))"#,
        ORDINARY_ONLY,
    ),
    (
        "bulk and table ops",
        r#"(module
            (memory 1) (table $t 2 10 funcref) (func $a) (elem $e func $a)
            (func (export "f")
              (memory.copy (i32.const 0) (i32.const 1) (i32.const 2))
              (memory.fill (i32.const 0) (i32.const 1) (i32.const 2))
              (table.init $t $e (i32.const 0) (i32.const 0) (i32.const 1))
              (elem.drop $e)
              (table.copy (i32.const 0) (i32.const 1) (i32.const 1))
              (drop (table.grow $t (ref.null func) (i32.const 1)))
              (table.fill $t (i32.const 0) (ref.func $a) (i32.const 1))
              (drop (table.size $t))
              (table.set $t (i32.const 0) (table.get $t (i32.const 1)))
              (drop (i32.trunc_sat_f32_s (f32.const 1)))
              (drop (i32.extend8_s (i32.const 1)))
              (drop (memory.grow (i32.const 0))) (drop (memory.size))))"#,
        ORDINARY_ONLY,
    ),
    (
        "bottom heap type in ref.null",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (func (drop (ref.null noexn))))"#,
        both(Refused(REFERENCE_TYPE)),
    ),
    (
        "bottom reference local",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (func (local nullexnref)))"#,
        both(Refused(VALUE_TYPE)),
    ),
    (
        "non-nullable reference parameter",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (func (param (ref exn))))"#,
        both(Refused(VALUE_TYPE)),
    ),
    (
        "bottom reference global",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (global nullexnref (ref.null noexn)))"#,
        both(Refused(VALUE_TYPE)),
    ),
    (
        "imported bottom reference global",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (import "env" "g" (global nullexnref)))"#,
        both(Refused(VALUE_TYPE)),
    ),
    (
        "bottom reference table",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (table 1 nullexnref))"#,
        both(Refused(REFERENCE_TYPE)),
    ),
    (
        "imported bottom reference table",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (import "env" "t" (table 1 nullexnref)))"#,
        both(Refused(REFERENCE_TYPE)),
    ),
    (
        "bottom reference element type",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (elem nullexnref (ref.null noexn)))"#,
        both(Refused(REFERENCE_TYPE)),
    ),
    (
        "itemless bottom reference element type",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (elem nullexnref))"#,
        both(Refused(REFERENCE_TYPE)),
    ),
    (
        "bottom reference block type",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (func (block (result nullexnref) unreachable) drop))"#,
        both(Refused(BLOCK_TYPE)),
    ),
    (
        "bottom reference typed select",
        r#"(module (import "env" "memory" (memory 1 1 shared)) (func unreachable (select (result nullexnref)) drop))"#,
        both(Refused(VALUE_TYPE)),
    ),
];

/// The pass's refusal when wasmparser's validator rejects the module.
const NOT_VALID: &str = "original module is not valid WebAssembly";

/// Bodies whose encoding the text format can't write: a module of one `() -> ()` function with
/// each body (its instructions, without the local count).
const ENCODED_FIXTURES: &[(&str, &[u8], [Expect; 2])] = &[
    (
        "padded ref.null heap type",
        // ref.null with func (-16) padded to two bytes, then drop. JavaScriptCore validates it and
        // the rewriter refuses it by its one-byte heap type rule. wasmparser reads only a one-byte
        // abstract heap type, so it decodes the padding as a negative type index and the pass
        // reports the module as invalid: a gap in the pass's wording, not in what it accepts.
        // A supervised thread's rewriter refuses the missing shared memory before it reads code.
        &[0xd0, 0xf0, 0x7f, 0x1a, 0x0b],
        [
            RefusedApart(NOT_VALID, REFERENCE_TYPE),
            RefusedApart(NOT_VALID, NO_SHARED_MEMORY),
        ],
    ),
    // JavaScriptCore refuses a padded block type, so the rewriter's engine check refuses these
    // before its own rules read them.
    (
        "padded empty block type",
        &[0x02, 0xc0, 0x7f, 0x0b, 0x0b],
        both(RefusedApart(NOT_VALID, NOT_VALID)),
    ),
    (
        "five-byte empty block type",
        &[0x02, 0xc0, 0xff, 0xff, 0xff, 0x7f, 0x0b, 0x0b],
        both(RefusedApart(NOT_VALID, NOT_VALID)),
    ),
    (
        "padded i32 block type",
        &[0x02, 0xff, 0x7f, 0x41, 0, 0x0b, 0x1a, 0x0b],
        both(RefusedApart(NOT_VALID, NOT_VALID)),
    ),
    (
        "padded block type index",
        // Type index 0 padded to two bytes: a type index is an ordinary LEB33.
        &[0x02, 0x80, 0x00, 0x0b, 0x0b],
        ORDINARY_ONLY,
    ),
];

/// A module whose one function, of type `() -> ()`, has `body` and no locals.
fn one_function(body: &[u8]) -> Vec<u8> {
    let mut module = common::module("(module)");
    let mut entry = vec![0];
    entry.extend_from_slice(body);
    let mut code = vec![1];
    wasm_encoder::Encode::encode(&entry.len(), &mut code);
    code.extend(entry);
    for (id, section) in [(1, vec![1, 0x60, 0, 0]), (3, vec![1, 0]), (10, code)] {
        module.push(id);
        wasm_encoder::Encode::encode(&section.len(), &mut module);
        module.extend(section);
    }
    module
}

/// Whether the rewriter refuses `module` for `reason` too. A refusal by the pass's validator may
/// be one of the rewriter's own rules, which the validator enforces through the feature list.
fn same_refusal(
    rewriter: &mut Rewriter,
    module: &[u8],
    options: &InterruptOptions,
    reason: &str,
) -> bool {
    let expected = rewriter.rewrite(module, options).unwrap_err();
    let actual = format!("Cannot instrument WebAssembly: {reason}");
    actual.starts_with(VALIDATOR_REFUSAL) || expected == actual
}

/// Whether the rewriter refuses `module` for exactly `reason`.
fn refused_by_rewriter(
    rewriter: &mut Rewriter,
    module: &[u8],
    options: &InterruptOptions,
    reason: &str,
) -> bool {
    let expected = rewriter.rewrite(module, options).unwrap_err();
    expected == format!("Cannot instrument WebAssembly: {reason}")
}

#[test]
fn fixtures_match_typescript() {
    let mut rewriter = Rewriter::start();
    let written = FIXTURES
        .iter()
        .map(|(name, wat, expect)| (*name, common::module(wat), *expect));
    let encoded = ENCODED_FIXTURES
        .iter()
        .map(|(name, body, expect)| (*name, one_function(body), *expect));
    for (name, module, expect) in written.chain(encoded) {
        for (profile, expect) in Profile::ALL.into_iter().zip(expect) {
            for policy in Policy::ALL {
                for interval in [1, 3, interrupt::INTERVAL, interrupt::MAX_INTERVAL] {
                    let options = options(profile, interval, policy);
                    let outcome = compare(&mut rewriter, &module, &options)
                        .unwrap_or_else(|error| panic!("{name} under {options:?}: {error}"));
                    let reason = interrupt::instrument(&module, &options, &[])
                        .err()
                        .map(|error| error.reason);
                    let met = match (expect, &reason) {
                        (Rewritten, None) => outcome == Outcome::Same,
                        (Refused(expected), Some(reason)) => {
                            outcome == Outcome::BothRefused
                                && reason.starts_with(expected)
                                && same_refusal(&mut rewriter, &module, &options, reason)
                        }
                        (RefusedApart(expected, typescript), Some(reason)) => {
                            outcome == Outcome::BothRefused
                                && reason.starts_with(expected)
                                && refused_by_rewriter(&mut rewriter, &module, &options, typescript)
                        }
                        _ => false,
                    };
                    assert!(
                        met,
                        "{name} under {options:?}: expected {expect:?}, got {outcome:?} ({reason:?})"
                    );
                }
            }
        }
    }
}

#[test]
fn linking_metadata_is_refused() {
    let mut module = common::module("(module)");
    let mut section = Vec::new();
    wasm_encoder::Encode::encode("linking", &mut section);
    section.extend([2, 0]);
    module.push(0);
    wasm_encoder::Encode::encode(&section.len(), &mut module);
    module.extend(section);
    let error = interrupt::instrument(&module, &InterruptOptions::default(), &[]).unwrap_err();
    assert_eq!(error.reason, "linker metadata linking is unsupported");
    let mut rewriter = Rewriter::start();
    let refused = rewriter.rewrite(&module, &InterruptOptions::default());
    assert!(refused.unwrap_err().contains("linker metadata linking"));
}

/// The rewriter's feature set, with padded LEBs, custom sections, start functions and imports a
/// supervised profile can take.
fn generated_config(case: u64) -> wasm_smith::Config {
    let imports = common::module(
        r#"(module
            (import "env" "memory" (memory 1 4 shared))
            (import "runtime_proc" "getpid" (func (result i32)))
            (import "runtime_proc" "kill" (func (param i32 i32) (result i32)))
            (import "env" "f" (func (param i32) (result i32)))
            (import "env" "g" (global (mut i32)))
            (import "env" "t" (table 2 funcref))
            (import "env" "e" (tag (param i32))))"#,
    );
    wasm_smith::Config {
        available_imports: case.is_multiple_of(2).then_some(imports),
        allow_start_export: true,
        min_uleb_size: (case % 3) as u8,
        generate_custom_sections: true,
        branch_hinting_enabled: true,
        max_memories: 1,
        max_instructions: 200,
        exceptions_enabled: true,
        tail_call_enabled: true,
        threads_enabled: true,
        simd_enabled: true,
        reference_types_enabled: true,
        bulk_memory_enabled: true,
        multi_value_enabled: true,
        saturating_float_to_int_enabled: true,
        sign_extension_ops_enabled: true,
        gc_enabled: false,
        relaxed_simd_enabled: false,
        memory64_enabled: false,
        custom_page_sizes_enabled: false,
        extended_const_enabled: false,
        wide_arithmetic_enabled: false,
        shared_everything_threads_enabled: false,
        compact_imports_enabled: false,
        custom_descriptors_enabled: false,
        ..wasm_smith::Config::default()
    }
}

#[test]
fn generated_modules_match_typescript() {
    let sweep = Sweep::from_env(GENERATED_CASES);
    let mut rewriter = Rewriter::start();
    let mut random = sweep.seed | 1;
    let mut buffer = vec![0u8; CASE_BYTES];
    let mut tally: BTreeMap<(Profile, Outcome), u64> = BTreeMap::new();
    for case in 0..sweep.cases {
        for byte in buffer.iter_mut() {
            random ^= random << 13;
            random ^= random >> 7;
            random ^= random << 17;
            *byte = random as u8;
        }
        let Ok(generated) =
            wasm_smith::Module::new(generated_config(case), &mut Unstructured::new(&buffer))
        else {
            continue;
        };
        let module = generated.to_bytes();
        let policy = Policy::ALL[(case % 2) as usize];
        let interval = [interrupt::INTERVAL, 1, 256][(case % 3) as usize];
        for profile in Profile::ALL {
            let options = options(profile, interval, policy);
            let outcome = compare(&mut rewriter, &module, &options).unwrap_or_else(|error| {
                panic!(
                    "case {case} (seed {:#x}) under {options:?}: {error}",
                    sweep.seed
                )
            });
            *tally.entry((profile, outcome)).or_default() += 1;
        }
    }
    eprintln!(
        "generated: {} cases from seed {:#x}: {tally:?}",
        sweep.cases, sweep.seed
    );
    let same = |profile| tally.get(&(profile, Outcome::Same)).copied().unwrap_or(0);
    assert!(same(Profile::Ordinary) > sweep.cases / 4, "{tally:?}");
    assert!(same(Profile::Supervised) > 0, "{tally:?}");
}

/// The module without one custom section.
fn without_section(module: &[u8], name: &str) -> Vec<u8> {
    let mut out = module[..8].to_vec();
    for payload in Parser::new(0).parse_all(module) {
        let payload = payload.unwrap();
        let Some((id, range)) = payload.as_section() else {
            continue;
        };
        if let Payload::CustomSection(reader) = &payload
            && reader.name() == name
        {
            continue;
        }
        let range = range.start as usize..range.end as usize;
        out.push(id);
        wasm_encoder::Encode::encode(&range.len(), &mut out);
        out.extend_from_slice(&module[range]);
    }
    out
}

/// One hint, by the branch it names: the defined function, which of its `if`s and `br_if`s in
/// order, and the hint's value.
type HintedBranch = (u32, u32, u32);

/// The hints on `input` and those the pass wrote into `output` name the same branches, counting
/// in the output only the branches the input had: the checkpoints' `if`s are left out. Returns
/// how many hints there are.
fn check_hints(
    input: &[u8],
    hints: &[wafflify::FunctionHints],
    output: &[u8],
) -> Result<u32, String> {
    let given: Vec<(u32, u32, u32)> = hints
        .iter()
        .flat_map(|function| {
            function.hints.iter().map(|hint| {
                (
                    function.function,
                    hint.branch_func_offset,
                    hint.branch_hint_value,
                )
            })
        })
        .collect();
    let expected = hinted_branches(input, &given)?;
    let actual = hinted_branches(output, &section_hints(output)?)?;
    if expected != actual {
        return Err(format!(
            "hinted branches moved: {expected:?} in, {actual:?} out"
        ));
    }
    Ok(actual.len() as u32)
}

/// The module's branch hint section, as (function, offset, value).
fn section_hints(module: &[u8]) -> Result<Vec<(u32, u32, u32)>, String> {
    let mut hinted = Vec::new();
    for payload in Parser::new(0).parse_all(module) {
        let Payload::CustomSection(reader) = payload.map_err(|error| error.to_string())? else {
            continue;
        };
        let KnownCustom::BranchHints(hints) = reader.as_known() else {
            continue;
        };
        for function in hints {
            let function = function.map_err(|error| error.to_string())?;
            for hint in function.hints {
                let hint = hint.map_err(|error| error.to_string())?;
                hinted.push((function.func, hint.func_offset, u32::from(hint.taken)));
            }
        }
    }
    Ok(hinted)
}

/// What the import section says about the checkpoints: how many functions and globals it
/// imports, and which function is the host check.
#[derive(Default)]
struct Imports {
    functions: u32,
    fatal: Option<u32>,
    globals: u32,
}

impl Imports {
    fn read(reader: wasmparser::ImportSectionReader<'_>) -> Result<Imports, String> {
        let mut imports = Imports::default();
        for import in reader.into_imports() {
            let import = import.map_err(|error| error.to_string())?;
            match import.ty {
                wasmparser::TypeRef::Func(_) => {
                    let host = (interrupt::HOST_MODULE, interrupt::FATAL_IMPORT);
                    if (import.module, import.name) == host {
                        imports.fatal = Some(imports.functions);
                    }
                    imports.functions += 1;
                }
                wasmparser::TypeRef::Global(_) => imports.globals += 1,
                _ => {}
            }
        }
        Ok(imports)
    }
}

/// Where each hint lands. A hint must name an `if` or a `br_if`.
fn hinted_branches(module: &[u8], hints: &[(u32, u32, u32)]) -> Result<Vec<HintedBranch>, String> {
    let mut bodies = Vec::new();
    let mut imports = Imports::default();
    let mut globals = 0;
    for payload in Parser::new(0).parse_all(module) {
        match payload.map_err(|error| error.to_string())? {
            Payload::ImportSection(reader) => imports = Imports::read(reader)?,
            Payload::GlobalSection(reader) => globals = reader.count(),
            Payload::CodeSectionEntry(body) => bodies.push(body),
            _ => {}
        }
    }
    let Imports {
        functions: imported,
        fatal,
        globals: imported_globals,
    } = imports;
    let globals = imported_globals + globals;
    // The pass appends the countdown as the last global.
    let countdown = fatal.and(globals.checked_sub(1));
    let mut branches = Vec::new();
    for &(function, offset, value) in hints {
        let defined = function - imported;
        let body = &bodies[defined as usize];
        let target = body.range().start + u64::from(offset);
        let branch = branch_at(body, target, fatal, countdown)
            .ok_or_else(|| format!("hint {offset} in function {function} names no if or br_if"))?;
        branches.push((defined, branch, value));
    }
    Ok(branches)
}

/// Which branch, not counting the checkpoints' own `if`s, starts at `target`.
fn branch_at(
    body: &wasmparser::FunctionBody<'_>,
    target: u64,
    fatal: Option<u32>,
    countdown: Option<u32>,
) -> Option<u32> {
    let mut ops = body.get_operators_reader().unwrap();
    let mut branches = 0;
    // The two operators before the current one.
    let mut previous: [Option<Operator<'_>>; 2] = [None, None];
    while !ops.eof() {
        let (op, at) = ops.read_with_offset().unwrap();
        let branch = matches!(op, Operator::If { .. } | Operator::BrIf { .. });
        let checkpoint = matches!(op, Operator::If { .. })
            && match &previous {
                [_, Some(Operator::Call { function_index })] => Some(*function_index) == fatal,
                [
                    Some(Operator::GlobalGet { global_index }),
                    Some(Operator::I32Eqz),
                ] => Some(*global_index) == countdown,
                _ => false,
            };
        if at == target {
            return (branch && !checkpoint).then_some(branches);
        }
        if at > target {
            return None;
        }
        branches += u32::from(branch && !checkpoint);
        previous = [previous[1].take(), Some(op)];
    }
    None
}

/// The fork transform's output through both rewriters: identical but for the hints.
struct ForkDifferential {
    rewriter: RefCell<Rewriter>,
    compared: RefCell<u64>,
    /// Inputs with a feature outside the rewriter's list, which both refuse.
    refused: RefCell<u64>,
}

impl Pass for ForkDifferential {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String> {
        // Every option set, splitting every rewind copy among them, so resume bodies' hints are
        // compared too.
        let transforms = oracle::all_options();
        let transform_options = transforms[(case % transforms.len() as u64) as usize];
        let transformed = match transform(wasm, &transform_options) {
            Ok(transformed) => transformed,
            Err(TransformError::Rejected { rejections, .. }) => {
                let rules = rejections.iter().map(|rejection| rejection.rule.name());
                return Ok(Applied::Rejected(rules.collect()));
            }
            Err(error) => return Err(error.to_string()),
        };
        let profile = Profile::Ordinary;
        let interval = [interrupt::INTERVAL, 1][(case / 4 % 2) as usize];
        let options = options(profile, interval, Policy::Countdown);
        let mut rewriter = self.rewriter.borrow_mut();
        let expected = match rewriter.rewrite(&transformed.bytes, &options) {
            Ok(expected) => expected,
            // The transform adds nothing the rewriter refuses (S4 §4.8 item 5): whatever it
            // refuses in the output, it refuses in the input.
            Err(refused) => {
                let input = rewriter.rewrite(wasm, &options);
                if input.as_ref().err() != Some(&refused) {
                    return Err(format!("the rewriter refused only the output: {refused}"));
                }
                *self.refused.borrow_mut() += 1;
                return Ok(Applied::Output(transformed.bytes));
            }
        };
        let actual = interrupt::instrument(&transformed.bytes, &options, &transformed.hints)
            .map_err(|error| error.to_string())?;
        let hints = check_hints(&transformed.bytes, &transformed.hints, &actual.bytes)?;
        if hints != transformed.stats.branch_hints || hints != actual.stats.branch_hints {
            return Err(format!(
                "{hints} hints in the output, {} from the transform",
                transformed.stats.branch_hints
            ));
        }
        if without_section(&actual.bytes, BRANCH_HINT_SECTION) != expected {
            return Err(String::from("outputs differ beyond the branch hints"));
        }
        *self.compared.borrow_mut() += 1;
        Ok(Applied::Output(transformed.bytes))
    }
}

#[test]
fn fork_outputs_match_typescript_but_keep_hints() {
    let sweep = Sweep::from_env(FORK_CASES);
    let pass = ForkDifferential {
        rewriter: RefCell::new(Rewriter::start()),
        compared: RefCell::new(0),
        refused: RefCell::new(0),
    };
    let tally = sweep::run(&pass, sweep);
    let compared = *pass.compared.borrow();
    let refused = *pass.refused.borrow();
    eprintln!(
        "fork differential: {compared} compared and {refused} refused by both, of {} cases \
         from seed {:#x}: {tally:?}",
        sweep.cases, sweep.seed
    );
    assert!(tally.mismatches.is_empty(), "{:?}", tally.mismatches);
    assert!(compared > sweep.cases / 4, "{tally:?}");
}

/// The program corpus: every `.wasm` file in the directory `WAFFLIFY_INTERRUPT_CORPUS` names,
/// under both profiles; a module that imports `wafflify.suspend` goes through the fork
/// transform first, and is compared as the fork differential compares it.
#[test]
#[ignore = "needs WAFFLIFY_INTERRUPT_CORPUS, a directory of program modules"]
fn program_corpus_matches_typescript() {
    let directory = std::env::var_os("WAFFLIFY_INTERRUPT_CORPUS")
        .expect("WAFFLIFY_INTERRUPT_CORPUS names the corpus directory");
    let mut paths: Vec<PathBuf> = std::fs::read_dir(&directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "wasm")
        })
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no .wasm file in {directory:?}");
    let mut rewriter = Rewriter::start();
    let mut failures = Vec::new();
    for path in &paths {
        let module = std::fs::read(path).unwrap();
        let name = path.file_name().unwrap().to_string_lossy();
        let (module, moved) = move_stale_host_imports(&module);
        let row = if wafflify::imports_suspend(&module) {
            corpus_fork(&mut rewriter, &module)
        } else {
            corpus_module(&mut rewriter, &module)
        };
        let row = row.map(|row| match moved {
            0 => row,
            moved => format!("{row} [{moved} stale runtime_proc imports moved to env]"),
        });
        match row {
            Ok(row) => eprintln!("{name}: {} bytes: {row}", module.len()),
            Err(error) => failures.push(format!("{name}: {error}")),
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

fn corpus_module(rewriter: &mut Rewriter, module: &[u8]) -> Result<String, String> {
    let mut row = Vec::new();
    for profile in Profile::ALL {
        let options = options(profile, interrupt::INTERVAL, Policy::Countdown);
        let outcome = compare(rewriter, module, &options)?;
        let reason = match outcome {
            Outcome::Same => String::new(),
            _ => format!(" ({})", rewriter.rewrite(module, &options).unwrap_err()),
        };
        row.push(format!("{} {outcome:?}{reason}", profile.name()));
    }
    Ok(row.join(", "))
}

fn corpus_fork(rewriter: &mut Rewriter, module: &[u8]) -> Result<String, String> {
    let transformed =
        transform(module, &TransformOptions::default()).map_err(|error| error.to_string())?;
    let options = InterruptOptions::default();
    let actual = interrupt::instrument(&transformed.bytes, &options, &transformed.hints);
    let expected = match rewriter.rewrite(&transformed.bytes, &options) {
        Ok(expected) => expected,
        Err(refused) if rewriter.rewrite(module, &options).as_ref().err() == Some(&refused) => {
            let rust = actual.err().map(|error| error.to_string());
            return Ok(format!(
                "both refuse input and output: {refused}; Rust: {rust:?}"
            ));
        }
        Err(refused) => return Err(format!("the rewriter refused only the output: {refused}")),
    };
    let actual = actual.map_err(|error| error.to_string())?;
    let hints = check_hints(&transformed.bytes, &transformed.hints, &actual.bytes)?;
    if hints != transformed.stats.branch_hints {
        return Err(format!(
            "{hints} hints of {}",
            transformed.stats.branch_hints
        ));
    }
    if without_section(&actual.bytes, BRANCH_HINT_SECTION) != expected {
        return Err(String::from("outputs differ beyond the branch hints"));
    }
    Ok(format!(
        "fork transform, then identical but for {hints} hints ({} bytes)",
        actual.bytes.len() - expected.len()
    ))
}

/// Published builds can predate the current `runtime_proc` table; both rewriters refuse their
/// unknown host imports. Moving those imports to `env` keeps the rest of such a module, its code
/// above all, in the comparison. Returns the module and how many imports moved.
fn move_stale_host_imports(module: &[u8]) -> (Vec<u8>, usize) {
    let mut out = module[..8].to_vec();
    let mut moved = 0;
    for payload in Parser::new(0).parse_all(module) {
        let payload = payload.unwrap();
        let Some((id, range)) = payload.as_section() else {
            continue;
        };
        let range = range.start as usize..range.end as usize;
        let Payload::ImportSection(reader) = payload else {
            out.push(id);
            wasm_encoder::Encode::encode(&range.len(), &mut out);
            out.extend_from_slice(&module[range]);
            continue;
        };
        let mut section = wasm_encoder::ImportSection::new();
        for import in reader.into_imports() {
            let import = import.unwrap();
            let stale = import.module == interrupt::HOST_MODULE
                && signatures::runtime_proc(import.name).is_none();
            moved += usize::from(stale);
            let module_name = if stale { "env" } else { import.module };
            let ty = wasm_encoder::reencode::RoundtripReencoder
                .entity_type(import.ty)
                .unwrap();
            section.import(module_name, import.name, ty);
        }
        wasm_encoder::Section::append_to(&section, &mut out);
    }
    (out, moved)
}
