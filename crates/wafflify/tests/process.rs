//! `process`: the fork transform, then interrupt instrumentation, as one pipeline (S4 §4.1,
//! §4.8).
//!
//! The sweep runs every generated program through `process` with a countdown of one, so a
//! checkpoint's host call runs at every function entry and loop header, rewind copies and
//! capture helpers included, and the processed program must still round-trip.

mod common;
mod oracle;
mod sweep;

use std::sync::mpsc::RecvTimeoutError;
use sweep::{Applied, Pass, Sweep};
use wafflify::interrupt::{self, InterruptOptions, Policy, Profile};
use wafflify::{ProcessError, ProcessOptions, TransformError, fork_transform, process};
use wasmparser::{KnownCustom, Operator, Parser, Payload, TypeRef};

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
                    .as_ref()
                    .ok_or("a fork module skipped the transform")?;
                if processed.interrupt.branch_hints != fork.branch_hints {
                    return Err(format!(
                        "{} of {} branch hints shipped",
                        processed.interrupt.branch_hints, fork.branch_hints
                    ));
                }
                let transformed =
                    fork_transform(wasm, &options).map_err(|error| error.to_string())?;
                check_sources(wasm, &options, &processed)?;
                check_limits(wasm, (&transformed, &processed))?;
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

/// Every body the transform sized comes to the size it was given once processed
/// ([`oracle::check_targets`]), so the transform's growth model is exact, and a body over its
/// limit was sized over it. Only the outliner limits which bodies get under: none meets a zero
/// limit, and at [`oracle::MID_LIMIT`] a region's loads and stores of the frame's values and its
/// routing take about half the limit, so some small bodies have no cut that leaves every piece
/// under it. At any other limit, a body over it must be one whose code is inside a `try_table`,
/// which the outliner can't cut. `functions_over_target` counts exactly the functions with a
/// body over its limit.
fn check_limits(
    source: &[u8],
    (transformed, processed): (&wafflify::Transformed, &wafflify::Processed),
) -> Result<oracle::Targets, String> {
    let targets = oracle::check_targets(transformed, &processed.bytes)?;
    let uncuttable = transformed.targets.iter().find(|target| {
        target.sized > target.bytes
            && ![0, oracle::MID_LIMIT].contains(&target.bytes)
            && !has_try_table(source, target.position)
    });
    if let Some(target) = uncuttable {
        return Err(format!(
            "a body of defined function {} is over its limit, and the outliner could cut it: \
             {target:?}",
            target.position
        ));
    }
    if targets.over.len() as u32 != processed.functions_over_target {
        return Err(format!(
            "{} functions over target, {} counted",
            targets.over.len(),
            processed.functions_over_target
        ));
    }
    Ok(targets)
}

/// Whether the source's defined function at `position` has a `try_table`.
fn has_try_table(source: &[u8], position: u32) -> bool {
    let body = Parser::new(0)
        .parse_all(source)
        .filter_map(|payload| match payload {
            Ok(Payload::CodeSectionEntry(body)) => Some(body),
            _ => None,
        })
        .nth(position as usize);
    let Some(Ok(mut reader)) = body.map(|body| body.get_operators_reader()) else {
        return false;
    };
    while let Ok(operator) = reader.read() {
        if matches!(operator, Operator::TryTable { .. }) {
            return true;
        }
    }
    false
}

/// `input` processed with the default options, with every body the transform sized checked
/// ([`check_limits`]).
fn processed_within_limits(input: &[u8]) -> (wafflify::Processed, oracle::Targets) {
    processed_with(input, &ProcessOptions::default())
}

/// `input` processed with `options`, with every body the transform sized checked.
fn processed_with(
    input: &[u8],
    options: &ProcessOptions,
) -> (wafflify::Processed, oracle::Targets) {
    let processed = process(input, options).unwrap();
    let transformed = fork_transform(input, options).unwrap();
    let targets =
        check_limits(input, (&transformed, &processed)).unwrap_or_else(|error| panic!("{error}"));
    (processed, targets)
}

