//! The compact capture form: when it applies, what a compact normal body looks like, and that a
//! compact function forks and resumes from every site.

mod common;
mod oracle;

use common::{operators, program};
use oracle::round_trip;
use wafflify::interrupt::{self, InterruptOptions};
use wafflify::{
    INLINING_MAX_BODY_BYTES, ProcessOptions, TransformOptions, Transformed, fork_transform,
    process, transform,
};
use wasmparser::{Parser, Payload};

/// `_start` is defined function 6 in [`program`]'s input (after four imports, `$fork` and
/// `$fork_small`) and 5 in the output, which drops the suspend import.
const START: u32 = 6;

/// Two fork sites, with `$x` and `$y` live after the first and only `$x` after the second.
const TWO_SITES: &str = r#"(func (export "_start") (local $x i32) (local $y i64)
    (local.set $x (i32.const 3))
    (local.set $y (i64.const 9))
    (call $log (call $fork))
    (call $log64 (local.get $y))
    (call $log (call $fork))
    (call $log (local.get $x)))"#;

fn up_to(bytes: u32) -> TransformOptions {
    TransformOptions {
        compact_captures_up_to: bytes,
        ..TransformOptions::default()
    }
}

fn transformed(input: &[u8], options: &TransformOptions) -> Transformed {
    transform(input, options).unwrap_or_else(|error| panic!("transform failed: {error}"))
}

/// The encoded size of output function `index`'s body.
fn body_bytes(wasm: &[u8], index: u32) -> usize {
    oracle::body_sizes(wasm)
        .into_iter()
        .find(|(function, _)| *function == index)
        .map(|(_, bytes)| bytes)
        .expect("function")
}

