//! One accepting and one rejecting fixture per admission rule (S4 §4.2).

mod common;

use common::{PASS_ROOT, SUSPEND, analyze_input, analyze_side, rules};
use wafflify::admit::Side;

/// A closure function that calls the intrinsic, wrapped around `body`.
fn in_closure(prelude: &str, params: &str, body: &str) -> String {
    format!(
        "(module {SUSPEND} {prelude}
           (func $f {params}
             (drop (call $suspend (i32.const 0) (i32.const 0)))
             {body})
           {PASS_ROOT})"
    )
}

/// A function outside the closure, wrapped around `body`.
fn outside_closure(prelude: &str, params: &str, body: &str) -> String {
    format!("(module {SUSPEND} {prelude} (func $g {params} {body}) {PASS_ROOT})")
}

fn assert_rejected(wat: &str, rule: &str) {
    let found = rules(wat);
    assert!(
        found.contains(&rule),
        "expected {rule}, got {found:?}\n{wat}"
    );
}

fn assert_admitted(wat: &str) {
    let found = rules(wat);
    assert!(found.is_empty(), "expected admission, got {found:?}\n{wat}");
}

#[test]
fn start_section() {
    assert_rejected("(module (func $s) (start $s))", "start-section");
    assert_admitted("(module (func $s) (export \"_start\" (func $s)))");
}

#[test]
fn legacy_exceptions() {
    assert_rejected(
        "(module (tag $t) (func try nop catch $t end))",
        "legacy-exceptions",
    );
    assert_admitted(
        "(module (tag $t)
           (func (drop (block $h (result exnref)
             (try_table (catch_all_ref $h) (throw $t))
             unreachable))))",
    );
}

#[test]
fn gc() {
    assert_rejected("(module (type $s (struct (field i32))))", "gc");
    assert_rejected("(module (func (drop (ref.i31 (i32.const 1)))))", "gc");
    assert_rejected("(module (type $t (func)) (func (param (ref $t))))", "gc");
    assert_rejected(
        "(module (type $t (func)) (func (local (ref null $t))))",
        "gc",
    );
    assert_admitted("(module (func (param funcref externref exnref)))");
}

#[test]
fn stack_switching() {
    assert_rejected(
        "(module (type $f (func)) (type $c (cont $f)))",
        "stack-switching",
    );
}

#[test]
fn threads() {
    assert_rejected(
        "(module (memory 1) (func (drop (i32.atomic.load (i32.const 0)))))",
        "threads",
    );
    assert_admitted("(module (memory 1) (func (drop (i32.load (i32.const 0)))))");
}

#[test]
fn memory64() {
    assert_rejected("(module (memory i64 1))", "memory64");
    assert_rejected("(module (table i64 1 funcref))", "memory64");
    assert_admitted("(module (memory 1) (table 1 funcref))");
}

#[test]
fn multi_memory() {
    assert_rejected("(module (memory 1) (memory 1))", "multi-memory");
}

#[test]
fn shared_memory() {
    assert_rejected("(module (memory 1 1 shared))", "shared-memory");
}

#[test]
fn passive_data() {
    assert_rejected("(module (memory 1) (data \"x\"))", "passive-data");
    assert_admitted("(module (memory 1) (data (i32.const 0) \"x\"))");
}

#[test]
fn table_mutation() {
    let table = "(table 1 funcref) (elem (i32.const 0) $g) (func $g)";
    for op in [
        "(table.set (i32.const 0) (ref.null func))",
        "(drop (table.grow (ref.null func) (i32.const 1)))",
        "(table.fill (i32.const 0) (ref.null func) (i32.const 1))",
        "(table.copy (i32.const 0) (i32.const 0) (i32.const 1))",
    ] {
        assert_rejected(&format!("(module {table} (func {op}))"), "table-mutation");
    }
    assert_rejected(
        "(module (table 1 funcref) (elem $e func $g) (func $g)
           (func (table.init $e (i32.const 0) (i32.const 0) (i32.const 1))))",
        "table-mutation",
    );
    assert_admitted(&format!(
        "(module {table} (func (drop (table.get (i32.const 0)))))"
    ));
}

#[test]
fn imported_table() {
    assert_rejected(
        "(module (import \"env\" \"t\" (table 1 funcref)))",
        "imported-table",
    );
}

#[test]
fn exported_table() {
    assert_rejected(
        "(module (table 1 funcref) (export \"t\" (table 0)))",
        "exported-table",
    );
}

#[test]
fn non_funcref_table() {
    assert_rejected("(module (table 1 externref))", "non-funcref-table");
}