/// The index map names each source definition once, each rewind copy, each resume body and each
/// outlined function, and every function it names carries its source's name in the transform's
/// name section, with the suffix of what it is. The source is renamed first, every definition
/// after its index, so no name is missing; names don't change the transform's code. The interrupt
/// pass adds one import, so the transform's definitions sit one lower.
fn check_sources(
    source: &[u8],
    options: &ProcessOptions,
    processed: &wafflify::Processed,
) -> Result<(), String> {
    let definitions = defined_functions(source);
    let named = renamed(source, definitions.clone());
    let transformed = fork_transform(&named, options).map_err(|error| error.to_string())?;
    let source_names = function_names(&named);
    let transformed_names = function_names(&transformed.bytes);
    let fork = processed.fork.as_ref().ok_or("no transform")?;
    let mut seen = std::collections::BTreeMap::<u32, u32>::new();
    for run in processed.functions.runs() {
        for offset in 0..run.count {
            let (output, from) = (run.output + offset, run.source + offset);
            *seen.entry(from).or_default() += 1;
            let name = source_names.get(&from);
            let named = transformed_names.get(&(output - 1));
            if !named_after(named, name) {
                return Err(format!(
                    "output function {output} maps to {from} ({name:?}) but is named {named:?}"
                ));
            }
        }
    }
    let mapped: u32 = seen.values().sum();
    let generated = fork.copy_count
        + fork.split_copies
        + fork.outlined_functions
        + fork.normal_outlined_functions;
    if seen.keys().copied().ne(definitions.clone())
        || mapped != definitions.len() as u32 + generated
    {
        return Err(format!(
            "the map covers {mapped} functions from {} sources, for {} definitions and \
             {generated} copies, resume bodies and outlined functions",
            seen.len(),
            definitions.len(),
        ));
    }
    Ok(())
}

/// Whether an output function's name is its source's: the same, or with a rewind copy's, a resume
/// body's or an outlined function's suffix, an outlined function's followed by its number.
fn named_after(named: Option<&String>, source: Option<&String>) -> bool {
    let (Some(named), Some(source)) = (named, source) else {
        return named == source;
    };
    let Some(suffix) = named.strip_prefix(source.as_str()) else {
        return false;
    };
    let whole = [
        "",
        wafflify::runtime::REWIND_COPY_SUFFIX,
        wafflify::runtime::RESUME_BODY_SUFFIX,
    ];
    if whole.contains(&suffix) {
        return true;
    }
    suffix
        .strip_prefix(wafflify::runtime::OUTLINED_SUFFIX)
        .is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        })
}

/// `module` without its name section, with one naming each definition `f<index>`.
fn renamed(module: &[u8], definitions: std::ops::Range<u32>) -> Vec<u8> {
    let mut out = wasm_encoder::Module::new();
    for payload in Parser::new(0).parse_all(module) {
        let payload = payload.unwrap();
        if let Payload::CustomSection(reader) = &payload
            && reader.name() == "name"
        {
            continue;
        }
        if let Some((id, range)) = payload.as_section() {
            out.section(&wasm_encoder::RawSection {
                id,
                data: &module[range.start as usize..range.end as usize],
            });
        }
    }
    let mut names = wasm_encoder::NameMap::new();
    for function in definitions {
        names.append(function, &format!("f{function}"));
    }
    let mut section = wasm_encoder::NameSection::new();
    section.functions(&names);
    out.section(&section);
    out.finish()
}

fn defined_functions(module: &[u8]) -> std::ops::Range<u32> {
    let imported = function_imports(module).len() as u32;
    let mut defined = 0;
    for payload in Parser::new(0).parse_all(module) {
        if let Payload::FunctionSection(reader) = payload.unwrap() {
            defined = reader.count();
        }
    }
    imported..imported + defined
}

fn function_names(module: &[u8]) -> std::collections::BTreeMap<u32, String> {
    let mut names = std::collections::BTreeMap::new();
    for payload in Parser::new(0).parse_all(module) {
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
                names.insert(naming.index, String::from(naming.name));
            }
        }
    }
    names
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

