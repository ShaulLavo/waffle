//! `process`: the fork transform, then interrupt instrumentation, as one pipeline (S4 §4.1,
//! §4.8).
//!
//! The sweep runs every generated program through `process` with a countdown of one, so a
//! checkpoint's host call runs at every function entry and loop header, rewind copies and
//! capture helpers included, and the processed program must still round-trip.

mod common;
mod oracle;
mod sweep;

use sweep::{Applied, Pass, Sweep};
use wafflify::interrupt::{self, InterruptOptions, Policy, Profile};
use wafflify::{ProcessError, ProcessOptions, TransformError, process};
use wasmparser::{KnownCustom, Parser, Payload, TypeRef};

const DEFAULT_CASES: u64 = 300;
/// The interrupt pass's refusal when its validator rejects the input.
const NOT_VALID: &str = "original module is not valid WebAssembly";

struct Process;

impl Pass for Process {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String> {
        let transforms = oracle::all_options();
        let options = ProcessOptions {
            transform: transforms[(case % transforms.len() as u64) as usize],
            interrupt: InterruptOptions {
                interval: 1,
                ..InterruptOptions::default()
            },
        };
        match process(wasm, &options) {
            Ok(processed) => {
                let fork = processed
                    .fork
                    .ok_or("a fork module skipped the transform")?;
                if processed.interrupt.branch_hints != fork.branch_hints {
                    return Err(format!(
                        "{} of {} branch hints shipped",
                        processed.interrupt.branch_hints, fork.branch_hints
                    ));
                }
                let transformed = wafflify::transform(wasm, &options.transform)
                    .map_err(|error| error.to_string())?;
                Ok(Applied::Output(with_names(
                    processed.bytes,
                    &transformed.bytes,
                )))
            }
            Err(ProcessError::Fork(TransformError::Rejected { rejections, .. })) => {
                let rules = rejections.iter().map(|rejection| rejection.rule.name());
                Ok(Applied::Rejected(rules.collect()))
            }
            // A generated feature outside the interrupt pass's list, such as an extended
            // constant expression, which its validator refuses. Any other refusal of the
            // transform's output is a bug.
            Err(ProcessError::Interrupt(error)) if error.reason.starts_with(NOT_VALID) => {
                Ok(Applied::Rejected(vec!["interrupt"]))
            }
            Err(error) => Err(error.to_string()),
        }
    }
}

#[test]
fn processed_programs_round_trip_under_constant_checkpoints() {
    let sweep = Sweep::from_env(DEFAULT_CASES);
    let tally = sweep::run(&Process, sweep);
    eprintln!(
        "process sweep: {} cases from seed {:#x}: {tally:?}",
        sweep.cases, sweep.seed
    );
    assert!(tally.mismatches.is_empty(), "{:?}", tally.mismatches);
    assert!(tally.forked > 0, "no case forked: {tally:?}");
}

/// `processed` with the transform's function names, so the oracle can say which function
/// trapped. The interrupt pass drops custom sections and adds one function import, so the names
/// of defined functions move up by one.
fn with_names(mut processed: Vec<u8>, transformed: &[u8]) -> Vec<u8> {
    let imported = function_imports(transformed).len() as u32;
    let mut names = wasm_encoder::NameMap::new();
    for payload in Parser::new(0).parse_all(transformed) {
        let Payload::CustomSection(reader) = payload.unwrap() else {
            continue;
        };
        let wasmparser::KnownCustom::Name(section) = reader.as_known() else {
            continue;
        };
        for subsection in section.into_iter().flatten() {
            let wasmparser::Name::Function(map) = subsection else {
                continue;
            };
            for naming in map.into_iter().flatten() {
                let index = naming.index + u32::from(naming.index >= imported);
                names.append(index, naming.name);
            }
        }
    }
    let mut section = wasm_encoder::NameSection::new();
    section.functions(&names);
    wasm_encoder::Section::append_to(&section, &mut processed);
    processed
}

/// The function imports of `module`, as `module.name`.
fn function_imports(module: &[u8]) -> Vec<String> {
    let mut names = Vec::new();
    for payload in Parser::new(0).parse_all(module) {
        let Payload::ImportSection(reader) = payload.unwrap() else {
            continue;
        };
        for import in reader.into_imports() {
            let import = import.unwrap();
            if matches!(import.ty, TypeRef::Func(_)) {
                names.push(format!("{}.{}", import.module, import.name));
            }
        }
    }
    names
}

