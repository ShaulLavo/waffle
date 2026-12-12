//! The shapes are copied from the SDK fixture's linked and optimized bytes, reduced to the
//! operators the analysis reads. `real_sdk_fixture` reads the fixture itself.

extern crate std;

use super::{Placement, Reason, Shape, Template, analyze};
use crate::admit::Rule;
use alloc::string::String;
use alloc::vec::Vec;
use std::path::PathBuf;

/// `wasm-opt -Oz` output: constant addresses, the TLS base set before its address is pushed,
/// and `__wasi_thread_start_C` inlined so the start routine is a `call_indirect` in the root.
const OPTIMIZED: &str = r#"
(module
  (type $routine (func (param i32) (result i32)))
  (import "env" "memory" (memory 2 16 shared))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (global $sp (mut i32) (i32.const 65536))
  (global $tls (mut i32) (i32.const 0))
  (global $memory_base i32 (i32.const 0))
  (table 2 2 funcref)
  (elem (i32.const 1) func $routine)
  (export "_start" (func $_start))
  (export "wasi_thread_start" (func $wasi_thread_start))
  (start $init)
  (func $init
    block
      block
        block
          i32.const 70000
          i32.const 0
          i32.const 1
          i32.atomic.rmw.cmpxchg
          br_table 0 1 2
        end
        i32.const 65536
        i32.const 0
        i32.const 4
        memory.init $rodata
        i32.const 65600
        global.set $tls
        i32.const 65600
        i32.const 0
        i32.const 8
        memory.init $tdata
        i32.const 65616
        i32.const 0
        i32.const 64
        memory.fill
        i32.const 70000
        i32.const 2
        i32.atomic.store
        i32.const 70000
        i32.const -1
        memory.atomic.notify
        drop
        br 1
      end
      i32.const 70000
      i32.const 1
      i64.const -1
      memory.atomic.wait32
      drop
    end
    data.drop $rodata)
  (func $fork (result i32)
    i32.const 0
    i32.const 0
    call $suspend)
  (func $routine (type $routine) (param i32) (result i32)
    call $fork)
  (func $copy_tls (param i32)
    local.get 0
    global.set $tls
    local.get 0
    i32.const 0
    i32.const 8
    memory.init $tdata)
  (func $wasi_thread_start (param i32 i32)
    local.get 1
    i32.load
    global.set $sp
    local.get 1
    i32.load offset=4
    global.set $tls
    local.get 1
    i32.load offset=12
    local.get 1
    i32.load offset=8
    call_indirect (type $routine)
    drop)
  (func $_start
    i32.const 65680
    i32.const 0
    i32.const 1
    i32.atomic.rmw.cmpxchg
    if
      unreachable
    end
    call $main
    drop)
  (func $main (result i32)
    call $fork)
  (data $rodata "abcd")
  (data $tdata "\07\00\00\00\00\00\00\00"))
"#;

fn module(wat: &str) -> Vec<u8> {
    wat::parse_str(wat).expect("fixture parses")
}

fn shape(wat: &str) -> Shape {
    analyze(&module(wat)).expect("threaded shape")
}

fn rejected(wat: &str) -> Reason {
    analyze(&module(wat)).expect_err("rejected").reason
}

/// Replaces exactly one occurrence, so a mutation can't silently miss.
fn edit(from: &str, to: &str) -> String {
    assert_eq!(OPTIMIZED.matches(from).count(), 1, "{from}");
    OPTIMIZED.replacen(from, to, 1)
}

#[test]
fn optimized_initializer_and_both_roots() {
    let shape = shape(OPTIMIZED);
    assert_eq!((shape.initial_pages, shape.maximum_pages), (2, 16));
    assert_eq!(shape.guard, 70000);
    let rodata = Placement {
        segment: 0,
        address: 65536,
        len: 4,
    };
    let tdata = Placement {
        segment: 1,
        address: 65600,
        len: 8,
    };
    assert_eq!(shape.placements, [rodata, tdata]);
    assert_eq!(shape.fills, [(65616, 64)]);
    let template = Template {
        placement: tdata,
        base: 1,
    };
    assert_eq!(shape.template, Some(template));
    assert_eq!(shape.dropped, [0]);
    // $copy_tls: pthread_create's copy of the template for a new thread.
    assert_eq!(shape.template_copies, [4]);
    assert!(shape.main.reaches_leaf);
    assert_eq!(shape.main.sites.len(), 1);
    let thread = &shape.thread;
    assert!(thread.root.reaches_leaf);
    assert_eq!((thread.stack_pointer, thread.tls_base), (0, 1));
    let [site] = thread.root.sites.as_slice() else {
        panic!("one thread-root site: {:?}", thread.root.sites);
    };
    assert!(*site > thread.prefix_end);
}