/// Instrumentation adds a checkpoint at every loop header, so a body the transform sized under
/// its limits can cross the cutoff afterwards. `edge_work`'s normal body and whole rewind copy
/// are under the default limits and over the cutoff once instrumented: `process` sizes them with
/// their checkpoints, so it splits the copy and outlines the normal body, and nothing crosses.
#[test]
fn process_sizes_bodies_for_their_checkpoints() {
    let cutoff = wafflify::OPTIMIZING_TIER_MAX_BODY_BYTES as usize;
    let input = edge_work();
    let options = ProcessOptions::default();
    let sized_alone = wafflify::transform(&input, &options.transform).unwrap();
    assert_eq!(sized_alone.stats.split_copies, 0);
    assert_eq!(sized_alone.stats.normal_outlined_functions, 0);
    let instrumented =
        interrupt::instrument(&sized_alone.bytes, &options.interrupt, &sized_alone.hints).unwrap();
    let crossing = oracle::body_sizes(&instrumented.bytes)
        .into_iter()
        .filter(|(_, bytes)| *bytes > cutoff)
        .count();
    assert_eq!(crossing, 2, "the fixture's normal body and copy both cross");
    let (processed, _) = processed_within_limits(&input);
    let fork = processed.fork.expect("the module imports the intrinsic");
    assert_eq!(fork.split_copies, 1, "{fork:?}");
    assert!(fork.normal_outlined_functions > 0, "{fork:?}");
    assert_eq!(processed.cutoff_breaches, 0);
    assert!(
        processed.largest_body_bytes <= wafflify::OUTLINE_ABOVE as usize,
        "largest body {} bytes",
        processed.largest_body_bytes
    );
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    oracle::compare(&engines, &input, &processed.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
}

/// A fork program whose `$work` body, EDGE_STATEMENTS statements with every EDGE_LOOP_EVERY-th in
/// a `loop` and two forks, has a normal body and a rewind copy a little under the default limits.
fn edge_work() -> Vec<u8> {
    let mut body = String::new();
    for statement in 0..EDGE_STATEMENTS {
        let add = format!("(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))");
        if statement % (EDGE_STATEMENTS / 2) == 100 {
            body.push_str("(drop (call $fork))\n");
        } else if statement % EDGE_LOOP_EVERY == 0 {
            body.push_str(&format!("(loop {add})\n"));
        } else {
            body.push_str(&add);
            body.push('\n');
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

/// No region is cut from a `try_table` body, so a body that is one large `try_table` stays
/// whole and over its limit, and its function is counted.
#[test]
fn a_body_the_outliner_cannot_cut_is_counted() {
    let (processed, targets) = processed_within_limits(&shielded_work());
    assert_eq!(processed.functions_over_target, 1);
    assert_eq!(targets.over.len(), 1);
}

/// `edge_work`'s statements inside one `try_table`, with a fork before and after it.
fn shielded_work() -> Vec<u8> {
    let mut body = String::new();
    for statement in 0..EDGE_STATEMENTS {
        let add = format!("(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))");
        if statement % EDGE_LOOP_EVERY == 0 {
            body.push_str(&format!("(loop {add})\n"));
        } else {
            body.push_str(&add);
            body.push('\n');
        }
    }
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) (local $acc i32)
              (drop (call $fork))
              (block $caught (try_table (catch_all $caught) {body}))
              (drop (call $fork))
              (local.get $acc))
            (func (export "_start") (call $log (call $work))))"#,
        common::SUSPEND
    ))
}

const EDGE_STATEMENTS: u32 = 11_000;
const EDGE_LOOP_EVERY: u32 = 25;

/// A body whose checkpoints add about as much as the outline limit. Sized with the checkpoints
/// each piece holds, the body is cut into at least as many pieces as its input bytes need, each
/// within the limit once instrumented, and the pieces are full: before instrumentation they
/// average at least nine tenths of the limit, so a sizing that cut the body into more, smaller
/// pieces than the checkpoints need fails.
#[test]
fn dense_checkpoints_are_sized_in_each_piece() {
    let (processed, _) = processed_within_limits(&dense_work(CLIFF_STATEMENTS));
    let fork = processed.fork.expect("the module imports the intrinsic");
    let limit = wafflify::OUTLINE_ABOVE as usize;
    let pieces = fork.normal_outlined_functions as usize;
    assert!(
        pieces >= fork.original_body_bytes / limit,
        "{pieces} pieces: {fork:?}"
    );
    let average = fork.normal_outlined_bytes / pieces;
    assert!(
        average >= limit * 9 / 10,
        "{pieces} pieces of {average} bytes on average: {fork:?}"
    );
    assert_eq!(processed.cutoff_breaches, 0);
    assert_eq!(processed.functions_over_target, 0);
    assert!(
        processed.largest_body_bytes <= limit,
        "largest body {} bytes",
        processed.largest_body_bytes
    );
}

/// The calls of outlined functions are sized at their widest, five bytes, and instrumentation
/// writes them shortest. The over-count can only cut a piece smaller, never take it over its
/// limit, and it stays within 4 bytes a call: every outlining body here lands within that of the
/// size it was given ([`oracle::check_targets`]).
#[test]
fn outlined_calls_are_over_counted_by_at_most_four_bytes_each() {
    let (_, targets) = processed_within_limits(&dense_work(CLIFF_STATEMENTS));
    assert!(targets.widest > 0, "{targets:?}");
    assert!(targets.over_counted > 0, "{targets:?}");
    assert_eq!(targets.widest, targets.over_counted, "{targets:?}");
}