#[test]
fn imported_mutable_global() {
    assert_rejected(
        "(module (import \"env\" \"g\" (global (mut i32))))",
        "imported-mutable-global",
    );
    assert_admitted("(module (import \"env\" \"g\" (global i32)))");
}

#[test]
fn mutable_reference_global() {
    assert_rejected(
        "(module (global (mut funcref) (ref.null func)))",
        "mutable-reference-global",
    );
    assert_admitted("(module (global funcref (ref.null func)) (global (mut i64) (i64.const 0)))");
}

#[test]
fn unadmitted_feature() {
    assert_rejected(
        "(module (func (drop (i32x4.relaxed_trunc_f32x4_s (v128.const i64x2 0 0)))))",
        "unadmitted-feature",
    );
    assert_rejected("(module (memory 1 (pagesize 1)))", "unadmitted-feature");
    assert_admitted("(module (func (drop (i32x4.trunc_sat_f32x4_s (v128.const i64x2 0 0)))))");
}

#[test]
fn call_ref_in_closure() {
    let prelude = "(type $t (func)) (func $h) (elem declare func $h)";
    assert_rejected(
        &in_closure(prelude, "", "(call_ref $t (ref.func $h))"),
        "call-ref-in-closure",
    );
    assert_admitted(&outside_closure(prelude, "", "(call_ref $t (ref.func $h))"));
}

#[test]
fn tail_call_in_closure() {
    let prelude = "(func $h)";
    assert_rejected(
        &in_closure(prelude, "", "(return_call $h)"),
        "tail-call-in-closure",
    );
    let indirect = "(type $t (func)) (table 1 funcref) (elem (i32.const 0) $h) (func $h)";
    assert_rejected(
        &in_closure(
            indirect,
            "",
            "(return_call_indirect (type $t) (i32.const 0))",
        ),
        "tail-call-in-closure",
    );
    assert_admitted(&outside_closure(prelude, "", "(return_call $h)"));
}

#[test]
fn reference_live_across_site() {
    // A reference local read after the site.
    assert_rejected(
        &in_closure("", "(param externref) (result externref)", "(local.get 0)"),
        "reference-live-across-site",
    );
    // A reference beneath the site's arguments on the operand stack.
    assert_rejected(
        &format!(
            "(module {SUSPEND}
               (func (param externref) (result externref)
                 (local.get 0)
                 (drop (call $suspend (i32.const 0) (i32.const 0)))))"
        ),
        "reference-live-across-site",
    );
    // A reference beneath a construct that holds a site. The local is not read after the site,
    // so only the operand stack keeps the reference live.
    let analysis = analyze_input(&format!(
        "(module {SUSPEND}
           (func (param externref) (result externref)
             (local.get 0)
             (block (drop (call $suspend (i32.const 0) (i32.const 0)))))
           {PASS_ROOT})"
    ));
    let [rejection] = analysis.rejections.as_slice() else {
        panic!("expected one rejection, got {:?}", analysis.rejections);
    };
    assert_eq!(rejection.rule.name(), "reference-live-across-site");
    assert_eq!(
        rejection.detail,
        "reference value beneath a construct that holds a site"
    );
    // A reference that dies before the site is fine.
    assert_admitted(&format!(
        "(module {SUSPEND}
           (func (param externref) (result i32)
             (drop (local.get 0))
             (call $suspend (i32.const 0) (i32.const 0)))
           {PASS_ROOT})"
    ));
}

#[test]
fn suspend_import() {
    assert_rejected(
        &format!(
            "(module {SUSPEND} (import \"wafflify\" \"suspend\" (func (param i32 i32) (result i32))))"
        ),
        "suspend-import",
    );
    assert_rejected(
        "(module (import \"wafflify\" \"suspend\" (func (param i32))))",
        "suspend-import",
    );
    assert_rejected(
        "(module (import \"wafflify\" \"other\" (func)))",
        "suspend-import",
    );
    assert_admitted(&format!("(module {SUSPEND} {PASS_ROOT})"));
}

#[test]
fn intrinsic_after_pass() {
    let wat = format!("(module {SUSPEND})");
    let output: Vec<_> = analyze_side(&wat, Side::Output)
        .rejections
        .iter()
        .map(|r| r.rule.name())
        .collect();
    assert_eq!(output, ["intrinsic-after-pass"]);
    assert!(analyze_side("(module)", Side::Output).rejections.is_empty());
}

