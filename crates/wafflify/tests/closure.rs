//! The fork closure (S4 §4.3) under each refinement.

mod common;

use common::{SUSPEND, analyze_input};
use wafflify::{AnalyzeOptions, admit::Side, analyze};

#[test]
fn direct_calls() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func $a (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $b (call $a) (call $a) (call $c))
           (func $c)
           (func $d (call $c)))"
    ));
    let canonical = analysis.canonical;
    assert_eq!(canonical.functions, 2, "a and b");
    assert_eq!(
        canonical.sites.direct, 3,
        "a's intrinsic call and b's two calls to a"
    );
    assert_eq!(canonical.sites.indirect, 0);
    assert_eq!(canonical.sites.left_alone, 1, "b's call to c");
    assert_eq!(analysis.asyncify, canonical);
    assert_eq!(analysis.type_index, canonical);
}

/// Two type entries with the same structure are one canonical type, so `call_indirect (type
/// $t1)` can reach a table entry declared with `$t2`. Matching type indices misses that edge.
#[test]
fn canonical_type_indirect_call() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $t1 (func (result i32)))
           (type $t2 (func (result i32)))
           (table 2 funcref)
           (elem (i32.const 0) $g $quiet)
           (func $g (type $t2) (call $suspend (i32.const 0) (i32.const 0)))
           (func $quiet (type $t2) (i32.const 0))
           (func $f (result i32) (call_indirect (type $t1) (i32.const 0))))"
    ));
    assert_eq!(
        analysis.type_index.functions, 1,
        "index matching sees only g"
    );
    assert_eq!(analysis.type_index.sites.indirect, 0);
    assert_eq!(analysis.canonical.functions, 2, "canonical matching adds f");
    assert_eq!(analysis.canonical.sites.indirect, 1);
}

/// Asyncify treats every indirect call as reaching the leaf. Refinement drops calls whose
/// type matches no table entry that reaches it.
#[test]
fn refinement_against_asyncify() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (type $i (func (param i32)))
           (table 2 funcref)
           (elem (i32.const 0) $g $other)
           (func $g (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $other (param i32))
           (func $reaches (call_indirect (type $v) (i32.const 0)))
           (func $never (call_indirect (type $i) (i32.const 1) (i32.const 1)))
           (func $caller (call $never)))"
    ));
    assert_eq!(analysis.asyncify.functions, 4, "g, reaches, never, caller");
    assert_eq!(analysis.asyncify.sites.indirect, 2);
    assert_eq!(analysis.canonical.functions, 2, "g, reaches");
    assert_eq!(analysis.canonical.sites.indirect, 1);
}

/// A function only reachable through `ref.func` is a candidate for a reference call, but not
/// for `call_indirect` unless it sits in a table.
#[test]
fn table_membership_bounds_indirect_edges() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (table 1 funcref)
           (elem (i32.const 0) $quiet)
           (elem declare func $g)
           (func $g (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $quiet)
           (func $f (call_indirect (type $v) (i32.const 0))))"
    ));
    assert_eq!(analysis.canonical.functions, 1, "only g");
}

#[test]
fn named_leaf() {
    let wat = "(module
         (import \"runtime_proc\" \"fork\" (func $fork (result i32)))
         (func $inner (result i32) (call $fork))
         (func $outer (result i32) (call $inner))
         (func $leaf_by_name (call $unrelated))
         (func $unrelated))";
    let bytes = common::module(wat);
    let by_import = AnalyzeOptions {
        leaf: Some("runtime_proc.fork".into()),
        hot: None,
        side: Side::Input,
    };
    let analysis = analyze(&bytes, &by_import).expect("analysis");
    assert_eq!(analysis.leaf.as_ref().map(|leaf| leaf.function), Some(0));
    assert_eq!(analysis.canonical.functions, 2);

    let by_name = AnalyzeOptions {
        leaf: Some("unrelated".into()),
        hot: None,
        side: Side::Input,
    };
    let analysis = analyze(&bytes, &by_name).expect("analysis");
    assert_eq!(analysis.canonical.functions, 1, "leaf_by_name");

    let missing = AnalyzeOptions {
        leaf: Some("nowhere".into()),
        hot: None,
        side: Side::Input,
    };
    assert!(matches!(
        analyze(&bytes, &missing),
        Err(wafflify::AnalyzeError::UnknownLeaf(_))
    ));
}

#[test]
fn no_leaf_means_empty_closure() {
    let analysis = analyze_input("(module (func $a (call $b)) (func $b))");
    assert!(analysis.leaf.is_none());
    assert_eq!(analysis.canonical.functions, 0);
    assert_eq!(analysis.projection.total(), analysis.projection.module);
}

/// A table initializer expression fills every slot of its table.
#[test]
fn table_initializer_places_its_function() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (table 1 funcref (ref.func $g))
           (func $g (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $f (call_indirect (type $v) (i32.const 0))))"
    ));
    assert!(analysis.rejections.is_empty(), "{:?}", analysis.rejections);
    assert_eq!(analysis.canonical.functions, 2, "g and f");
    assert_eq!(analysis.canonical.sites.indirect, 1);
}

/// An element expression that reads a global places the global's function in the table, also
/// through a chain of globals.
#[test]
fn element_expression_reads_a_global() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (global $first funcref (ref.func $g))
           (global $second funcref (global.get $first))
           (table 1 funcref)
           (elem (table 0) (i32.const 0) funcref (global.get $second))
           (func $g (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $f (call_indirect (type $v) (i32.const 0))))"
    ));
    assert!(analysis.rejections.is_empty(), "{:?}", analysis.rejections);
    assert_eq!(analysis.canonical.functions, 2, "g and f");
}

/// The host can hand an exported function back as a `funcref`, so exports are `call_ref`
/// candidates even when nothing in the module names them.
#[test]
fn exported_function_is_a_reference_candidate() {
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (import \"env\" \"callback\" (global $host funcref))
           (func $g (export \"g\") (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $f (call_ref $v (ref.cast (ref null $v) (global.get $host)))))"
    ));
    assert_eq!(analysis.canonical.functions, 2, "g and f");
    let rules: Vec<_> = analysis.rejections.iter().map(|r| r.rule.name()).collect();
    assert!(rules.contains(&"call-ref-in-closure"), "{rules:?}");
}