/// A fork program whose `$work` body has `statements` statements, every DENSE_LOOP_EVERY-th in a
/// `loop`, and a fork every DENSE_FORK_EVERY.
fn dense_work(statements: u32) -> Vec<u8> {
    let mut body = String::new();
    for statement in 0..statements {
        let add = format!("(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))");
        if statement % DENSE_FORK_EVERY == DENSE_FORK_EVERY / 2 {
            body.push_str("(drop (call $fork))\n");
        } else if statement % DENSE_LOOP_EVERY == 0 {
            body.push_str(&format!("(loop {add})\n"));
        } else {
            body.push_str(&add);
            body.push('\n');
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

/// A body of plain statements with one cluster of loops in the middle: every piece that holds
/// the cluster carries all of its checkpoints, however small the piece. Each piece is sized with
/// the checkpoints it holds, so nothing is over its limit and nothing breaches, for clusters
/// that grow by a third of the limit, about two thirds of it, one mixed with statements, and one
/// whose growth alone is over the limit.
#[test]
fn clustered_checkpoints_are_sized_where_they_are() {
    for cluster in [(1_500, 100), (2_700, 100), (3_500, 60), (6_000, 100)] {
        let input = clustered_work(&[cluster], 0, CLUSTER_STATEMENTS);
        assert_sized(&input, &format!("{cluster:?}"));
    }
}

/// Clusters of several sizes at several places in one body.
#[test]
fn several_clusters_are_sized_where_they_are() {
    let clusters = [(6_000, 100), (1_500, 100), (3_500, 60), (2_700, 100)];
    let input = clustered_work(&clusters, 0, CLUSTER_STATEMENTS);
    assert_sized(&input, "several clusters");
}

/// A frame of hundreds of values makes each region function's loads and stores of them, which
/// hold no loop, a large fixed overhead beside its items' checkpoints. Pieces holding a cluster
/// are sized with both.
#[test]
fn wide_frames_are_sized_with_their_clusters() {
    for locals in [600, 700, 990] {
        for loops in [2_700, 20_000] {
            let input = clustered_work(&[(loops, 100)], locals, WIDE_STATEMENTS);
            assert_sized(&input, &format!("{loops} loops, {locals} locals"));
        }
    }
}

/// Every region of a flat body leaves a call stub in that body, and each stub loads and stores
/// every frame value. With 990 values a stub is about 5.9 KB, so about 16 of them fill the outline
/// limit, and this body needs more regions than that. They are grouped into regions that hold
/// their stubs, every piece meets its limit, and forks rewind through the groups.
#[test]
fn a_flat_body_too_wide_for_its_region_stubs_groups_them() {
    let input = clustered_work(&[], WIDE_FRAME, FLAT_STATEMENTS);
    let processed = assert_sized(&input, "flat body");
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let comparison = oracle::compare(&engines, &input, &processed.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert!(
        matches!(comparison, oracle::Comparison::Matched { forks } if forks > 0),
        "{comparison:?}"
    );
}

/// A body nested three constructs deep, whose stubs are grouped at least two levels deep with
/// exits that leave every group: a taken `br_if` and a `br_table` to the outer labels, a taken
/// `return`, and a `try_table` that forks and throws. Every piece meets its limit, and forks
/// rewind through the groups and their exits.
#[test]
fn grouped_regions_route_exits_and_rewinds_through_every_level() {
    let input = nested_exits_work();
    let options = ProcessOptions {
        transform: wafflify::TransformOptions {
            split_copies_above: NESTED_LIMIT,
            outline_above: NESTED_LIMIT,
            ..wafflify::TransformOptions::default()
        },
        ..ProcessOptions::default()
    };
    let (processed, _) = processed_with(&input, &options);
    assert_eq!(processed.functions_over_target, 0);
    assert_eq!(processed.cutoff_breaches, 0);
    let work = defined_functions(&input).start + WORK_POSITION;
    let depth = call_depth(&processed, work);
    assert!(depth >= GROUPED_DEPTH, "call depth {depth}");
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, &input);
    let comparison = oracle::compare(&engines, &input, &processed.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert!(
        matches!(comparison, oracle::Comparison::Matched { forks } if forks > 0),
        "{comparison:?}"
    );
}

/// The split and outline limit for `nested_exits_work`, low enough that its 300 values need
/// groups of groups.
const NESTED_LIMIT: u32 = 9_000;
/// `$work`'s position among `nested_exits_work`'s defined functions.
const WORK_POSITION: u32 = 1;
/// The fewest calls from `$work`'s body to a region under two group levels: the body calls the
/// outer group, which calls the inner group, which calls the region.
const GROUPED_DEPTH: u32 = 3;
const NESTED_LOCALS: u32 = 300;
const NESTED_STATEMENTS: u32 = 6_000;
/// The statement of `nested_exits_work` that forks, in the part every pass runs.
const NESTED_FORK_AT: u32 = NESTED_STATEMENTS / 6;

/// A fork program whose `$work`, with NESTED_LOCALS locals, runs a `block`/`loop`/`block` nest of
/// NESTED_STATEMENTS statements in three parts three times over, forking once in the first part.
/// The first pass forks and throws inside a `try_table`, then loops; the second leaves the inner block through a `br_table`, then
/// loops; the third leaves through a `br_if` to the outer block when `$mode` is 0 and through a
/// `return` when it is 1. `_start` runs both modes.
fn nested_exits_work() -> Vec<u8> {
    let part = |from: u32, to: u32| -> String {
        (from..to)
            .map(|statement| {
                if statement == NESTED_FORK_AT {
                    return String::from(
                        "(local.set $acc (i32.add (local.get $acc) (call $fork)))\n",
                    );
                }
                format!("(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))\n")
            })
            .collect()
    };
    let third = NESTED_STATEMENTS / 3;
    let (first, second, last) = (
        part(0, third),
        part(third, 2 * third),
        part(2 * third, NESTED_STATEMENTS),
    );
    let declared = "(local i32) ".repeat(NESTED_LOCALS as usize);
    let set: String = (0..NESTED_LOCALS)
        .map(|local| format!("(local.set {} (i32.const {local}))\n", local + 3))
        .collect();
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (tag $boom)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (param $mode i32) (result i32) (local $acc i32) (local $pass i32) {declared}
              {set}
              (block $out
                (loop $again
                  (local.set $pass (i32.add (local.get $pass) (i32.const 1)))
                  (block $inner
                    {first}
                    (br_if $out (i32.and (i32.eq (local.get $pass) (i32.const 3))
                                         (i32.eqz (local.get $mode))))
                    (if (i32.eq (local.get $pass) (i32.const 3))
                      (then (return (i32.add (local.get $acc) (i32.const 7)))))
                    (block $caught
                      (try_table (catch_all $caught)
                        (local.set $acc (i32.add (local.get $acc) (call $fork)))
                        (throw $boom)))
                    {second}
                    (if (i32.ge_u (local.get $pass) (i32.const 2))
                      (then (br_table $inner $again $out
                                      (i32.sub (local.get $pass) (i32.const 2)))))
                    {last})
                  (br $again)))
              (local.get $acc))
            (func (export "_start")
              (call $log (call $work (i32.const 0)))
              (call $log (call $work (i32.const 1)))))"#,
        common::SUSPEND
    ))
}