#[test]
fn rejection_names_function_and_offset() {
    let wat = format!(
        "(module {SUSPEND} (func $h)
           (func $caller (drop (call $suspend (i32.const 0) (i32.const 0))) (return_call $h))
           {PASS_ROOT})"
    );
    let analysis = analyze_input(&wat);
    let [rejection] = analysis.rejections.as_slice() else {
        panic!("expected one rejection, got {:?}", analysis.rejections);
    };
    assert_eq!(rejection.function, Some(2));
    assert_eq!(rejection.function_name.as_deref(), Some("caller"));
    let bytes = common::module(&wat);
    assert_eq!(
        bytes[rejection.offset as usize], 0x12,
        "offset should point at return_call"
    );
}

#[test]
fn invalid_module_is_an_error() {
    let options = wafflify::AnalyzeOptions::input(None, None);
    let error = wafflify::analyze(b"\0asm\x01\0\0\0\x01", &options)
        .err()
        .expect("truncated module");
    assert!(matches!(error, wafflify::AnalyzeError::Invalid(_)));
    let invalid = common::module("(module (func (result i32)))");
    let error = wafflify::analyze(&invalid, &options)
        .err()
        .expect("a body missing its result");
    assert!(matches!(error, wafflify::AnalyzeError::Invalid(_)));
}

#[test]
fn host_table_entry() {
    assert_rejected(
        "(module (import \"env\" \"f\" (global $f funcref))
           (table 1 funcref) (elem (table 0) (i32.const 0) funcref (global.get $f)))",
        "host-table-entry",
    );
    assert_rejected(
        "(module (import \"env\" \"f\" (global $f funcref)) (table 1 funcref (global.get $f)))",
        "host-table-entry",
    );
    // A passive segment reaches a table only through `table.init`, which is rejected itself.
    assert_admitted(
        "(module (import \"env\" \"f\" (global $f funcref))
           (table 1 funcref) (elem funcref (global.get $f)))",
    );
    assert_admitted(
        "(module (global $f funcref (ref.func $g)) (func $g)
           (table 1 funcref (ref.func $g))
           (elem (table 0) (i32.const 0) funcref (global.get $f)))",
    );
}

/// `call_indirect` matches subtypes at run time, so a declared supertype is rejected.
#[test]
fn declared_supertype() {
    assert_rejected(
        &format!(
            "(module {SUSPEND}
               (type $super (sub (func (result i32))))
               (type $sub (sub $super (func (result i32))))
               (table 1 funcref) (elem (i32.const 0) $g)
               (func $g (type $sub) (call $suspend (i32.const 0) (i32.const 0)))
               (func $f (result i32) (call_indirect (type $super) (i32.const 0))))"
        ),
        "gc",
    );
    // An open type with no supertype only matches itself, which canonical identity models.
    assert_admitted(&format!(
        "(module {SUSPEND}
               (type $open (sub (func (result i32))))
               (table 1 funcref) (elem (i32.const 0) $g)
               (func $g (type $open) (call $suspend (i32.const 0) (i32.const 0)))
               (func $f (result i32) (call_indirect (type $open) (i32.const 0)))
               {PASS_ROOT})"
    ));
}

#[test]
fn elem_drop() {
    assert_admitted("(module (table 1 funcref) (elem $e func $g) (func $g) (func (elem.drop $e)))");
}

/// Indices read from a body before validation are checked: an invalid module is an error,
/// never a panic.
#[test]
fn out_of_range_indices_are_errors() {
    let options = wafflify::AnalyzeOptions::input(None, None);
    for body in [
        "(drop (ref.func 999))",
        "(call 999)",
        "(call_indirect (type 99) (i32.const 0))",
        "(call_indirect 7 (type 0) (i32.const 0))",
        "(block (type 99))",
        "(block (type 99) (drop (call $suspend (i32.const 0) (i32.const 0))))",
        "(drop (block (result exnref) (try_table (catch 9 0))))",
    ] {
        let wat = format!(
            "(module {SUSPEND} (type (func)) (table 1 funcref)
               (func $f (drop (call $suspend (i32.const 0) (i32.const 0))) {body}))"
        );
        let result = wafflify::analyze(&common::module(&wat), &options);
        assert!(
            matches!(result, Err(wafflify::AnalyzeError::Invalid(_))),
            "{body}: expected an invalid-module error"
        );
    }
}

