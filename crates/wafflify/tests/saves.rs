//! What a site saves, read from the transform's largest record: in the per-site form each site
//! saves the locals live after it, and the values the pass holds in temporaries across it, and
//! nothing else.

mod common;

use common::{PASS_ROOT, SUSPEND, analyze_input, module};
use wafflify::abi::record::TRAILER_BYTES;
use wafflify::{AnalyzeOptions, TransformOptions, TransformStats, analyze, transform};

const SITE: &str = "(drop (call $suspend (i32.const 0) (i32.const 0)))";

fn stats(functions: &str, options: &TransformOptions) -> TransformStats {
    let wat = format!("(module {SUSPEND} {functions} {PASS_ROOT})");
    transform(&module(&wat), options)
        .unwrap_or_else(|error| panic!("transform failed: {error}\n{wat}"))
        .stats
}

/// The payload of the largest record any site writes, in the per-site capture form.
fn largest_payload(functions: &str) -> u32 {
    let per_site = TransformOptions {
        compact_captures_up_to: 0,
        ..TransformOptions::default()
    };
    stats(functions, &per_site).max_record_bytes - TRAILER_BYTES
}

#[test]
fn a_site_saves_only_the_locals_live_after_it() {
    let payload = largest_payload(&format!(
        "(func (param i32 i64) (result i64) (local f32 f64)
           (local.set 2 (f32.const 1))
           {SITE}
           (local.set 3 (f64.const 1))
           (drop (local.get 3))
           (local.get 1))"
    ));
    assert_eq!(payload, 8, "only the i64 parameter is read after the site");
}

/// The first site keeps only the i32 and the second only the v128; a set shared by the
/// function's sites would hold both.
#[test]
fn each_site_saves_its_own_live_set() {
    let payload = largest_payload(&format!(
        "(func (param i32 v128)
           {SITE}
           (drop (local.get 0))
           (local.set 1 (v128.const i64x2 0 0))
           {SITE}
           (drop (local.get 1)))"
    ));
    assert_eq!(payload, 16);
}

/// In the compact form every site of a function saves one layout, the union of the sites' sets.
#[test]
fn a_compact_function_saves_the_union_of_its_sets() {
    let compact = stats(
        &format!(
            "(func (param i32 v128)
               {SITE}
               (drop (local.get 0))
               (local.set 1 (v128.const i64x2 0 0))
               {SITE}
               (drop (local.get 1)))"
        ),
        &TransformOptions::default(),
    );
    assert_eq!(compact.compact_functions, 1);
    assert_eq!(compact.max_record_bytes - TRAILER_BYTES, 4 + 16);
}

#[test]
fn a_loop_carries_liveness_back_to_the_site() {
    let payload = largest_payload(&format!(
        "(func (param i32)
           (loop $again
             (drop (local.get 0))
             {SITE}
             (br_if $again (i32.const 1))))"
    ));
    assert_eq!(payload, 4);
}

#[test]
fn catch_targets_keep_their_locals_live() {
    let payload = largest_payload(&format!(
        "(tag $e)
         (func (param i32) (result i32)
           (block $handler
             (try_table (catch $e $handler) {SITE})
             (return (i32.const 0)))
           (local.get 0))"
    ));
    assert_eq!(payload, 4, "the handler reads the parameter");
}

/// A value beneath a site is held in a temporary across it, so the site saves it.
#[test]
fn a_value_beneath_a_site_is_saved() {
    let payload = largest_payload(
        "(func (result i32)
           (i32.const 7)
           (call $suspend (i32.const 0) (i32.const 0))
           (i32.add))",
    );
    assert_eq!(payload, 4);
}

#[test]
fn a_value_beneath_an_indirect_site_is_saved() {
    let payload = largest_payload(&format!(
        "(type $v (func))
         (table 1 funcref) (elem (i32.const 0) $leafward)
         (func $leafward {SITE})
         (func (result i64)
           (i64.const 1)
           (call_indirect (type $v) (i32.const 0)))"
    ));
    assert_eq!(payload, 8, "the i64 beneath the indirect site");
}

/// A call in dead code is not a site, so nothing is saved for it.
#[test]
fn a_dead_call_is_not_a_site() {
    let function = |dead: &str| {
        format!(
            "(func (result i64) (local $x i64)
               (local.set $x (i64.const 5))
               (block {dead} (drop (call $suspend (i32.const 0) (i32.const 0))))
               (local.get $x))"
        )
    };
    assert_eq!(
        largest_payload(&function("")),
        8,
        "$x is live across the site"
    );
    let dead = stats(&function("(br 0)"), &TransformOptions::default());
    assert_eq!((dead.sites, dead.max_record_bytes), (0, 0));
}

/// The solver's work budget covers the whole module: once one function spends it, the rest
/// count every local as live instead of being solved.
#[test]
fn the_solver_budget_is_module_wide() {
    let function = format!("(func (param i32 i64) (result i64) {SITE} (local.get 1))");
    let one = analyze_input(&format!("(module {SUSPEND} {function})"));
    assert_eq!(one.liveness.all_live_functions, 0);
    let work = one.liveness.solve_work;
    assert!(work > 0);

    let three = format!("(module {SUSPEND} {function} {function} {function})");
    let options = AnalyzeOptions {
        solve_work: work,
        ..AnalyzeOptions::input(None)
    };
    let analysis = analyze(&module(&three), &options).expect("analysis");
    assert_eq!(analysis.liveness.all_live_functions, 2);
    // A spent budget refuses the later solves before they allocate or do any work.
    assert_eq!(analysis.liveness.solve_work, work);
}