/// The most calls in a chain among the output functions that come from source function
/// `source`.
fn call_depth(processed: &wafflify::Processed, source: u32) -> u32 {
    let imported = function_imports(&processed.bytes).len() as u32;
    let bodies = Parser::new(0)
        .parse_all(&processed.bytes)
        .filter_map(|payload| match payload {
            Ok(Payload::CodeSectionEntry(body)) => Some(body),
            _ => None,
        });
    let mut calls = std::collections::BTreeMap::<u32, Vec<u32>>::new();
    for (function, body) in (imported..).zip(bodies) {
        if processed.functions.source(function) != Some(source) {
            continue;
        }
        let mut reader = body.get_operators_reader().unwrap();
        let mut callees = Vec::new();
        while !reader.eof() {
            if let Operator::Call { function_index } = reader.read().unwrap() {
                callees.push(function_index);
            }
        }
        calls.insert(function, callees);
    }
    let mut depths = std::collections::BTreeMap::new();
    let functions: Vec<u32> = calls.keys().copied().collect();
    functions
        .into_iter()
        .map(|function| chain(function, &calls, &mut depths))
        .max()
        .unwrap_or(0)
}

/// The most calls in a chain from `function` through `calls`, memoized in `depths`.
fn chain(
    function: u32,
    calls: &std::collections::BTreeMap<u32, Vec<u32>>,
    depths: &mut std::collections::BTreeMap<u32, u32>,
) -> u32 {
    if let Some(depth) = depths.get(&function) {
        return *depth;
    }
    let callees = calls.get(&function).cloned().unwrap_or_default();
    let depth = callees
        .into_iter()
        .filter(|callee| calls.contains_key(callee))
        .map(|callee| 1 + chain(callee, calls, depths))
        .max()
        .unwrap_or(0);
    depths.insert(function, depth);
    depth
}

