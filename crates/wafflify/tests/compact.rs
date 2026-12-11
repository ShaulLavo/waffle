//! The compact capture form: when it applies, what a compact normal body looks like, and that a
//! compact function forks and resumes from every site.

mod common;
mod oracle;

use common::{operators, program};
use oracle::round_trip;
use wafflify::interrupt::{self, InterruptOptions};
use wafflify::{
    INLINING_MAX_BODY_BYTES, ProcessOptions, TransformOptions, Transformed, process, transform,
};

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
