//! Saved sets, normalization counts and routing rows on small closures.

mod common;

use common::{PASS_ROOT, SUSPEND, analyze_input};
use wafflify::{AnalyzeOptions, analyze};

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

fn hottest_loop(before_dispatch: &str) -> wafflify::shape::LoopRows {
    let options = AnalyzeOptions::input(None, Some("eval".into()));
    let analysis =
        analyze(&common::module(&eval_loop(before_dispatch)), &options).expect("analysis");
    let hot = analysis.hot.expect("hot function");
    assert!(hot.selected_by_name);
    hot.hottest_loop.expect("loop rows")
}

#[test]
fn eval_loop_rows() {
    let rows = hottest_loop("");
    assert_eq!(rows.sites, 3);
    assert_eq!(
        rows.dispatch_checks, 1,
        "the case chain shares the loop body's check"
    );

    let rows = hottest_loop("(local.set 0 (local.get 0))");
    assert_eq!(
        rows.dispatch_checks, 2,
        "code before the chain gives the chain its own check"
    );
    assert!(rows.to_site.max >= rows.to_site.min);
    assert!(rows.to_site_unmerged.median >= rows.to_site.median);
}

/// A site-free construct before the case chain doesn't hide the chain: the iteration still
/// enters the chain and runs its check.
#[test]
fn eval_loop_counts_a_chain_after_a_site_free_block() {
    let rows = hottest_loop("(block (local.set 0 (local.get 0)))");
    assert_eq!(rows.dispatch_checks, 2);
}

/// Code between blocks deeper in the chain splits it as well.
#[test]
fn eval_loop_counts_code_inside_the_chain() {
    let analysis = analyze(
        &common::module(&format!(
            "(module {SUSPEND}
               (func $eval (param i32)
                 (loop $next
                   (block $c
                     (local.set 0 (local.get 0))
                     (block $b
                       (block $a (br_table $a $b $c (local.get 0)))
                       {SITE}
                       (br $next))
                     {SITE}
                     (br $next))
                   {SITE}
                   (br $next))))"
        )),
        &AnalyzeOptions::input(None, Some("eval".into())),
    )
    .expect("analysis");
    let rows = analysis
        .hot
        .and_then(|hot| hot.hottest_loop)
        .expect("loop rows");
    assert_eq!(rows.dispatch_checks, 2);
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

/// U(F) holds the pass's `$idx` local at an indirect site and the spill locals live across a
/// site, not only the function's own locals.
#[test]
fn saved_set_holds_pass_temporaries_live_across_a_site() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (table 1 funcref) (elem (i32.const 0) $leafward)
           (func $leafward {SITE})
           (func (result i64)
             (i64.const 1)
             (call_indirect (type $v) (i32.const 0)))
           {PASS_ROOT})"
    ));
    assert!(analysis.rejections.is_empty(), "{:?}", analysis.rejections);
    assert_eq!(
        analysis.saved.total_bytes,
        4 + 8,
        "$idx and the i64 beneath the indirect site"
    );
}

/// A site's results are spilled when values beneath it are reloaded under them.
#[test]
fn results_of_a_site_with_values_beneath_are_spilled() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (result i32)
             (i32.const 7)
             (call $suspend (i32.const 0) (i32.const 0))
             (i32.add)))"
    ));
    let counts = analysis.normalization;
    assert_eq!((counts.result_sites, counts.result_values), (1, 1));
    // One spilled value beneath and one result, each a `local.set` and a `local.get`.
    assert_eq!(analysis.projection.normalization_spills, 2 * 4);
}

/// A routed `if` routes through its trampoline blocks; it gets no `$rw` block of its own.
#[test]
fn routed_if_has_no_route_block() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (param i32) (if (local.get 0) (then {SITE}))))"
    ));
    assert_eq!(analysis.routing.routed_ifs, 1);
    assert_eq!(analysis.routing.nested_targets, 0);
    assert_eq!(analysis.projection.route_blocks, 0);
}

/// A check's `br_table` has one entry per site in its range, including sites inside a nested
/// target, so each extra site in a nested loop adds an entry to both enclosing checks.
#[test]
fn routing_check_has_an_entry_per_site() {
    let routing = |sites: usize| {
        let body = SITE.repeat(sites);
        analyze_input(&format!(
            "(module {SUSPEND}
               (func (param i32)
                 (local.set 0 (i32.const 1))
                 (loop {body})))"
        ))
        .projection
        .routing_checks
    };
    assert_eq!(routing(3) - routing(1), 2 * 2);
}

/// The solver's work budget covers the whole module: once one function spends it, the rest
/// count every local as live instead of being solved.
#[test]
fn solver_budget_is_module_wide() {
    let function = format!("(func (param i32 i64) (result i64) {SITE} (local.get 1))");
    let one = analyze_input(&format!("(module {SUSPEND} {function})"));
    assert_eq!(one.saved.all_live_functions, 0);
    let work = one.saved.solve_work;
    assert!(work > 0);

    let three = format!("(module {SUSPEND} {function} {function} {function})");
    let options = AnalyzeOptions {
        solve_work: work,
        ..AnalyzeOptions::input(None, None)
    };
    let analysis = analyze(&common::module(&three), &options).expect("analysis");
    assert_eq!(analysis.saved.all_live_functions, 2);
    // A spent budget refuses the later solves before they allocate or do any work.
    assert_eq!(analysis.saved.solve_work, work);
}

/// A call in dead code is not a site, so a local read after it is not saved.
#[test]
fn dead_call_adds_nothing_to_the_saved_set() {
    let wat = |dead: &str| {
        format!(
            "(module {SUSPEND}
               (func (result i64) (local $x i64)
                 (local.set $x (i64.const 5))
                 (block {dead} (drop (call $suspend (i32.const 0) (i32.const 0))))
                 (local.get $x))
               {PASS_ROOT})"
        )
    };
    let live = analyze_input(&wat(""));
    assert_eq!(live.saved.total_bytes, 8, "$x is live across the site");
    let dead = analyze_input(&wat("(br 0)"));
    assert!(dead.rejections.is_empty(), "{:?}", dead.rejections);
    assert_eq!(
        dead.canonical.functions, 1,
        "the dead call still names the leaf"
    );
    assert_eq!(dead.saved.total_bytes, 0, "the dead call is not a site");
}