/// Each region function returns every frame value on its end and on each exit, and a zero for
/// each on a capture; a region that can return also returns zeros for the function's results on
/// every path but its return. With 990 values those paths are most of a region function, so a
/// region whose items branch to four labels outside it, or to five, still meets its limit, as
/// does one whose function returns wide results.
#[test]
fn a_region_is_sized_with_every_return_path_it_has() {
    for (exits, vectors, limit) in EXIT_CASES {
        // A region that returns takes the values and the results back, so they stay within the
        // most values a function returns.
        let input = exiting_work(exits, vectors, WIDE_FRAME as usize - vectors);
        let options = ProcessOptions {
            transform: wafflify::TransformOptions {
                split_copies_above: limit,
                outline_above: limit,
                ..wafflify::TransformOptions::default()
            },
            ..ProcessOptions::default()
        };
        let (processed, targets) = processed_with(&input, &options);
        let case = format!("{exits} exits, {vectors} vector results at {limit} bytes");
        assert!(targets.missed.is_empty(), "{case}: {targets:?}");
        assert_eq!(processed.functions_over_target, 0, "{case}");
        assert_eq!(processed.cutoff_breaches, 0, "{case}");
    }
}

/// Exits per region and outline limits where a region's return paths at WIDE_FRAME values are
/// about two thirds of it: four exits and five. At 30,000 bytes a function with five exits has no
/// room for two 6 KB stubs, so its regions can't be grouped. The last case's function also returns WIDE_RESULTS vectors,
/// whose zeros are 18 bytes each.
const EXIT_CASES: [(usize, usize, u32); 4] = [
    (4, 0, 30_000),
    (4, 0, 32_000),
    (5, 0, 32_000),
    (4, WIDE_RESULTS, 32_000),
];
const WIDE_RESULTS: usize = 12;
const EXIT_STATEMENTS: u32 = 6_000;
const EXIT_EVERY: u32 = 50;

/// A fork program whose `$work`, with `locals` locals besides `$acc` and a `v128` local, runs
/// EXIT_STATEMENTS statements in `exits` nested blocks. Every EXIT_EVERY statements it branches
/// to `exits` labels outside them on conditions that never hold: the outermost block, the
/// function (a `return`), then each block inside the outermost. It returns `$acc` and `vectors`
/// copies of the `v128` local.
fn exiting_work(exits: usize, vectors: usize, locals: usize) -> Vec<u8> {
    let returned = returned(vectors);
    let branches: String = (0..exits)
        .map(|exit| {
            let never = format!("(i32.eq (local.get $acc) (i32.const -{}))", exit + 1);
            match exit {
                0 => format!("(br_if $b0 {never})\n"),
                1 => format!("(if {never} (then (return {returned})))\n"),
                _ => format!("(br_if $b{} {never})\n", exit - 1),
            }
        })
        .collect();
    let body = nested_statements(&branches, exits, EXIT_STATEMENTS);
    work_program(&body, locals, vectors)
}

/// A fork program like `exiting_work`'s whose `$work` has `locals` locals and runs
/// `statements` statements in `blocks` nested blocks. Every EXIT_EVERY statements a `br_table`
/// on a condition that never holds branches to every block.
fn switching_work(blocks: usize, locals: usize, statements: u32) -> Vec<u8> {
    let labels: String = (0..blocks).map(|block| format!(" $b{block}")).collect();
    let never = "(i32.lt_s (local.get $acc) (i32.const -1))";
    let switch = format!("(if {never} (then (br_table{labels} (local.get $acc))))\n");
    work_program(&nested_statements(&switch, blocks, statements), locals, 0)
}

/// `statements` statements adding to `$acc` in `blocks` nested blocks `$b0`, `$b1`, ..., with
/// `branches` before every EXIT_EVERY-th and a fork halfway.
fn nested_statements(branches: &str, blocks: usize, statements: u32) -> String {
    let mut body = String::new();
    for statement in 0..statements {
        if statement % EXIT_EVERY == 0 {
            body.push_str(branches);
        }
        if statement == statements / 2 {
            body.push_str("(local.set $acc (i32.add (local.get $acc) (call $fork)))\n");
        }
        body.push_str(&format!(
            "(local.set $acc (i32.add (local.get $acc) (i32.const {statement})))\n"
        ));
    }
    (0..blocks)
        .rev()
        .fold(body, |inner, block| format!("(block $b{block} {inner})"))
}

/// What `$work` returns: `$acc` and `vectors` copies of its `v128` local.
fn returned(vectors: usize) -> String {
    format!("(local.get $acc){}", " (local.get $vector)".repeat(vectors))
}

/// A fork program whose `$work`, with `locals` locals besides `$acc` and a `v128` local, runs
/// `body` and returns `$acc` and `vectors` copies of the `v128` local.
fn work_program(body: &str, locals: usize, vectors: usize) -> Vec<u8> {
    let results = format!("(result i32{})", " v128".repeat(vectors));
    let returned = returned(vectors);
    let drops = "(drop) ".repeat(vectors);
    let declared = "(local i32) ".repeat(locals);
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work {results} (local $acc i32) (local $vector v128) {declared}
              {body}
              {returned})
            (func (export "_start") (call $work) {drops} (call $log)))"#,
        common::SUSPEND
    ))
}