/// The linked form before `wasm-opt`: addresses relative to an immutable base global, and the
/// TLS template's address pushed before the base is set.
#[test]
fn linked_initializer_operand_order() {
    let linked = edit(
        "        i32.const 65600\n        global.set $tls\n        i32.const 65600\n",
        "        global.get $memory_base\n        i32.const 65600\n        i32.add\n        i32.const 65600\n        global.set $tls\n",
    )
    .replace(
        "          i32.const 70000\n          i32.const 0\n",
        "          global.get $memory_base\n          i32.const 70000\n          i32.add\n          i32.const 0\n",
    );
    let shape = shape(&linked);
    assert_eq!(shape.guard, 70000);
    assert_eq!(shape.template.map(|t| t.placement.address), Some(65600));
}

/// A module without the suspend import has the same shape and no sites.
#[test]
fn roots_without_a_leaf() {
    let plain = edit(
        r#"(import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))"#,
        "(func $suspend (param i32 i32) (result i32) i32.const 0)",
    );
    let shape = shape(&plain);
    assert!(!shape.main.reaches_leaf && shape.main.sites.is_empty());
    assert!(!shape.thread.root.reaches_leaf && shape.thread.root.sites.is_empty());
}

/// Analysis leaves admission alone: the image is still rejected by the existing rules.
#[test]
fn admission_unchanged() {
    let analysis =
        crate::analyze(&module(OPTIMIZED), &crate::AnalyzeOptions::input(None)).expect("analysis");
    let mut rules: Vec<Rule> = analysis.rejections.iter().map(|r| r.rule).collect();
    rules.sort_by_key(|rule| rule.name());
    rules.dedup();
    let expected = [
        Rule::PassiveData,
        Rule::SharedMemory,
        Rule::StartSection,
        Rule::Threads,
    ];
    assert_eq!(rules, expected);
}

#[test]
fn rejects_memory_and_data_shapes() {
    let unshared = edit("(memory 2 16 shared)", "(memory 2 16)");
    assert_eq!(rejected(&unshared), Reason::Memory);
    let active = edit(
        r#"(data $rodata "abcd")"#,
        r#"(data $rodata "abcd") (data (i32.const 8) "x")"#,
    );
    assert_eq!(rejected(&active), Reason::ActiveData);
    let no_start = edit("(start $init)", "");
    assert_eq!(rejected(&no_start), Reason::Start);
}

#[test]
fn rejects_initializer_effects() {
    let effect = edit(
        "        br 1\n",
        "        call $fork\n        drop\n        br 1\n",
    );
    assert_eq!(rejected(&effect), Reason::Initializer);
    let mutable = edit("        i32.const 65616\n", "        global.get $sp\n");
    assert_eq!(rejected(&mutable), Reason::NonConstantOperand);
    let unpublished = edit("        i32.const 2\n", "        i32.const 3\n");
    assert_eq!(rejected(&unpublished), Reason::Guard);
    let other_wait = edit(
        "      i32.const 70000\n      i32.const 1\n",
        "      i32.const 70004\n      i32.const 1\n",
    );
    assert_eq!(rejected(&other_wait), Reason::Guard);
    let guard_filled = edit("        i32.const 64\n", "        i32.const 8192\n");
    assert_eq!(rejected(&guard_filled), Reason::Guard);
}

#[test]
fn guard_is_in_the_initial_memory_and_selects_the_path() {
    // The memory has two pages. An aligned guard one word past the last slot cannot work.
    let beyond = OPTIMIZED.replace("i32.const 70000", "i32.const 131072");
    assert_eq!(rejected(&beyond), Reason::Guard);
    let ignored = edit(
        "          br_table",
        "          drop\n          i32.const 0\n          br_table",
    );
    assert_eq!(rejected(&ignored), Reason::Guard);
}