#[test]
fn a_fork_module_is_transformed_then_instrumented() {
    let wat = format!(
        r#"(module {}
            (memory (export "memory") 1)
            (func $work (result i32)
              (local i32)
              (loop $l (br_if $l (i32.lt_u (local.tee 0 (i32.add (local.get 0) (i32.const 1))) (i32.const 3))))
              (call $suspend (i32.const 1024) (i32.const 65536)))
            (func (export "_start") (drop (call $work))))"#,
        common::SUSPEND
    );
    let processed = process(&common::module(&wat), &ProcessOptions::default()).unwrap();
    let fork = processed.fork.expect("the module imports the intrinsic");
    assert!(fork.branch_hints > 0);
    assert_eq!(processed.interrupt.branch_hints, fork.branch_hints);
    // Every defined function takes an entry checkpoint: the program's, its rewind copies and the
    // transform's runtime alike (§4.8 item 3).
    let defined = Parser::new(0)
        .parse_all(&processed.bytes)
        .filter(|payload| matches!(payload, Ok(Payload::CodeSectionEntry(_))))
        .count() as u32;
    assert_eq!(processed.interrupt.functions, defined);
    assert_eq!(
        function_imports(&processed.bytes),
        [format!(
            "{}.{}",
            interrupt::HOST_MODULE,
            interrupt::FATAL_IMPORT
        )]
    );
}