#[test]
fn unroutable() {
    let catch_into_loop = format!(
        "(module {SUSPEND} (tag $t)
           (func
             (loop $l
               (drop (call $suspend (i32.const 0) (i32.const 0)))
               (try_table (catch $t $l) (nop))))
           {PASS_ROOT})"
    );
    assert_eq!(rules(&catch_into_loop), ["unroutable"]);
    let loop_parameters = format!(
        "(module {SUSPEND} (type $p (func (param i32) (result i32)))
           (func (result i32)
             (i32.const 1)
             (loop (type $p) (i32.add (call $suspend (i32.const 0) (i32.const 0)))))
           {PASS_ROOT})"
    );
    assert_eq!(rules(&loop_parameters), ["unroutable"]);
    // Neither loop holds a site, so no route enters it.
    assert_admitted(&format!(
        "(module {SUSPEND} (tag $t) (type $p (func (param i32) (result i32)))
           (func (result i32)
             (drop (call $suspend (i32.const 0) (i32.const 0)))
             (loop $l (try_table (catch $t $l) (nop)))
             (i32.const 1)
             (loop (type $p) (i32.add (i32.const 1))))
           {PASS_ROOT})"
    ));
}

/// A call in code the validator marks unreachable never runs, so it is not a site, even inside
/// a construct opened there.
#[test]
fn dead_code_holds_no_site() {
    assert_admitted(&format!(
        "(module {SUSPEND} (type $p (func (param i32) (result i32)))
           (func (result i32)
             (drop (call $suspend (i32.const 0) (i32.const 0)))
             (i32.const 1)
             (loop (type $p)
               (return (i32.const 2))
               (block (result i32) (call $suspend (i32.const 0) (i32.const 0)))
               (i32.add)))
           {PASS_ROOT})"
    ));
}

#[test]
fn no_memory() {
    let wat = format!(
        "(module {SUSPEND}
           (func (export \"_start\") (drop (call $suspend (i32.const 0) (i32.const 0)))))"
    );
    assert_eq!(rules(&wat), ["no-memory"]);
}

#[test]
fn missing_root() {
    let other_name = format!(
        "(module {SUSPEND} (memory 1)
           (func (export \"main\") (drop (call $suspend (i32.const 0) (i32.const 0)))))"
    );
    assert_eq!(rules(&other_name), ["missing-root"]);
    // The root wrapper calls a body it instruments, so an imported `_start` is not a root.
    let imported = format!(
        "(module {SUSPEND} (import \"env\" \"start\" (func $start)) (memory 1)
           (export \"_start\" (func $start))
           (func (drop (call $suspend (i32.const 0) (i32.const 0)))))"
    );
    assert_eq!(rules(&imported), ["missing-root"]);
    // A module that doesn't import the intrinsic isn't rewritten, so it needs neither.
    assert_admitted("(module (func (export \"main\")))");
}

/// The leaf replaces the import, so the import may only be called directly. Every other way to
/// reach it would leave a table entry, a global or an export pointing at a removed function.
#[test]
fn suspend_referenced() {
    let uses = [
        "(table 1 funcref) (elem (i32.const 0) $suspend)",
        "(table 1 funcref (ref.func $suspend))",
        "(global funcref (ref.func $suspend))",
        r#"(export "suspend" (func $suspend))"#,
        "(elem declare func $suspend) (func (drop (ref.func $suspend)))",
    ];
    for used in uses {
        let wat = format!(
            "(module {SUSPEND} {used}
               (func (drop (call $suspend (i32.const 0) (i32.const 64))))
               {PASS_ROOT})"
        );
        assert_eq!(rules(&wat), ["suspend-referenced"], "{used}");
    }
}

#[test]
fn pass_export_names_are_reserved() {
    for name in wafflify::abi::PASS_EXPORTS {
        let wat = format!("(module {SUSPEND} (func (export \"{name}\")) {PASS_ROOT})");
        assert_eq!(rules(&wat), ["intrinsic-after-pass"], "{name}");
        assert_admitted(&format!("(module (func (export \"{name}\")))"));
    }
}

/// The globals image is one record, so it has the same limit as a frame's.
#[test]
fn record_too_large() {
    let v128 = wafflify::runtime::value_bytes(wasmparser::ValType::V128).expect("v128");
    let fits = (wafflify::runtime::MAX_RECORD_BYTES - wafflify::abi::record::TRAILER_BYTES) / v128;
    let globals = |count: u32| -> String {
        (0..count)
            .map(|_| "(global (mut v128) (v128.const i64x2 0 0))")
            .collect()
    };
    let wat = |count: u32| format!("(module {SUSPEND} {} {PASS_ROOT})", globals(count));
    assert_admitted(&wat(fits));
    assert_eq!(rules(&wat(fits + 1)), ["record-too-large"]);
}