/// `input` processed with split and outline limits of `limit` bytes, in a thread so a selection
/// that doesn't end fails the test at HANG_CAP.
fn processed_promptly(input: &[u8], limit: u32) -> wafflify::Processed {
    let options = ProcessOptions {
        transform: wafflify::TransformOptions {
            split_copies_above: limit,
            outline_above: limit,
            ..wafflify::TransformOptions::default()
        },
        ..ProcessOptions::default()
    };
    let (sender, receiver) = std::sync::mpsc::channel();
    let source = input.to_vec();
    std::thread::spawn(move || {
        let processed = process(&source, &options).unwrap();
        let _ = sender.send(processed);
    });
    match receiver.recv_timeout(HANG_CAP) {
        Ok(processed) => processed,
        Err(RecvTimeoutError::Timeout) => panic!("process did not finish within {HANG_CAP:?}"),
        Err(RecvTimeoutError::Disconnected) => panic!("process failed"),
    }
}

/// Far longer than processing these fixtures takes, even unoptimized.
const HANG_CAP: std::time::Duration = std::time::Duration::from_secs(120);

/// `processed` runs as `input` does and forks.
fn runs_as_source(input: &[u8], processed: &wafflify::Processed) {
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, input);
    let comparison = oracle::compare(&engines, input, &processed.bytes, &expected)
        .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert!(
        matches!(comparison, oracle::Comparison::Matched { forks } if forks > 0),
        "{comparison:?}"
    );
}

/// With WIDE_FRAME values, a region function's return paths for MANY_EXITS exits leave it less
/// room than two of its 6 KB stubs take, so no group holds them at the limit and the body can't
/// meet it. Outlining then takes the first larger budget whose regions hold their stubs: every
/// body comes to at most an eighth over the limit, under the optimizing tier's cutoff, instead of
/// the body left whole.
#[test]
fn stubs_no_group_holds_at_the_limit_take_a_larger_budget() {
    let input = exiting_work(MANY_EXITS, 0, WIDE_FRAME as usize);
    let processed = processed_promptly(&input, MANY_EXITS_LIMIT);
    assert_eq!(processed.cutoff_breaches, 0);
    let first_larger = MANY_EXITS_LIMIT + MANY_EXITS_LIMIT / 8;
    assert!(
        processed.largest_body_bytes <= first_larger as usize,
        "largest body {}",
        processed.largest_body_bytes
    );
    runs_as_source(&input, &processed);
}

const MANY_EXITS: usize = 6;
const MANY_EXITS_LIMIT: u32 = 32_000;

/// A region that returns takes the frame's values and the function's results back. With
/// WIDE_FRAME locals and WIDE_RESULTS vector results that is over the most values a function
/// returns, so no region may hold a `return`: selection ends each region before one and doesn't
/// try longer ones, so the body is left over its limit at once, and it still runs as the source
/// does.
#[test]
fn a_body_whose_returns_no_region_may_hold_is_left_over_its_limit() {
    let input = exiting_work(RETURNING_EXITS, WIDE_RESULTS, WIDE_FRAME as usize);
    let processed = processed_promptly(&input, MANY_EXITS_LIMIT);
    assert_eq!(processed.functions_over_target, 1);
    assert_eq!(processed.cutoff_breaches, 0);
    runs_as_source(&input, &processed);
}

/// `exiting_work`'s first two exits: the outermost block and a `return`.
const RETURNING_EXITS: usize = 2;

/// With SWITCH_LOCALS values, a region holding a `br_table` to SWITCH_BLOCKS labels returns every
/// value on 31 paths: over 90 KB, so with its stub it is over the optimizing tier's cutoff at any
/// limit. Selection leaves the body whole rather than cut it into many such regions: one body
/// over the cutoff, and an output a small multiple of the input. Processing such a body is
/// checked here, not run: an engine takes about a minute to compile it unoptimized.
#[test]
fn a_body_whose_regions_would_all_be_over_the_cutoff_is_left_whole() {
    let input = switching_work(SWITCH_BLOCKS, SWITCH_LOCALS, SWITCH_STATEMENTS);
    let processed = processed_promptly(&input, wafflify::OUTLINE_ABOVE);
    assert!(
        processed.cutoff_breaches <= 1,
        "{} bodies over the cutoff",
        processed.cutoff_breaches
    );
    assert!(
        processed.bytes.len() <= SWITCH_GROWTH * input.len(),
        "{} bytes from {}",
        processed.bytes.len(),
        input.len()
    );
}

