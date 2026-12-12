//! The frame is returned on fallthrough and on every outward branch. Capture also returns
//! zeros for the frame, and a region with a return pads its other paths with result zeros.

use super::{WIDE_FRAME, check_sources, common, oracle};
use wafflify::{ProcessOptions, TransformOptions, fork_transform, process};

fn options(limit: u32) -> ProcessOptions {
    ProcessOptions {
        transform: TransformOptions {
            split_copies_above: limit,
            outline_above: limit,
            ..TransformOptions::default()
        },
        ..ProcessOptions::default()
    }
}

/// Check the instrumented code section independently of the chooser and the stats.
fn checked(input: &[u8], limit: u32) -> wafflify::Processed {
    let options = options(limit);
    let output = process(input, &options).unwrap();
    let transformed = fork_transform(input, &options).unwrap();
    let targets = oracle::check_targets(&transformed, &output.bytes).unwrap();
    assert_eq!(targets.over.len(), output.functions_over_target as usize);
    let largest = oracle::body_sizes(&output.bytes)
        .into_iter()
        .map(|(_, size)| size)
        .max()
        .unwrap();
    assert_eq!(output.largest_body_bytes, largest);
    check_sources(input, &options, &output).unwrap();
    output
}

#[test]
fn wide_regions_fit_with_all_their_exits() {
    for (exits, vectors, limit) in [
        (4, 0, 30_000),
        (4, 0, CUSTOM),
        (5, 0, CUSTOM),
        (4, WIDE_RESULTS, CUSTOM),
        (6, 0, CUSTOM),
    ] {
        let input = exiting_work(exits, vectors, WIDE_FRAME as usize - vectors);
        let output = checked(&input, limit);
        let case = format!("{exits} exits, {vectors} vectors at {limit}");
        assert!(output.largest_body_bytes <= limit as usize, "{case}");
        assert_eq!(output.cutoff_breaches, 0, "{case}");
        assert_eq!(output.functions_over_target, 0, "{case}");
    }
}

const CUSTOM: u32 = 32_000;

/// A switch returning the frame along 16 edges leaves no room for items at the requested
/// limit. The already oversized normal body is exempt. Its resume body must still fit
/// the optimizing tier, and the original requested limit remains missed.
#[test]
fn an_exempt_normal_body_and_a_breaching_resume_are_distinct() {
    let input = switching_work(16, 978, 12_000);
    let output = checked(&input, CUSTOM);
    let fork = output.fork.unwrap();
    assert_eq!(output.cutoff_breaches, 0);
    assert_eq!(output.functions_over_target, 1);
    assert_eq!(fork.input_bodies_over_cutoff, 1);
    assert_eq!(fork.normal_bodies_over_cutoff, 1);
    assert_eq!(fork.normal_outlined_functions, 0);
    assert_eq!(fork.rewind_bodies_over_cutoff, 0);
    assert!(fork.outlined_functions > 0);
}

/// Each 343-byte run keeps a value on the stack until the drop. Replacing all 400 runs
/// with stubs still leaves a caller over the cutoff. At 1,024 bytes the first three
/// selections can each cut the runs, and the fourth has no room for the returns. A fifth
/// selection at the default budget would change the outcome. At 800 bytes the third
/// selection is empty, leaving the fourth free to rescue the resume.
#[test]
fn an_empty_fourth_selection_cannot_grant_a_fifth() {
    let input = indivisible_runs();
    let full = process(&input, &options(1_024)).unwrap();
    assert_eq!(full.cutoff_breaches, 1);
    assert_eq!(full.fork.unwrap().outlined_functions, 0);
    let spare = process(&input, &options(800)).unwrap();
    assert_eq!(spare.cutoff_breaches, 0);
    assert_eq!(spare.functions_over_target, 1);
    assert!(spare.fork.unwrap().outlined_functions > 0);
}

fn indivisible_runs() -> Vec<u8> {
    let locals = "(local i32) ".repeat(70);
    let run = format!("i32.const 0 {} drop\n", "i32.eqz ".repeat(340));
    let body = run.repeat(400);
    common::program(&format!(
        r#"(func (export "_start") {locals} (drop (call $fork)) {body})"#
    ))
}

#[test]
fn dense_switch_preserves_the_single_existing_breach() {
    let input = switching_work(30, 978, 30_000);
    for limit in [wafflify::OUTLINE_ABOVE, CUSTOM] {
        let output = checked(&input, limit);
        let fork = output.fork.unwrap();
        assert_eq!(output.cutoff_breaches, 1);
        assert_eq!(fork.rewind_bodies_over_cutoff, 1);
        assert_eq!(fork.normal_bodies_over_cutoff, 1);
        assert_eq!(fork.outlined_functions + fork.normal_outlined_functions, 0);
    }
}

/// A return would put the region over the engine's result count. The remaining runs are
/// shorter than a stub, so a miss below the cutoff is the correct outcome.
#[test]
fn returns_that_cannot_fit_stay_in_the_caller() {
    let input = exiting_work(2, WIDE_RESULTS, WIDE_FRAME as usize);
    let output = checked(&input, CUSTOM);
    let fork = output.fork.as_ref().unwrap();
    assert_eq!(output.functions_over_target, 1);
    assert_eq!(output.cutoff_breaches, 0);
    assert_eq!(fork.outlined_functions + fork.normal_outlined_functions, 0);
    runs_as_source(&input, &output);
}

fn runs_as_source(input: &[u8], output: &wafflify::Processed) {
    let engines = oracle::engine();
    let expected = oracle::reference(&engines, input);
    let comparison = oracle::compare(&engines, input, &output.bytes, &expected).unwrap();
    assert!(
        matches!(comparison, oracle::Comparison::Matched { forks } if forks > 0),
        "{comparison:?}"
    );
}

/// These blocks exceed the fit depth. A single table targets every label, but the branches
/// inside the indivisible construct do not turn into 1,400 outward exits.
#[test]
fn deep_branch_table_preserves_the_existing_cutoff_count() {
    const DEPTH: usize = 1_400;
    let labels: String = (0..DEPTH).map(|block| format!(" $b{block}")).collect();
    let open: String = (0..DEPTH)
        .map(|block| format!("block $b{block}\n"))
        .collect();
    let switch = format!(
        "(if (i32.lt_s (local.get $acc) (i32.const -1)) (then (br_table{labels} (local.get $acc))))\n"
    );
    let body = format!(
        "{open}{switch}{}{}",
        nested_statements("", 0, 14_000),
        "end\n".repeat(DEPTH)
    );
    let input = work_program(&body, 10, 0);
    let output = checked(&input, wafflify::OUTLINE_ABOVE);
    assert_eq!(output.cutoff_breaches, 1);
    assert_eq!(output.functions_over_target, 1);
    runs_as_source(&input, &output);
}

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
