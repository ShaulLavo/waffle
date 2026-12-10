//! Saved sets, normalization counts and routing rows on small closures.

mod common;

use common::{SUSPEND, analyze_input};
use wafflify::{AnalyzeOptions, admit::Side, analyze};

const SITE: &str = "(drop (call $suspend (i32.const 0) (i32.const 0)))";

#[test]
fn saved_set_holds_only_locals_live_after_a_site() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (param i32 i64) (result i64) (local f32 f64)
             (local.set 2 (f32.const 1))
             {SITE}
             (local.set 3 (f64.const 1))
             (drop (local.get 3))
             (local.get 1)))"
    ));
    assert_eq!(
        analysis.saved.total_locals, 1,
        "only the i64 parameter is read after the site"
    );
    assert_eq!(analysis.saved.total_bytes, 8);
    assert_eq!(analysis.saved.all_live_functions, 0);
}

#[test]
fn saved_set_is_the_union_over_sites() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (param i32 i32 v128) (result i32)
             {SITE}
             (drop (local.get 0))
             {SITE}
             (drop (local.get 2))
             (local.get 1)))"
    ));
    // Site one keeps 0, 1 and 2; site two keeps 1 and 2.
    assert_eq!(analysis.saved.total_locals, 3);
    assert_eq!(analysis.saved.total_bytes, 4 + 4 + 16);
}

#[test]
fn loop_carries_liveness_back_to_the_site() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (param i32)
             (loop $again
               {SITE}
               (br_if $again (local.tee 0 (i32.sub (local.get 0) (i32.const 1)))))))"
    ));
    assert_eq!(analysis.saved.total_locals, 1);
}

#[test]
fn catch_targets_keep_their_locals_live() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND} (tag $e)
           (func (param i32) (result i32)
             (block $handler
               (try_table (catch $e $handler) {SITE})
               (return (i32.const 0)))
             (local.get 0)))"
    ));
    assert_eq!(
        analysis.saved.total_locals, 1,
        "the handler reads the parameter"
    );
    assert_eq!(analysis.routing.catch_landings, 1);
}

#[test]
fn normalization_counts() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (result i32)
             (i32.const 7)
             (i32.const 8)
             (call $suspend (i32.const 0) (i32.const 0))
             (i32.add)
             (i32.add)
             (block (result i32) {SITE} (i32.const 1))
             (i32.add)
             (if (i32.const 1) (then {SITE}))))"
    ));
    let counts = analysis.normalization;
    assert_eq!((counts.beneath_sites, counts.beneath_values), (1, 2));
    assert_eq!(counts.routed_ifs, 1);
    assert_eq!(analysis.routing.routed_ifs, 1);
    // The block and the `if` each hold a site and sit on one i32: the running sum.
    assert_eq!((counts.outer_constructs, counts.outer_values), (2, 2));
}

/// A block that starts its parent's arm shares the parent's routing check, so a site under two
/// such blocks costs one check where one per arm costs three.
#[test]
fn leading_blocks_merge_their_checks() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (block (block {SITE}))))"
    ));
    assert_eq!(analysis.routing.checks, 1);
    assert_eq!(analysis.routing.unmerged_checks, 3);
    assert_eq!(
        analysis.routing.nested_targets, 0,
        "merged blocks need no route block"
    );
}

#[test]
fn code_before_a_block_splits_the_group() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (param i32)
             (local.set 0 (i32.const 1))
             (block (block {SITE}))))"
    ));
    assert_eq!(analysis.routing.checks, 2);
}

fn eval_loop(before_dispatch: &str) -> String {
    format!(
        "(module {SUSPEND}
           (func $eval (param i32)
             (loop $next
               {before_dispatch}
               (block $c
                 (block $b
                   (block $a (br_table $a $b $c (local.get 0)))
                   {SITE}
                   (br $next))
                 {SITE}
                 (br $next))
               {SITE}
               (br $next))))"
    )
}

#[test]
fn eval_loop_rows() {
    let options = AnalyzeOptions {
        leaf: None,
        hot: Some("eval".into()),
        side: Side::Input,
    };
    let tight = analyze(&common::module(&eval_loop("")), &options).expect("analysis");
    let hot = tight.hot.expect("hot function");
    assert!(hot.selected_by_name);
    let rows = hot.hottest_loop.expect("loop rows");
    assert_eq!(rows.sites, 3);
    assert_eq!(rows.leading, 0);
    assert_eq!(
        rows.dispatch_checks, 1,
        "the case chain shares the loop body's check"
    );

    let spaced = analyze(
        &common::module(&eval_loop("(local.set 0 (local.get 0))")),
        &options,
    )
    .expect("analysis");
    let rows = spaced
        .hot
        .and_then(|hot| hot.hottest_loop)
        .expect("loop rows");
    assert!(rows.leading > 0);
    assert!(rows.to_site.max >= rows.to_site.min);
    assert!(rows.to_site_unmerged.median >= rows.to_site.median);
}

#[test]
fn depth_after_adds_wrappers_and_route_blocks() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (block (block {SITE}))))"
    ));
    let hot = analysis.hot.expect("hot function");
    assert_eq!(hot.max_depth_before, 2);
    assert!(
        hot.max_depth_after > hot.max_depth_before + 2,
        "three wrappers plus the site's two blocks"
    );
}

#[test]
fn projection_grows_with_sites() {
    let one = analyze_input(&format!("(module {SUSPEND} (func {SITE}))"));
    let two = analyze_input(&format!("(module {SUSPEND} (func {SITE} {SITE}))"));
    assert!(two.projection.post_call_checks > one.projection.post_call_checks);
    assert!(two.projection.split_calls > one.projection.split_calls);
    assert_eq!(
        two.projection.capture_epilogues,
        one.projection.capture_epilogues
    );
    assert_eq!(two.projection.module, one.projection.module);
}