const SWITCH_BLOCKS: usize = 30;
const SWITCH_LOCALS: usize = 978;
const SWITCH_STATEMENTS: u32 = 30_000;
/// The most output bytes per input byte: the whole body processed is about twice the input,
/// cut into regions over the cutoff it is over ten times.
const SWITCH_GROWTH: usize = 4;

/// Locals in a frame near the most values a region function takes and returns.
const WIDE_FRAME: u32 = 990;
/// Plain statements in a flat `clustered_work` body that needs more regions than the outline
/// limit holds stubs for at WIDE_FRAME locals.
const FLAT_STATEMENTS: u32 = 170_000;

/// `input` processes with every sized body within its limit, no breach, and no body over the
/// outline limit.
fn assert_sized(input: &[u8], case: &str) -> wafflify::Processed {
    let (processed, _) = processed_within_limits(input);
    let fork = processed
        .fork
        .as_ref()
        .expect("the module imports the intrinsic");
    assert!(fork.normal_outlined_functions > 0, "{case}: {fork:?}");
    assert_eq!(processed.functions_over_target, 0, "{case}");
    assert_eq!(processed.cutoff_breaches, 0, "{case}");
    assert!(
        processed.largest_body_bytes <= wafflify::OUTLINE_ABOVE as usize,
        "{case}: largest body {} bytes",
        processed.largest_body_bytes
    );
    processed
}

/// A fork program whose `$work` function has `locals` locals besides `$acc`, each written once,
/// and a body of `statements` plain statements with a fork every DENSE_FORK_EVERY. Each
/// cluster `(items, percent)` sits at its own evenly spaced statement: `items` items of which
/// `percent` in a hundred are empty loops and the rest statements.
fn clustered_work(clusters: &[(u32, u32)], locals: u32, statements: u32) -> Vec<u8> {
    let add = |n: u32| format!("(local.set $acc (i32.add (local.get $acc) (i32.const {n})))\n");
    let mut body = String::new();
    for local in 1..=locals {
        body.push_str(&format!("(local.set {local} (i32.const {local}))\n"));
    }
    let spacing = statements / (clusters.len() as u32 + 1);
    for statement in 0..statements {
        let at = statement / spacing;
        if statement % spacing == 0 && (1..=clusters.len() as u32).contains(&at) {
            let (items, percent) = clusters[at as usize - 1];
            for item in 0..items {
                // `percent` in each hundred items, spread evenly.
                if (item + 1) * percent / 100 > item * percent / 100 {
                    body.push_str("(loop)\n");
                } else {
                    body.push_str(&add(item));
                }
            }
        }
        if statement % DENSE_FORK_EVERY == DENSE_FORK_EVERY / 2 {
            body.push_str("(drop (call $fork))\n");
            continue;
        }
        body.push_str(&add(statement));
    }
    let declared = "(local i32) ".repeat(locals as usize);
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) (local $acc i32) {declared} {body} (local.get $acc))
            (func (export "_start") (call $log (call $work))))"#,
        common::SUSPEND
    ))
}

/// Instrumenting the input alone grows this body past the engines' function size limit. The
/// transform sizes its pieces with their checkpoints, so each meets the limits once
/// instrumented.
#[test]
fn a_body_past_the_function_size_limit_once_instrumented_is_cut() {
    let input = looped_work(HUGE_LOOPS);
    let alone = interrupt::instrument(&input, &InterruptOptions::default(), &[]);
    assert!(
        alone.is_err(),
        "the instrumented input is too large to validate"
    );
    let (processed, _) = processed_within_limits(&input);
    assert_eq!(processed.cutoff_breaches, 0);
    assert_eq!(processed.functions_over_target, 0);
}

/// A fork program whose `$work` body is `loops` empty loops with a fork in the middle.
fn looped_work(loops: u32) -> Vec<u8> {
    let half = "(loop)\n".repeat(loops as usize / 2);
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) {half} (drop (call $fork)) {half} (i32.const 0))
            (func (export "_start") (call $log (call $work))))"#,
        common::SUSPEND
    ))
}

/// Empty loops in `looped_work` whose checkpoints take its body past 7,654,321 bytes.
const HUGE_LOOPS: u32 = 700_000;

/// Plain statements in `clustered_work`, about 960 KB of code.
const CLUSTER_STATEMENTS: u32 = 110_000;
/// Plain statements in a wide frame's `clustered_work`, about 350 KB of code.
const WIDE_STATEMENTS: u32 = 40_000;

/// Statements in `dense_work` at which the checkpoints add about the outline limit.
const CLIFF_STATEMENTS: u32 = 260_000;
const DENSE_LOOP_EVERY: u32 = 60;
const DENSE_FORK_EVERY: u32 = 20_000;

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