/// `_start` with `sites` forks in a row, none of which leaves a local live.
fn sites(count: usize) -> Vec<u8> {
    let body = "(call $log (call $fork))".repeat(count);
    program(&format!(r#"(func (export "_start") {body})"#))
}

/// A compact normal body is the input body inside `block (result i32)`, with
/// `i32.const <site>; global.get $mode; br_if; drop` after each site and `return` at its end,
/// then one epilogue that saves the union of the sites' sets and returns.
#[test]
fn a_small_function_branches_to_one_epilogue() {
    let input = program(TWO_SITES);
    let output = transformed(&input, &TransformOptions::default());
    assert_eq!(
        output.stats.compact_functions, 1,
        "only `_start` has two sites"
    );
    let shifted = |operator: &String| match operator.strip_prefix("Call { function_index: ") {
        Some(index) => {
            let index: u32 = index.trim_end_matches(" }").parse().expect("index");
            format!("Call {{ function_index: {} }}", index - 1)
        }
        None => operator.clone(),
    };
    let mut original: Vec<String> = operators(&input, START).iter().map(shifted).collect();
    original.pop();
    let body = operators(&output.bytes, START - 1);
    assert!(body[0].starts_with("Block"), "{body:?}");
    let ret = body.iter().position(|op| op == "Return").expect("return");
    let mut rest = Vec::new();
    let mut captures = 0;
    let mut position = 1;
    while position < ret {
        if body[position + 1..]
            .first()
            .is_some_and(|op| op.starts_with("GlobalGet"))
        {
            assert_eq!(body[position], format!("I32Const {{ value: {captures} }}"));
            assert!(body[position + 2].starts_with("BrIf"), "{body:?}");
            assert_eq!(body[position + 3], "Drop");
            captures += 1;
            position += 4;
            continue;
        }
        rest.push(body[position].clone());
        position += 1;
    }
    assert_eq!(rest, original, "the body changed outside its captures");
    assert_eq!(captures, 2);
    let epilogue = &body[ret + 1..];
    assert_eq!(epilogue[0], "End");
    let union = &epilogue[1..3];
    assert!(
        union.iter().all(|op| op.starts_with("LocalGet")),
        "{epilogue:?}"
    );
    assert!(
        epilogue[3].starts_with("I32Const"),
        "the function ID: {epilogue:?}"
    );
    assert!(
        epilogue[4].starts_with("Call"),
        "the save helper: {epilogue:?}"
    );
    assert_eq!(epilogue[5..], ["End"]);
}

/// A compact function captured at each of its sites, with a different set live after each,
/// resumes at the right one: every option set the oracle runs includes the compact form.
#[test]
fn a_compact_function_forks_from_each_site() {
    let body = r#"(func (export "_start") (local $a i32) (local $b i64) (local $c f64)
        (local.set $a (i32.const 7))
        (call $log (call $fork))
        (local.set $b (i64.extend_i32_u (local.get $a)))
        (call $log (call $fork))
        (local.set $c (f64.convert_i64_u (local.get $b)))
        (call $log (call $fork))
        (call $logf64 (local.get $c)))"#;
    let output = transformed(&program(body), &TransformOptions::default());
    assert_eq!(output.stats.compact_functions, 1);
    let (_, forks) = round_trip(&program(body));
    assert_eq!(forks, 3);
}

/// The limit is on the compact normal body: at its size the function is compact, a byte under
/// it the function keeps the per-site form.
#[test]
fn the_limit_is_on_the_compact_body() {
    let input = program(TWO_SITES);
    let compact = transformed(&input, &up_to(u32::MAX));
    assert_eq!(compact.stats.compact_functions, 1);
    let size = body_bytes(&compact.bytes, START - 1) as u32;
    assert!(size <= INLINING_MAX_BODY_BYTES);
    assert_eq!(transformed(&input, &up_to(size)).stats.compact_functions, 1);
    assert_eq!(
        transformed(&input, &up_to(size - 1))
            .stats
            .compact_functions,
        0
    );
}

/// A function whose compact body would be over the limit keeps the per-site form, even when
/// the compact one is smaller.
#[test]
fn a_function_over_the_limit_keeps_the_per_site_form() {
    let input = sites(60);
    let everywhere = transformed(&input, &up_to(u32::MAX));
    assert_eq!(everywhere.stats.compact_functions, 1);
    let compact = body_bytes(&everywhere.bytes, START - 1);
    assert!(
        compact > INLINING_MAX_BODY_BYTES as usize,
        "{compact} bytes"
    );
    let default = transformed(&input, &TransformOptions::default());
    assert_eq!(default.stats.compact_functions, 0);
    assert!(body_bytes(&default.bytes, START - 1) > compact);
}

/// The compact form must be strictly smaller: with one site its block, branch and `return` cost
/// three bytes more than the per-site capture, so the function keeps the per-site form however
/// high the limit.
#[test]
fn the_compact_form_must_be_smaller() {
    let one = transformed(&sites(1), &up_to(u32::MAX));
    assert_eq!(one.stats.compact_functions, 0);
    let per_site = transformed(&sites(1), &up_to(0));
    assert_eq!(one.bytes, per_site.bytes);
    assert_eq!(
        transformed(&sites(2), &up_to(u32::MAX))
            .stats
            .compact_functions,
        1
    );
}

/// `process` decides on the body the engine runs: what instrumentation adds to the function
/// counts against the limit.
#[test]
fn process_counts_what_instrumentation_adds() {
    let body = r#"(func (export "_start") (local $i i32)
        (loop $again
          (call $log (call $fork))
          (call $log (call $fork))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $again (i32.lt_u (local.get $i) (i32.const 3)))))"#;
    let input = program(body);
    let size = body_bytes(&transformed(&input, &up_to(u32::MAX)).bytes, START - 1) as u32;
    let interrupt = InterruptOptions::default();
    let instrumented = interrupt::instrument(&input, &interrupt, &[]).expect("instrument");
    let growth = (body_bytes(&instrumented.bytes, START + 1) - body_bytes(&input, START)) as u32;
    assert!(growth > 0, "a loop header and the entry gain checkpoints");
    let processed = |limit: u32| {
        let options = ProcessOptions {
            transform: up_to(limit),
            interrupt,
        };
        let processed = process(&input, &options).expect("process");
        processed.fork.expect("a fork module").compact_functions
    };
    assert_eq!(transformed(&input, &up_to(size)).stats.compact_functions, 1);
    assert_eq!(processed(size), 0, "{size} bytes before instrumentation");
    assert_eq!(processed(size + growth), 1);
}