#[test]
fn a_module_without_the_intrinsic_is_only_instrumented() {
    let module = common::module(r#"(module (func (export "_start") (loop)))"#);
    let options = ProcessOptions {
        interrupt: InterruptOptions {
            profile: Profile::Ordinary,
            interval: 7,
            policy: Policy::Entry,
        },
        ..ProcessOptions::default()
    };
    let processed = process(&module, &options).unwrap();
    assert!(processed.fork.is_none());
    let alone = interrupt::instrument(&module, &options.interrupt, &[]).unwrap();
    assert_eq!(processed.bytes, alone.bytes);
    assert_eq!(processed.interrupt.loops, 1);
}

/// The offsets in the module's branch hint section.
fn hint_offsets(module: &[u8]) -> Vec<u32> {
    let mut offsets = Vec::new();
    for payload in Parser::new(0).parse_all(module) {
        let Ok(Payload::CustomSection(reader)) = payload else {
            continue;
        };
        let KnownCustom::BranchHints(functions) = reader.as_known() else {
            continue;
        };
        for function in functions {
            for hint in function.unwrap().hints {
                offsets.push(hint.unwrap().func_offset);
            }
        }
    }
    offsets
}

#[test]
fn hints_for_a_module_without_bodies_are_refused() {
    let module = common::module("(module)");
    let hint = wafflify::FunctionHints {
        function: 0,
        hints: vec![wasm_encoder::BranchHint {
            branch_func_offset: 1,
            branch_hint_value: 0,
        }],
    };
    let error = interrupt::instrument(&module, &InterruptOptions::default(), &[hint]).unwrap_err();
    assert!(error.reason.contains("no body"), "{error}");
}

#[test]
fn input_over_the_size_limit_is_refused() {
    let input = vec![0u8; wafflify::MAX_INPUT_BYTES + 1];
    let error = interrupt::instrument(&input, &InterruptOptions::default(), &[]).unwrap_err();
    let limit = format!("exceeds the {}-byte limit", wafflify::MAX_INPUT_BYTES);
    assert!(error.reason.contains(&limit), "{error}");
}

#[test]
fn a_misplaced_hint_is_a_pass_bug() {
    let module = common::module(r#"(module (func (if (i32.const 1) (then))))"#);
    let hint = |offset| wafflify::FunctionHints {
        function: 0,
        hints: vec![wasm_encoder::BranchHint {
            branch_func_offset: offset,
            branch_hint_value: 0,
        }],
    };
    // The body is a local count, `i32.const 1` and then the `if`, at offset 3.
    let options = InterruptOptions::default();
    let moved = interrupt::instrument(&module, &options, &[hint(3)]).unwrap();
    assert_eq!(moved.stats.branch_hints, 1);
    // The entry checkpoint goes before `i32.const 1`, with the countdown as global 0 and the
    // host check as function 0: `global.get 0; i32.const 1; i32.sub; global.set 0; global.get 0;
    // i32.eqz; if; i32.const <interval>; global.set 0; call 0; if; unreachable; end; end`.
    let mut interval = Vec::new();
    wasm_encoder::Encode::encode(&(options.interval as i32), &mut interval);
    let checkpoint = 2 + 2 + 1 + 2 + 2 + 1 + 2 + 1 + interval.len() + 2 + 2 + 4 + 1;
    assert_eq!(hint_offsets(&moved.bytes), [3 + checkpoint as u32]);
    for offset in [1, 2, 4] {
        let error = interrupt::instrument(&module, &options, &[hint(offset)]).unwrap_err();
        assert!(
            error.reason.contains("does not name an if or br_if"),
            "{error}"
        );
    }
    let stray = wafflify::FunctionHints {
        function: 5,
        ..hint(3)
    };
    let error = interrupt::instrument(&module, &options, &[stray]).unwrap_err();
    assert!(error.reason.contains("no body"), "{error}");
}

/// A module with no fork whose one body is `nops` `nop`s and a `loop`.
fn nops(nops: usize) -> Vec<u8> {
    let body = "nop ".repeat(nops);
    common::module(&format!(
        r#"(module (func (export "_start") {body} (loop)))"#
    ))
}

/// `process` holds the instrumented module to the transform's cutoff rules: a body that
/// instrumentation pushes over the cutoff is a breach, and one that was over it already is not.
#[test]
fn bodies_instrumentation_pushes_over_the_cutoff_are_breaches() {
    let cutoff = wafflify::OPTIMIZING_TIER_MAX_BODY_BYTES as usize;
    // A body of 99,990 bytes: the local count, the `nop`s, the `loop` and the `end`.
    let crossing = process(&nops(99_985), &ProcessOptions::default()).unwrap();
    assert!(crossing.fork.is_none());
    assert!(crossing.largest_body_bytes > cutoff);
    assert_eq!(crossing.cutoff_breaches, 1);
    let over = process(&nops(100_100), &ProcessOptions::default()).unwrap();
    assert!(over.largest_body_bytes > cutoff);
    assert_eq!(over.cutoff_breaches, 0);
}

/// The input functions whose bodies the module's branch hint section names.
fn hinted_functions(module: &[u8]) -> Vec<u32> {
    let mut functions = Vec::new();
    for payload in Parser::new(0).parse_all(module) {
        let Ok(Payload::CustomSection(reader)) = payload else {
            continue;
        };
        let KnownCustom::BranchHints(section) = reader.as_known() else {
            continue;
        };
        for function in section {
            functions.push(function.unwrap().func);
        }
    }
    functions
}

/// A fork program whose `$work` body, about 110 KB of statements with a fork every 1,500, is
/// over the outline threshold.
fn outlined_work() -> Vec<u8> {
    let mut body = String::new();
    for statement in 0..14_000u32 {
        if statement % 1500 == 700 {
            body.push_str("(drop (call $fork))\n");
        } else {
            body.push_str(&format!(
                "(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))\n"
            ));
        }
    }
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) (local $acc i32) {body} (local.get $acc))
            (func (export "_start") (call $log (call $work))))"#,
        common::SUSPEND
    ))
}

/// With the default thresholds, the transform outlines a normal body over the outline threshold
/// and hints branches in the functions it outlines; instrumentation moves those hints with their
/// branches, no body crosses the cutoff, and the program still forks and resumes the same way.
#[test]
fn hints_in_outlined_functions_ship_through_process() {
    let input = outlined_work();
    let processed = process(&input, &ProcessOptions::default()).unwrap();
    let fork = processed.fork.expect("the module imports the intrinsic");
    assert!(fork.normal_outlined_functions > 0, "{fork:?}");
    assert_eq!(processed.interrupt.branch_hints, fork.branch_hints);
    assert_eq!(processed.cutoff_breaches, 0);
    // Functions outlined from normal bodies follow the resume bodies and the functions outlined
    // from those; instrumentation's one import moves every defined function up by one.
    let first = fork.resume_base + fork.split_copies + fork.outlined_functions + 1;
    let outlined = first..first + fork.normal_outlined_functions;
    let hinted = hinted_functions(&processed.bytes);
    assert!(
        hinted.iter().any(|function| outlined.contains(function)),
        "hinted {hinted:?}, outlined {outlined:?}"
    );
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let comparison = oracle::compare(&engines, &input, &processed.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert!(
        matches!(comparison, oracle::Comparison::Matched { forks } if forks > 0),
        "{comparison:?}"
    );
}