#[test]
fn rejects_segment_layouts() {
    let partial = edit(
        "        i32.const 4\n        memory.init $rodata\n",
        "        i32.const 3\n        memory.init $rodata\n",
    );
    assert_eq!(rejected(&partial), Reason::Segment(0));
    let overlap = edit("        i32.const 65616\n", "        i32.const 65604\n");
    assert_eq!(rejected(&overlap), Reason::Overlap);
    let moved = edit(
        "        i32.const 65600\n        i32.const 0\n        i32.const 8\n",
        "        i32.const 65608\n        i32.const 0\n        i32.const 8\n",
    );
    assert_eq!(rejected(&moved), Reason::Template);
    let template_dropped = edit(
        "    data.drop $rodata)",
        "    data.drop $rodata\n    data.drop $tdata)",
    );
    assert_eq!(rejected(&template_dropped), Reason::Drops);
}

#[test]
fn rejects_later_segment_changes() {
    let dropped = edit(
        "    call $fork)\n  (func $copy_tls",
        "    data.drop $rodata\n    call $fork)\n  (func $copy_tls",
    );
    assert_eq!(rejected(&dropped), Reason::DropOutsideStart(3));
    let reinit = edit("    memory.init $tdata)", "    memory.init $rodata)");
    assert_eq!(rejected(&reinit), Reason::InitOutsideStart(4));
}

#[test]
fn rejects_roots() {
    let no_command = edit(r#"(export "_start" (func $_start))"#, "");
    assert_eq!(rejected(&no_command), Reason::MissingRoot("_start"));
    let missing = edit(
        r#"(export "wasi_thread_start" (func $wasi_thread_start))"#,
        "",
    );
    assert_eq!(rejected(&missing), Reason::MissingRoot("wasi_thread_start"));
    let signature = edit(
        "(func $wasi_thread_start (param i32 i32)",
        "(func $wasi_thread_start (param i32 i32 i32)",
    );
    assert_eq!(
        rejected(&signature),
        Reason::RootSignature("wasi_thread_start")
    );
    let prefix = edit(
        "    i32.load offset=4\n    global.set $tls\n",
        "    i32.load offset=4\n    global.set $sp\n",
    );
    assert_eq!(rejected(&prefix), Reason::ThreadPrefix);
}

/// Reads the fixture `tools/wafflify-threaded-fixture.ts` built in `WAFFLIFY_THREADED_FIXTURE`.
fn fixture(name: &str) -> Vec<u8> {
    let directory = std::env::var_os("WAFFLIFY_THREADED_FIXTURE")
        .expect("set WAFFLIFY_THREADED_FIXTURE to the fixture directory");
    std::fs::read(PathBuf::from(directory).join(name)).expect("fixture module")
}

/// Checks one build of the real fixture and returns its shape.
fn real_shape(name: &str) -> Shape {
    let bytes = fixture(name);
    let admission = crate::analyze(&bytes, &crate::AnalyzeOptions::input(None)).expect("analysis");
    assert!(
        admission
            .rejections
            .iter()
            .any(|r| r.rule == Rule::SharedMemory)
    );
    let shape = analyze(&bytes).unwrap_or_else(|error| panic!("{name}: {error:?}"));
    std::eprintln!("{name}: {shape:#?}");
    let template = shape.template.expect("a TLS template");
    assert!(!shape.dropped.contains(&template.placement.segment));
    assert_eq!(shape.dropped.len() + 1, shape.placements.len());
    assert!(
        !shape.template_copies.is_empty(),
        "pthread_create copies the template"
    );
    assert_eq!(shape.thread.tls_base, template.base);
    // `_start` reaches fork only through `__main_void`. The thread root reaches it only through
    // the start routine: `__wasi_thread_start_C` when linked, its `call_indirect` once inlined.
    assert!(shape.main.reaches_leaf && shape.main.sites.len() == 1);
    let thread = &shape.thread.root;
    assert!(thread.reaches_leaf && thread.sites.len() == 1);
    assert!(thread.sites[0] > shape.thread.prefix_end);
    shape
}

#[test]
#[ignore = "needs WAFFLIFY_THREADED_FIXTURE from tools/wafflify-threaded-fixture.ts"]
fn real_sdk_fixture() {
    let linked = real_shape("linked.wasm");
    let optimized = real_shape("optimized.wasm");
    assert_eq!(linked.placements, optimized.placements);
    assert_eq!(linked.fills, optimized.fills);
    assert_eq!(linked.guard, optimized.guard);
    assert_eq!(linked.template, optimized.template);
    assert_eq!(linked.dropped, optimized.dropped);
}