/// Every body `process` sized meets its limit in the processed module, unless the transform
/// could not fit it before instrumentation. Returns how many transform passes sizing took.
fn limits_met(input: &[u8]) -> u32 {
    let options = ProcessOptions::default();
    let processed = process(input, &options).expect("process");
    let transformed = fork_transform(input, &options).expect("transform");
    let before = defined_body_sizes(&transformed.bytes);
    let after = defined_body_sizes(&processed.bytes);
    for target in &transformed.targets {
        let (body, limit) = (target.body as usize, target.bytes as usize);
        assert!(
            after[body] <= limit || before[body] > limit,
            "body {body} is {} bytes after instrumentation, over its {limit}",
            after[body]
        );
    }
    assert_eq!(processed.functions_over_target, 0);
    // One pass to measure what the estimate missed, one to fit it; a third would transform the
    // module the same way again.
    assert!(
        processed.sizing_passes <= 2,
        "{} passes",
        processed.sizing_passes
    );
    processed.sizing_passes
}

/// Each defined function's encoded body size, in code section order.
fn defined_body_sizes(wasm: &[u8]) -> Vec<usize> {
    Parser::new(0)
        .parse_all(wasm)
        .filter_map(|payload| match payload {
            Ok(Payload::CodeSectionEntry(body)) => {
                let range = body.range();
                Some((range.end - range.start) as usize)
            }
            _ => None,
        })
        .collect()
}

/// `_start` with a loop, two forks and `pad` `nop`s, in a module with `globals` mutable globals
/// besides the ones the passes add.
fn with_globals(globals: u32, pad: usize) -> Vec<u8> {
    let declared = "(global (mut i32) (i32.const 0))\n".repeat(globals as usize);
    let nops = "nop ".repeat(pad);
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 1)
            {declared}
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func (export "_start") (local $i i32)
              (loop $l
                (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1)))
                  (i32.const 3))))
              (call $log (call $fork))
              {nops}
              (call $log (call $fork))))"#,
        common::SUSPEND
    ))
}

/// The transform's own globals move instrumentation's countdown global from a one-byte index to
/// a two-byte one when the input has 121 to 127 globals, so each checkpoint in the output is
/// wider than in the instrumented input. Bodies near the compact limit still meet it: `process`
/// checks the instrumented output and gives a function that misses more room. Every pad is tried,
/// so some body lands exactly on the limit, which meets it.
#[test]
fn compact_bodies_meet_the_limit_when_the_countdown_index_widens() {
    let mut corrected = 0;
    for globals in 121..=127 {
        for pad in 380..=410 {
            corrected += u32::from(limits_met(&with_globals(globals, pad)) > 1);
        }
    }
    assert!(corrected > 0, "no fixture sat at the limit's edge");
}

/// `_start` calls `$target` `calls` times after a fork site and `pad` `nop`s. `$target` is
/// function 128 in the input and 127 once the suspend import is gone, a one-byte index; the
/// interrupt pass's import makes it 128 again, two bytes, so every call is a byte wider in the
/// output than the estimate from the instrumented input says.
fn crossing_call(calls: usize, pad: usize) -> Vec<u8> {
    // Two imports, `$fork`, `_start` and 124 fillers put `$target` at index 128.
    let fillers = "(func)\n".repeat(124);
    let call_target = "(call $target)\n".repeat(calls);
    let nops = "nop ".repeat(pad);
    common::module(&format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 1)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func (export "_start")
              (call $log (call $fork))
              {nops}
              {call_target}
              (call $log (call $fork)))
            {fillers}
            (func $target))"#,
        common::SUSPEND
    ))
}

#[test]
fn compact_bodies_meet_the_limit_when_a_call_index_widens() {
    let mut corrected = 0;
    for pad in 300..=460 {
        corrected += u32::from(limits_met(&crossing_call(24, pad)) > 1);
    }
    assert!(corrected > 0, "no fixture sat at the limit's edge");
}
