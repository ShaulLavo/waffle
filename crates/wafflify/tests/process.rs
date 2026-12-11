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
use wafflify::{Fit, ProcessError, ProcessOptions, TransformError, fork_transform, process};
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
                check_limits(&transformed, &processed)?;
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

/// Every compact body the transform sized meets its limit in the processed module: the
/// transform keeps the compact form only for a body that fits. Any other sized body meets its
/// limit or is counted in `functions_over_target`, which counts exactly the functions with a
/// body that misses: a body the transform could not fit under its lowered limit, such as one the
/// outliner finds no cut in, stays over.
fn check_limits(
    transformed: &wafflify::Transformed,
    processed: &wafflify::Processed,
) -> Result<(), String> {
    let before = oracle::body_sizes(&transformed.bytes);
    let after = oracle::body_sizes(&processed.bytes);
    let mut over = std::collections::BTreeSet::new();
    for target in &transformed.targets {
        let (body, limit) = (target.body as usize, target.bytes as usize);
        let (before, after) = (before[body].1, after[body].1);
        if after <= limit {
            continue;
        }
        over.insert(target.position);
        if target.fit == Fit::Whole {
            return Err(format!(
                "compact body {body} grew from {before} to {after} bytes, over its {limit}"
            ));
        }
    }
    if over.len() as u32 != processed.functions_over_target {
        return Err(format!(
            "{} functions over target, {} counted",
            over.len(),
            processed.functions_over_target
        ));
    }
    Ok(())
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
/// are under the default limits and over the cutoff once instrumented: `process` leaves room for
/// the checkpoints, so it splits the copy and outlines the normal body, and nothing crosses.
#[test]
fn process_sizes_bodies_for_their_checkpoints() {
    let cutoff = wafflify::OPTIMIZING_TIER_MAX_BODY_BYTES as usize;
    let input = edge_work();
    let options = ProcessOptions::default();
    let sized_without_room = wafflify::transform(&input, &options.transform).unwrap();
    assert_eq!(sized_without_room.stats.split_copies, 0);
    assert_eq!(sized_without_room.stats.normal_outlined_functions, 0);
    let instrumented = interrupt::instrument(
        &sized_without_room.bytes,
        &options.interrupt,
        &sized_without_room.hints,
    )
    .unwrap();
    let crossing = oracle::body_sizes(&instrumented.bytes)
        .into_iter()
        .filter(|(_, bytes)| *bytes > cutoff)
        .count();
    assert_eq!(crossing, 2, "the fixture's normal body and copy both cross");
    let processed = process(&input, &options).unwrap();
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
/// whole. More room can't fit it: sizing measures it once, gives its function room, finds the
/// transform still can't cut it, and stops after that second pass with the function counted.
#[test]
fn sizing_stops_when_more_room_changes_nothing() {
    let processed = process(&shielded_work(), &ProcessOptions::default()).unwrap();
    assert_eq!(processed.sizing_passes, 2);
    assert_eq!(processed.functions_over_target, 1);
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

/// A body whose checkpoints add about as much as the outline limit: room taken whole from every
/// piece would leave the outliner none, and it would emit the body in one piece. Scaled by each
/// piece's share, the room keeps every piece and its checkpoints under the limit.
#[test]
fn room_for_checkpoints_scales_with_each_piece() {
    let input = dense_work(CLIFF_STATEMENTS);
    let processed = process(&input, &ProcessOptions::default()).unwrap();
    let fork = processed.fork.expect("the module imports the intrinsic");
    // As few pieces as the limit allows, give or take: not one body, and not thousands of
    // slivers cut to a limit the whole function's room has nearly used up.
    let fewest = fork.original_body_bytes / wafflify::OUTLINE_ABOVE as usize;
    let pieces = fork.normal_outlined_functions as usize;
    assert!(
        (fewest..=2 * fewest).contains(&pieces),
        "{pieces} pieces: {fork:?}"
    );
    assert_eq!(processed.cutoff_breaches, 0);
    assert_eq!(processed.functions_over_target, 0);
    assert!(
        processed.largest_body_bytes <= wafflify::OUTLINE_ABOVE as usize,
        "largest body {} bytes",
        processed.largest_body_bytes
    );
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
/// the cluster carries all of its checkpoints, however small the piece. Sizing converges, with
/// nothing over its limit and no breach, for clusters that grow by a third of the limit, about
/// two thirds of it, one mixed with statements, and one whose growth alone is over the limit.
/// A miss caps the function's pieces at the limit less the growth; a piece that then misses with
/// more growth than the limit gets the cap of the densest code, which every piece meets, so a
/// third pass is the most these need.
#[test]
fn clustered_checkpoints_converge() {
    for (loops, percent) in [(1_500, 100), (2_700, 100), (3_500, 60), (6_000, 100)] {
        let input = clustered_work(loops, percent);
        let processed = process(&input, &ProcessOptions::default()).unwrap();
        let passes = processed.sizing_passes;
        assert_eq!(
            processed.functions_over_target, 0,
            "{loops} at {percent}%, {passes} passes"
        );
        assert_eq!(processed.cutoff_breaches, 0, "{loops} at {percent}%");
        assert!(passes <= 3, "{loops} at {percent}%: {passes} passes");
        assert!(
            processed.largest_body_bytes <= wafflify::OUTLINE_ABOVE as usize,
            "{loops} at {percent}%: largest body {} bytes",
            processed.largest_body_bytes
        );
    }
}

/// A fork program whose `$work` body is CLUSTER_STATEMENTS plain statements with a fork every
/// DENSE_FORK_EVERY, and, in the middle, `items` items of which `percent` in a hundred are empty
/// loops and the rest statements.
fn clustered_work(items: u32, percent: u32) -> Vec<u8> {
    let add = |n: u32| format!("(local.set $acc (i32.add (local.get $acc) (i32.const {n})))\n");
    let mut body = String::new();
    for statement in 0..CLUSTER_STATEMENTS {
        if statement == CLUSTER_STATEMENTS / 2 {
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

/// A frame of WIDE_LOCALS values makes each region function's loads and stores of them, which
/// hold no loop, a large fixed overhead. Only the items a region holds grow, so only they leave
/// room for the checkpoints of a body that is mostly empty loops. Scaling the overhead too would
/// leave each region a handful of items, and the body would stay whole and far over the cutoff.
#[test]
fn a_wide_frame_keeps_room_for_its_regions_items() {
    let processed = process(&wide_work(), &ProcessOptions::default()).unwrap();
    let fork = processed.fork.expect("the module imports the intrinsic");
    assert!(fork.normal_outlined_functions > 0, "{fork:?}");
    assert_eq!(processed.cutoff_breaches, 0);
    assert_eq!(processed.functions_over_target, 0);
    assert!(
        processed.largest_body_bytes <= wafflify::OUTLINE_ABOVE as usize,
        "largest body {} bytes",
        processed.largest_body_bytes
    );
}

/// A fork program whose `$work` function has WIDE_LOCALS locals, each written once, and then
/// WIDE_ITEMS items, nine in ten of them empty loops.
fn wide_work() -> Vec<u8> {
    let mut body = String::new();
    for local in 0..WIDE_LOCALS {
        body.push_str(&format!("(local.set {local} (i32.const {local}))\n"));
    }
    for item in 0..WIDE_ITEMS {
        if item % DENSE_FORK_EVERY == DENSE_FORK_EVERY / 2 {
            body.push_str("(drop (call $fork))\n");
        } else if item % 10 == 0 {
            body.push_str(&format!(
                "(local.set 0 (i32.add (local.get {}) (local.get 0)))\n",
                item % WIDE_LOCALS
            ));
        } else {
            body.push_str("(loop)\n");
        }
    }
    let locals = "(local i32) ".repeat(WIDE_LOCALS as usize);
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) {locals} {body} (local.get 0))
            (func (export "_start") (call $log (call $work))))"#,
        common::SUSPEND
    ))
}

/// Instrumenting the input alone grows this body past the engines' function size limit. The
/// estimate of that growth is never shipped, so it is no error: the transform cuts the body into
/// pieces that each meet the limits once instrumented.
#[test]
fn an_estimate_past_the_function_size_limit_still_sizes() {
    let input = looped_work(HUGE_LOOPS);
    let estimate = interrupt::instrument(&input, &InterruptOptions::default(), &[]);
    assert!(
        estimate.is_err(),
        "the instrumented input is too large to validate"
    );
    let processed = process(&input, &ProcessOptions::default()).unwrap();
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

const WIDE_LOCALS: u32 = 900;
const WIDE_ITEMS: u32 = 25_000;

/// Plain statements in `clustered_work`, about 960 KB of code.
const CLUSTER_STATEMENTS: u32 = 110_000;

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
