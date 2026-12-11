//! The round-trip oracle and the generated runtime, on hand-instrumented programs.
//!
//! Every program captures and rewinds on the same instance and on a fresh one, under both
//! encodings of the record helpers. Broken instrumentation must be flagged: a frame that skips
//! a live local differs on both paths, and a root that skips a global differs only on the fresh
//! instance.

mod fixtures;
mod oracle;

use fixtures::{ARENA, Built, Program, build, start};
use oracle::{
    Comparison, End, Outcome, Reason, Resume, Stop, Suspends, Trapped, compare, compare_with,
    engine, reference, transformed,
};
use wafflify::abi::{self, Mode};
use wafflify::runtime::{self, Levers};
use wasmparser::ValType::{I32, I64};
use wasmtime::{Module, Store, Trap};

const BOTH_ENCODINGS: [Levers; 2] = [
    Levers {
        record_helpers: true,
    },
    Levers {
        record_helpers: false,
    },
];

/// Plain `$c` calls the intrinsic. `$b` bumps `$g` first, holds an `i64` beneath its call, and
/// reads `$y` after it.
const THREE_FRAMES: &str = r#"
    (func $c (param $x i32) (result i32)
      (i32.add (local.get $x) (call $suspend (i32.const 1024) (i32.const 65536))))
    (func $b (param $n i64) (result i64) (local $y i32)
      (local.set $y (i32.wrap_i64 (local.get $n)))
      (global.set $g (i32.add (global.get $g) (i32.const 1)))
      (i64.add
        (i64.add (local.get $n) (i64.extend_i32_u (call $c (local.get $y))))
        (i64.extend_i32_u (local.get $y))))"#;

/// `$c` (function ID 2) saves `$x` in layout 2, and passes the leaf an arena of `length`, an
/// `i32` expression.
fn c_instrumented(length: &str) -> String {
    format!(
        r#"
    (func $c (param $x i32) (result i32) (local $r i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const 2 call $__wafflify_restore_2 drop local.set $x
      end
      local.get $x
      i32.const 1024 {length} call $__wafflify_leaf local.set $r
      global.get $__wafflify_mode
      if
        i32.const 0 local.get $x i32.const 2 call $__wafflify_save_2
        i32.const 0 return
      end
      local.get $r i32.add)"#
    )
}

/// The static arena's length.
const STATIC_ARENA: &str = "i32.const 65536";

/// `$b` (function ID 1) saves `$n` and `$y` in layout 1, and on REWIND skips the prefix that
/// bumps `$g`.
const B_INSTRUMENTED: &str = r#"
    (func $b (param $n i64) (result i64) (local $y i32) (local $r i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const 1 call $__wafflify_restore_1 drop local.set $y local.set $n
      else
        local.get $n i32.wrap_i64 local.set $y
        global.get $g i32.const 1 i32.add global.set $g
      end
      local.get $n
      local.get $y call $c local.set $r
      global.get $__wafflify_mode
      if
        i32.const 0 local.get $n local.get $y i32.const 1 call $__wafflify_save_1
        i64.const 0 return
      end
      local.get $r i64.extend_i32_u i64.add
      local.get $y i64.extend_i32_u i64.add)"#;

/// `$b` with an empty record: on REWIND it skips the prefix that sets `$y`, so `$y` is 0.
const B_SKIPS_A_LOCAL: &str = r#"
    (func $b (param $n i64) (result i64) (local $y i32) (local $r i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const 1 call $__wafflify_restore_0 drop
      else
        local.get $n i32.wrap_i64 local.set $y
        global.get $g i32.const 1 i32.add global.set $g
      end
      local.get $n
      local.get $y call $c local.set $r
      global.get $__wafflify_mode
      if
        i32.const 0 i32.const 1 call $__wafflify_save_0
        i64.const 0 return
      end
      local.get $r i64.extend_i32_u i64.add
      local.get $y i64.extend_i32_u i64.add)"#;

/// `$deep` recurses `$n` frames, then forks over a 64-byte arena, so every capture grows it.
const DEEP: &str = r#"
    (func $deep (param $n i32) (result i64)
      (if (result i64) (i32.eqz (local.get $n))
        (then (i64.extend_i32_u (call $suspend (i32.const 1024) (i32.const 64))))
        (else (i64.add (call $deep (i32.sub (local.get $n) (i32.const 1)))
          (i64.extend_i32_u (local.get $n))))))"#;

/// `$deep` (function ID 3) saves `$n` in layout 2 at both sites. The `if` routes a rewind by
/// itself: its condition reads only the restored `$n`.
const DEEP_INSTRUMENTED: &str = r#"
    (func $deep (param $n i32) (result i64) (local $t i32) (local $r i64)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const 3 call $__wafflify_restore_2 drop local.set $n
      end
      local.get $n i32.eqz
      if (result i64)
        i32.const 1024 i32.const 64 call $__wafflify_leaf local.set $t
        global.get $__wafflify_mode
        if
          i32.const 0 local.get $n i32.const 3 call $__wafflify_save_2
          i64.const 0 return
        end
        local.get $t i64.extend_i32_u
      else
        local.get $n i32.const 1 i32.sub call $deep local.set $r
        global.get $__wafflify_mode
        if
          i32.const 1 local.get $n i32.const 3 call $__wafflify_save_2
          i64.const 0 return
        end
        local.get $r local.get $n i64.extend_i32_u i64.add
      end)"#;

fn layouts() -> Vec<Vec<wasmparser::ValType>> {
    vec![vec![], vec![I64, I32], vec![I32]]
}

/// `$start` calls `$b` twice and logs `$g` after each call.
fn three_frames(b: &str, length: &str, saved_globals: Vec<(u32, wasmparser::ValType)>) -> Program {
    let (plain_start, start) = start(
        &["i64.const 40 call $b", "i64.const 7 call $b"],
        "global.get $g call $log",
    );
    Program {
        prelude: String::from(
            r#"(memory (export "memory") 2) (global $g (export "g") (mut i32) (i32.const 0))"#,
        ),
        plain: format!("{THREE_FRAMES}\n{plain_start}"),
        instrumented: format!("{}\n{b}\n{start}", c_instrumented(length)),
        layouts: layouts(),
        saved_globals,
        raw_record_bytes: 0,
        host_suspend: false,
    }
}

/// `$start` recurses 60, 40 and 30 frames deep, forking at the bottom each time.
fn deep(memory: &str) -> Program {
    let (plain_start, start) = start(
        &[
            "i32.const 60 call $deep",
            "i32.const 40 call $deep",
            "i32.const 30 call $deep",
        ],
        "",
    );
    Program {
        prelude: format!(r#"(memory (export "memory") {memory})"#),
        plain: format!("{DEEP}\n{plain_start}"),
        instrumented: format!("{DEEP_INSTRUMENTED}\n{start}"),
        layouts: layouts(),
        saved_globals: Vec::new(),
        raw_record_bytes: 0,
        host_suspend: false,
    }
}

/// A trap the leaf raised.
fn leaf_trap() -> End {
    End::Trapped(Trapped {
        code: Some(Trap::UnreachableCodeReached),
        function: Some(String::from(runtime::FUNCTION_NAMES[0])),
    })
}

fn returned(outcome: &Outcome) {
    assert!(
        matches!(outcome.end, End::Returned(_)),
        "the plain program ended with {:?}",
        outcome.end
    );
}

#[test]
fn three_frames_round_trip() {
    let engine = engine();
    for levers in BOTH_ENCODINGS {
        let Built {
            plain,
            instrumented,
        } = build(
            &three_frames(B_INSTRUMENTED, STATIC_ARENA, vec![(0, I32)]),
            levers,
        );
        let expected = reference(&engine, &plain);
        returned(&expected);
        assert_eq!(
            expected.logs,
            ["i64 121", "i32 1", "i64 22", "i32 2"],
            "the plain program"
        );
        let forks = compare(&engine, &plain, &instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{levers:?}: {mismatch:?}"));
        assert_eq!(forks, Comparison::Matched { forks: 2 }, "{levers:?}");
        assert_eq!(
            expected.globals,
            [(String::from("g"), String::from("i32 2"))]
        );
    }
}

/// The leaf writes generation 0 on the first fork and every fork increments it, on the
/// parent's path and in the fresh instances that inherit the arena.
#[test]
fn every_fork_increments_the_generation() {
    let engine = engine();
    let three = build(
        &three_frames(B_INSTRUMENTED, STATIC_ARENA, vec![(0, I32)]),
        Levers::default(),
    );
    let deep = build(&deep("2"), Levers::default());
    for resume in [Resume::SameInstance, Resume::FreshInstance] {
        let generations = transformed(&engine, &three.instrumented, resume).generations;
        assert_eq!(generations, [1, 2], "{resume:?}");
        let generations = transformed(&engine, &deep.instrumented, resume).generations;
        assert_eq!(generations, [1, 2, 3], "{resume:?}");
    }
}

/// The first capture grows memory for a chunk. Rewinding empties it onto the spare list, and
/// the later captures reuse it, so memory never grows again.
#[test]
fn deep_stack_grows_the_arena_and_reuses_chunks() {
    let engine = engine();
    for levers in BOTH_ENCODINGS {
        let built = build(&deep("2"), levers);
        let expected = reference(&engine, &built.plain);
        returned(&expected);
        let forks = compare(&engine, &built.plain, &built.instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{levers:?}: {mismatch:?}"));
        assert_eq!(forks, Comparison::Matched { forks: 3 }, "{levers:?}");
        for resume in [Resume::SameInstance, Resume::FreshInstance] {
            let pages = transformed(&engine, &built.instrumented, resume).pages;
            assert_eq!(pages, [3, 3, 3], "{levers:?} {resume:?}");
        }
    }
}

/// Memory that can't grow leaves the arena exhausted: every frame returns without writing and
/// the instance ends FAILED.
#[test]
fn refused_growth_fails_the_capture() {
    let engine = engine();
    for levers in BOTH_ENCODINGS {
        let built = build(&deep("2 2"), levers);
        returned(&reference(&engine, &built.plain));
        for resume in [Resume::SameInstance, Resume::FreshInstance] {
            let outcome = transformed(&engine, &built.instrumented, resume);
            assert_eq!(outcome.end, End::Exhausted, "{levers:?} {resume:?}");
            assert_eq!(outcome.forks, 0);
        }
    }
}

#[test]
fn oracle_flags_an_unsaved_local() {
    let engine = engine();
    let built = build(
        &three_frames(B_SKIPS_A_LOCAL, STATIC_ARENA, vec![(0, I32)]),
        Levers::default(),
    );
    let expected = reference(&engine, &built.plain);
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a frame that skips a live local must not match");
    assert_eq!(mismatch.resume, Resume::SameInstance);
    assert_eq!(mismatch.actual.logs[0], "i64 81", "$y came back as 0");
}

/// A same-instance rewind keeps every global, so only the fresh instance shows that the root
/// wrapper skipped one.
#[test]
fn fresh_instance_flags_an_unsaved_global() {
    let engine = engine();
    let built = build(
        &three_frames(B_INSTRUMENTED, STATIC_ARENA, Vec::new()),
        Levers::default(),
    );
    let expected = reference(&engine, &built.plain);
    let same = transformed(&engine, &built.instrumented, Resume::SameInstance);
    assert_eq!((&same.logs, &same.end), (&expected.logs, &expected.end));
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a root that skips a global must not match on a fresh instance");
    assert_eq!(mismatch.resume, Resume::FreshInstance);
    assert_eq!(mismatch.actual.logs[1], "i32 0", "$g came back as 0");
}

/// `__wafflify_rewind` is legal only on a captured instance or a fresh one, and only over an
/// arena the leaf wrote.
#[test]
fn rewind_checks_the_arena_and_the_mode() {
    let engine = engine();
    let built = build(
        &three_frames(B_INSTRUMENTED, STATIC_ARENA, vec![(0, I32)]),
        Levers::default(),
    );
    let module = Module::new(&engine.transformed, &built.instrumented).expect("module");
    let mut store = Store::new(&engine.transformed, oracle::Host::default());
    store.set_fuel(oracle::FUEL).expect("fuel");
    let instance = oracle::linker(&engine.transformed)
        .instantiate(&mut store, &module)
        .expect("instance");
    let abi_global = instance
        .get_global(&mut store, abi::ABI_GLOBAL_EXPORT)
        .expect("ABI global");
    assert_eq!(
        abi_global.get(&mut store).i32(),
        Some(abi::ABI_REVISION as i32)
    );
    let state = instance
        .get_typed_func::<(), i32>(&mut store, abi::STATE_EXPORT)
        .expect("state");
    let rewind = instance
        .get_typed_func::<i32, ()>(&mut store, abi::REWIND_EXPORT)
        .expect("rewind");
    let start = instance
        .get_typed_func::<(), ()>(&mut store, abi::ROOT_EXPORT)
        .expect("_start");
    let arena = ARENA as i32;
    assert!(
        rewind.call(&mut store, arena).is_err(),
        "no arena header yet"
    );
    start.call(&mut store, ()).expect("first capture");
    assert_eq!(
        state.call(&mut store, ()).ok(),
        Some(Mode::Captured.value() as i32)
    );
    rewind
        .call(&mut store, arena)
        .expect("rewind the captured instance");
    start.call(&mut store, ()).expect("second capture");
    rewind.call(&mut store, arena).expect("rewind again");
    start.call(&mut store, ()).expect("finish");
    assert_eq!(
        state.call(&mut store, ()).ok(),
        Some(Mode::Normal.value() as i32)
    );
    assert!(
        rewind.call(&mut store, arena).is_err(),
        "a started instance in NORMAL can't rewind"
    );
}

/// The leaf needs room for the arena header, the first chunk's header and one trailer.
#[test]
fn leaf_refuses_an_arena_too_small_for_its_headers() {
    let engine = engine();
    let length = format!("i32.const {}", runtime::MIN_ARENA_BYTES - 1);
    let built = build(
        &three_frames(B_INSTRUMENTED, &length, vec![(0, I32)]),
        Levers::default(),
    );
    returned(&reference(&engine, &built.plain));
    let outcome = transformed(&engine, &built.instrumented, Resume::FreshInstance);
    assert_eq!((outcome.end, outcome.forks), (leaf_trap(), 0));
}

/// A later fork must pass the arena the first one set up. Here the length shrinks by 16 bytes
/// with every call to `$b`, so the second fork traps.
#[test]
fn leaf_refuses_a_different_arena_on_a_later_fork() {
    let engine = engine();
    let length = "i32.const 65536 global.get $g i32.const 16 i32.mul i32.sub";
    let built = build(
        &three_frames(B_INSTRUMENTED, length, vec![(0, I32)]),
        Levers::default(),
    );
    returned(&reference(&engine, &built.plain));
    let outcome = transformed(&engine, &built.instrumented, Resume::FreshInstance);
    assert_eq!((outcome.end, outcome.forks), (leaf_trap(), 1));
    assert_eq!(outcome.logs, ["i64 121", "i32 1"]);
}

/// `arena + len` must not wrap: an arena at 1024 with a length of 2^32 - 512 passes the
/// minimum-length check and still traps in the leaf.
#[test]
fn leaf_refuses_an_arena_that_wraps() {
    let engine = engine();
    let built = build(
        &three_frames(B_INSTRUMENTED, "i32.const -512", vec![(0, I32)]),
        Levers::default(),
    );
    returned(&reference(&engine, &built.plain));
    for resume in [Resume::SameInstance, Resume::FreshInstance] {
        let outcome = transformed(&engine, &built.instrumented, resume);
        assert_eq!((outcome.end, outcome.forks), (leaf_trap(), 0), "{resume:?}");
    }
}

/// Plain `$da` traps after the intrinsic returns.
const TRAPS_AFTER_FORK: &str = r#"
    (func $da (result i64)
      (drop (call $suspend (i32.const 1024) (i32.const 65536)))
      unreachable)"#;

/// `$da` (function ID 4) with an empty record. On REWIND it pops with `pop_id` and runs
/// `resumed` before the `unreachable` the plain program reaches.
fn da_instrumented(pop_id: u32, resumed: &str) -> String {
    format!(
        r#"
    (func $da (result i64) (local $t i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const {pop_id} call $__wafflify_restore_0 drop
      end
      i32.const 1024 i32.const 65536 call $__wafflify_leaf local.set $t
      global.get $__wafflify_mode
      if
        i32.const 0 i32.const 4 call $__wafflify_save_0
        i64.const 0 return
      end
      {resumed}
      unreachable)"#
    )
}

fn traps_after_fork(da: &str) -> Program {
    let (plain_start, start) = start(&["call $da"], "");
    Program {
        prelude: String::from(r#"(memory (export "memory") 2)"#),
        plain: format!("{TRAPS_AFTER_FORK}\n{plain_start}"),
        instrumented: format!("{da}\n{start}"),
        layouts: vec![vec![]],
        saved_globals: Vec::new(),
        raw_record_bytes: 0,
        host_suspend: false,
    }
}

/// A program that traps after a fork matches when the transformed run traps the same way in the
/// same function.
#[test]
fn oracle_matches_a_program_trap() {
    let engine = engine();
    for levers in BOTH_ENCODINGS {
        let built = build(&traps_after_fork(&da_instrumented(4, "")), levers);
        let expected = reference(&engine, &built.plain);
        let program_trap = End::Trapped(Trapped {
            code: Some(Trap::UnreachableCodeReached),
            function: Some(String::from("da")),
        });
        assert_eq!(expected.end, program_trap);
        let forks = compare(&engine, &built.plain, &built.instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{levers:?}: {mismatch:?}"));
        assert_eq!(forks, Comparison::Matched { forks: 1 }, "{levers:?}");
    }
}

/// A broken rewind that traps inside the pass's own code is flagged even though the plain
/// program traps with the same code, and so is a trap with another code in the same function.
#[test]
fn oracle_flags_a_trap_that_is_not_the_programs() {
    let engine = engine();
    for levers in BOTH_ENCODINGS {
        let built = build(&traps_after_fork(&da_instrumented(99, "")), levers);
        let expected = reference(&engine, &built.plain);
        let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
            .expect_err("a trap in the pass's pop must not match the program's trap");
        let End::Trapped(trap) = &mismatch.actual.end else {
            panic!("{levers:?}: {mismatch:?}");
        };
        assert_eq!(trap.code, Some(Trap::UnreachableCodeReached), "{levers:?}");
        let pop = if levers.record_helpers {
            String::from("__wafflify_pop")
        } else {
            format!("{}0", runtime::RESTORE_HELPER_PREFIX)
        };
        assert_eq!(trap.function, Some(pop), "{levers:?}");
        assert!(trap.in_generated_code());

        let divides = "i32.const 1 i32.const 0 i32.div_u drop";
        let built = build(&traps_after_fork(&da_instrumented(4, divides)), levers);
        let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
            .expect_err("a different trap code must not match");
        let End::Trapped(trap) = &mismatch.actual.end else {
            panic!("{levers:?}: {mismatch:?}");
        };
        assert_eq!(trap.code, Some(Trap::IntegerDivisionByZero), "{levers:?}");
        assert_eq!(trap.function.as_deref(), Some("da"), "{levers:?}");
    }
}

/// `$start` calls `$da` (function ID 4, an empty record) `calls` times over a `length`-byte
/// arena at 1024. Both forms run `before` ahead of the fork, which a rewind skips, and return 5.
/// After the fork the plain form runs `plain_after` and the instrumented form `after`. The
/// program exports the global `$h`, which the root saves.
fn da(calls: usize, before: &str, plain_after: &str, after: &str, length: u32) -> Program {
    let calls = vec!["call $da"; calls];
    da_from(&calls, before, plain_after, after, length)
}

/// [`da`], with `$start` making `calls`, each an `i64` call.
fn da_from(calls: &[&str], before: &str, plain_after: &str, after: &str, length: u32) -> Program {
    let plain = format!(
        r#"
    (func $da (result i64)
      {before}
      i32.const 1024 i32.const {length} call $suspend drop
      {plain_after}
      i64.const 5)"#
    );
    let instrumented = format!(
        r#"
    (func $da (result i64) (local $t i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const 4 call $__wafflify_restore_0 drop
      else
        {before}
      end
      i32.const 1024 i32.const {length} call $__wafflify_leaf local.set $t
      global.get $__wafflify_mode
      if
        i32.const 0 i32.const 4 call $__wafflify_save_0
        i64.const 0 return
      end
      {after}
      i64.const 5)"#
    );
    let (plain_start, start) = start(calls, "");
    Program {
        prelude: String::from(
            r#"(memory (export "memory") 2) (global $h (export "h") (mut i32) (i32.const 0))"#,
        ),
        plain: format!("{plain}\n{plain_start}"),
        instrumented: format!("{instrumented}\n{start}"),
        layouts: vec![vec![]],
        saved_globals: vec![(0, I32)],
        raw_record_bytes: 0,
        host_suspend: false,
    }
}

/// Compares `$da` run once, with `plain_after` and `after` after the fork.
fn compare_da(
    before: &str,
    plain_after: &str,
    after: &str,
    length: u32,
) -> Result<Comparison, oracle::Mismatch> {
    let engine = engine();
    let built = build(
        &da(1, before, plain_after, after, length),
        Levers::default(),
    );
    let expected = reference(&engine, &built.plain);
    returned(&expected);
    compare(&engine, &built.plain, &built.instrumented, &expected)
}

/// A frame that writes linear memory after the fork and a global the program exports: the oracle
/// compares both at the end, so a transformed run that changes either is flagged even when it
/// logs the same values.
#[test]
fn oracle_compares_memory_and_exported_globals() {
    let plain = "i32.const 128 i32.const 7 i32.store i32.const 9 global.set $h";
    let matched = compare_da("", plain, plain, abi::STATIC_ARENA_BYTES);
    assert_eq!(matched.ok(), Some(Comparison::Matched { forks: 1 }));

    let wrong_memory = "i32.const 128 i32.const 8 i32.store i32.const 9 global.set $h";
    let mismatch = compare_da("", plain, wrong_memory, abi::STATIC_ARENA_BYTES)
        .expect_err("a different byte outside the arena must not match");
    assert_eq!(mismatch.reason, Reason::Memory { address: 128 });
    assert_eq!(mismatch.actual, mismatch.expected);

    let wrong_global = "i32.const 128 i32.const 7 i32.store i32.const 8 global.set $h";
    let mismatch = compare_da("", plain, wrong_global, abi::STATIC_ARENA_BYTES)
        .expect_err("a different exported global must not match");
    assert_eq!(mismatch.reason, Reason::Observed);
    assert_eq!(
        mismatch.actual.globals,
        [(String::from("h"), String::from("i32 8"))]
    );
}

/// Stores into a page the program grew itself, at 128 bytes into memory's third page.
fn grow_and_store(value: u32) -> String {
    format!("i32.const 1 memory.grow drop i32.const 131200 i32.const {value} i32.store")
}

/// Memory the program grows is compared too, not only its initial pages.
#[test]
fn oracle_compares_memory_the_program_grew() {
    let (plain, wrong) = (grow_and_store(7), grow_and_store(8));
    let matched = compare_da("", &plain, &plain, abi::STATIC_ARENA_BYTES);
    assert_eq!(matched.ok(), Some(Comparison::Matched { forks: 1 }));
    let mismatch = compare_da("", &plain, &wrong, abi::STATIC_ARENA_BYTES)
        .expect_err("a different byte in a grown page must not match");
    assert_eq!(mismatch.reason, Reason::Memory { address: 131_200 });
}

/// Grows memory by a page, stores `value` 128 bytes into it and logs the memory size. A program
/// grown above an arena chunk finds that page, and that size, one page higher than the plain
/// program does.
fn grow_page(value: u32) -> String {
    format!(
        "i32.const 1 memory.grow i32.const 16 i32.shl i32.const {value} i32.store offset=128
      memory.size call $log"
    )
}

/// The address `grow_page` stores to when a 64-byte arena's chunk takes the page above the
/// fixture's two.
const ABOVE_THE_CHUNK: usize = 3 * 65_536 + 128;

/// Compares `$da` over a 64-byte arena, so that its capture grows a chunk.
fn over_a_chunk(program: &Program) -> Result<Comparison, oracle::Mismatch> {
    let engine = engine();
    let built = build(program, Levers::default());
    let chunks = transformed(&engine, &built.instrumented, Resume::SameInstance).chunk_pages;
    assert_eq!(chunks.len(), 1);
    let expected = reference(&engine, &built.plain);
    returned(&expected);
    compare(&engine, &built.plain, &built.instrumented, &expected)
}

/// Memory the program grows before a chunk lies below it, and memory it grows after lies above
/// it. Both compare: the reference grows memory by the chunk's pages at the matching `suspend`
/// call, so the program's pages and the sizes it reads match the transformed run's.
#[test]
fn program_growth_on_either_side_of_a_chunk_is_compared() {
    let grow = grow_page(7);
    let before = over_a_chunk(&da(1, &grow, "", "", 64));
    assert_eq!(before.ok(), Some(Comparison::Matched { forks: 1 }));
    let after = over_a_chunk(&da(1, "", &grow, &grow, 64));
    assert_eq!(after.ok(), Some(Comparison::Matched { forks: 1 }));

    let wrong = grow_page(8);
    let mismatch = over_a_chunk(&da(1, "", &grow, &wrong, 64))
        .expect_err("a different byte above a chunk must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Memory {
            address: ABOVE_THE_CHUNK
        }
    );

    let low = "i32.const 200 i32.const 7 i32.store";
    let mismatch = over_a_chunk(&da(1, "", &format!("{grow} {low}"), &grow, 64))
        .expect_err("a different byte below a chunk must not match");
    assert_eq!(mismatch.reason, Reason::Memory { address: 200 });
}

/// A root that drops `$h` from its record loses it only on the fresh instance, and growth past a
/// chunk doesn't stop that path from running.
#[test]
fn growth_past_a_chunk_still_compares_the_fresh_instance() {
    let grow = grow_page(7);
    let mut program = da(1, "i32.const 9 global.set $h", &grow, &grow, 64);
    program.saved_globals.clear();
    let mismatch = over_a_chunk(&program).expect_err("an unsaved global must not match");
    assert_eq!(mismatch.resume, Resume::FreshInstance);
    assert_eq!(mismatch.reason, Reason::Observed);
}

/// A transformed run that points the spare list at a program page after its last capture can't
/// hide that page: only chunks a capture grew leave the comparison.
#[test]
fn a_corrupt_spare_list_hides_no_program_page() {
    let spare_head = ARENA + abi::header::SPARE_HEAD;
    let write = |value: u32| format!("i32.const 67584 i32.const {value} i32.store");
    let corrupt = format!(
        "i32.const {spare_head} i32.const 65536 i32.store {}",
        write(8)
    );
    let mismatch = compare_da("", &write(7), &corrupt, abi::STATIC_ARENA_BYTES)
        .expect_err("a different byte in a page the spare list names must not match");
    assert_eq!(mismatch.reason, Reason::Memory { address: 67_584 });
}

/// `$hf` calls `suspend` itself in both forms, so the host answers it in the transformed run as
/// well, and logs the memory size after `adjust`.
fn host_fork(adjust: &str) -> String {
    format!(
        r#"
    (func $hf (result i64)
      i32.const 4096 i32.const 64 call $suspend drop
      memory.size {adjust} call $log
      i64.const 0)"#
    )
}

/// `$start` calls `$hf`, `$da`, `$hf`, `$da`, `$hf`. Only the first `$da` capture grows a chunk
/// (the second reuses it), and that growth is mirrored at the reference's second `suspend` call,
/// where it happened, not at the first: each `$hf` then logs the size the transformed run had.
fn host_answers_around_a_chunk(hf: &str) -> Program {
    let calls = ["call $hf", "call $da", "call $hf", "call $da", "call $hf"];
    let size = "memory.size call $log";
    let mut program = da_from(&calls, "", size, size, 64);
    program.plain += &host_fork("");
    program.instrumented += hf;
    program.host_suspend = true;
    program
}

/// Chunk growth is placed by fork position, counting the host's answers, when the reference is
/// grown to match.
#[test]
fn chunk_growth_is_mirrored_at_its_fork_position() {
    let engine = engine();
    let built = build(
        &host_answers_around_a_chunk(&host_fork("")),
        Levers::default(),
    );
    let chunks = transformed(&engine, &built.instrumented, Resume::SameInstance).chunk_pages;
    assert_eq!(chunks.len(), 1);
    let expected = reference(&engine, &built.plain);
    returned(&expected);
    let compared = compare_with(
        &engine,
        &built.plain,
        &built.instrumented,
        &expected,
        Suspends::HostAnswered,
    )
    .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert!(compared.mirrored);
    assert!(matches!(compared.comparison, Comparison::Matched { .. }));

    let wrong = host_fork("i32.const 1 i32.add");
    let built = build(&host_answers_around_a_chunk(&wrong), Levers::default());
    let mismatch = compare_with(
        &engine,
        &built.plain,
        &built.instrumented,
        &expected,
        Suspends::HostAnswered,
    )
    .expect_err("a different size logged by `$hf` must not match");
    assert_eq!(mismatch.reason, Reason::Observed);
}

/// `$spam` logs 0 until `$n` entries are logged, the last one `$last`.
const SPAM: &str = r#"
    (func $spam (param $n i32) (param $last i32)
      (block $done
        (loop $more
          (br_if $done (i32.le_u (local.get $n) (i32.const 1)))
          (call $log (i32.const 0))
          (local.set $n (i32.sub (local.get $n) (i32.const 1)))
          (br $more)))
      (call $log (local.get $last)))"#;

/// A value logged after the entries the oracle keeps as text is still compared.
#[test]
fn a_log_past_the_kept_entries_is_compared() {
    let logs = |last: u32| format!("i32.const 5000 i32.const {last} call $spam");
    let (plain, wrong) = (logs(7), logs(8));
    let engine = engine();
    let mut program = da(1, "", &plain, &plain, abi::STATIC_ARENA_BYTES);
    program.plain += SPAM;
    program.instrumented += SPAM;
    let built = build(&program, Levers::default());
    let expected = reference(&engine, &built.plain);
    returned(&expected);
    assert!(expected.logged.log_count > oracle::MAX_LOGS as u64);
    let matched = compare(&engine, &built.plain, &built.instrumented, &expected);
    assert_eq!(matched.ok(), Some(Comparison::Matched { forks: 1 }));

    let mut program = da(1, "", &plain, &wrong, abi::STATIC_ARENA_BYTES);
    program.plain += SPAM;
    program.instrumented += SPAM;
    let built = build(&program, Levers::default());
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a different value at entry 5,000 must not match");
    assert_eq!(mismatch.reason, Reason::Observed);
}

/// A reference that logs 7 after the fork and then spins runs out of fuel. A transformed run
/// that spins before the log never reaches the reference's last entry and is flagged.
#[test]
fn a_prefix_needs_the_reference_logs() {
    let engine = engine();
    let spin = "loop $spin br $spin end";
    let logged = format!("i32.const 7 call $log {spin}");
    let faithful = build(
        &da(1, "", &logged, &logged, abi::STATIC_ARENA_BYTES),
        Levers::default(),
    );
    let expected = reference(&engine, &faithful.plain);
    assert_eq!(expected.end, End::OutOfFuel);
    let comparison = compare(&engine, &faithful.plain, &faithful.instrumented, &expected);
    assert_eq!(comparison.ok(), Some(Comparison::Prefix));

    let early = format!("{spin} i32.const 7 call $log");
    let stuck = build(
        &da(1, "", &logged, &early, abi::STATIC_ARENA_BYTES),
        Levers::default(),
    );
    let mismatch = compare(&engine, &stuck.plain, &stuck.instrumented, &expected)
        .expect_err("a run that stops before the reference's logs must not match");
    assert_eq!(mismatch.reason, Reason::Prefix);
}

/// A transformed run that runs out of fuel short of a finished reference, because it takes
/// more instructions for the same work, runs again once with more fuel and matches when it
/// finishes there. A run that spins gets no further with more fuel and keeps its mismatch.
#[test]
fn a_slower_run_that_runs_out_of_fuel_runs_again() {
    let engine = engine();
    let logged = "i32.const 7 call $log";
    // About five instructions an iteration: over the first run's fuel, under four times it.
    let iterations = oracle::TRANSFORMED_FUEL / 4;
    let busy = format!(
        "i32.const {iterations} local.set $t
         loop $busy local.get $t i32.const 1 i32.sub local.tee $t br_if $busy end {logged}"
    );
    let slower = build(
        &da(1, "", logged, &busy, abi::STATIC_ARENA_BYTES),
        Levers::default(),
    );
    let expected = reference(&engine, &slower.plain);
    returned(&expected);
    let first = transformed(&engine, &slower.instrumented, Resume::SameInstance);
    assert_eq!(
        first.end,
        End::OutOfFuel,
        "the slower form must run out of fuel first"
    );
    let compared = compare_with(
        &engine,
        &slower.plain,
        &slower.instrumented,
        &expected,
        Suspends::Captured,
    )
    .unwrap_or_else(|mismatch| panic!("{mismatch:?}"));
    assert_eq!(compared.comparison, Comparison::Matched { forks: 1 });
    assert_eq!(compared.fuel_retries, 1);

    let spins = format!("{SPIN} {logged}");
    let stuck = build(
        &da(1, "", logged, &spins, abi::STATIC_ARENA_BYTES),
        Levers::default(),
    );
    let mismatch = compare(&engine, &stuck.plain, &stuck.instrumented, &expected)
        .expect_err("a run that spins before the reference's log must not match");
    assert_eq!(mismatch.actual.end, End::OutOfFuel);
}

/// A reference that calls `suspend` past the fork limit needs a transformed run that captures
/// up to the limit. One that never captures is flagged.
#[test]
fn a_reference_past_the_fork_limit_needs_the_captures() {
    let engine = engine();
    let calls = oracle::MAX_FORKS as usize + 6;
    let mut program = da(calls, "", "", "", abi::STATIC_ARENA_BYTES);
    program.instrumented = program
        .instrumented
        .replace("call $__wafflify_leaf", "drop drop i32.const 1");
    let built = build(&program, Levers::default());
    let expected = reference(&engine, &built.plain);
    returned(&expected);
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a run that never captures must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Forks {
            expected: calls as u32,
            actual: 0
        }
    );
}

/// A call site the pass left on the `wafflify.suspend` import reaches the host, which answers
/// it. That is the pass's mistake, not a capture.
#[test]
fn a_call_left_on_the_import_is_flagged() {
    let mut program = da(1, "", "", "", abi::STATIC_ARENA_BYTES);
    program.prelude = format!(
        r#"(import "wafflify" "suspend" (func $host_suspend (param i32 i32) (result i32)))
    {}"#,
        program.prelude
    );
    program.instrumented = program
        .instrumented
        .replace("call $__wafflify_leaf", "call $host_suspend");
    let engine = engine();
    let built = build(&program, Levers::default());
    let expected = reference(&engine, &built.plain);
    returned(&expected);
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a host answer must not count as a capture");
    assert_eq!(mismatch.reason, Reason::HostSuspend { calls: 1 });
}

/// Recursion that runs the native stack out: `$rec`, and the same under a name the pass's own
/// functions use.
const RECURSE: &str = r#"
    (func $rec call $rec)
    (func $__wafflify_zz_recurse call $__wafflify_zz_recurse)"#;

/// Spins until the run is out of fuel.
const SPIN: &str = "loop $spin br $spin end";

/// `$da` whose plain form logs 7 after the fork and then spins out of fuel. The instrumented
/// form runs `after` after the fork.
fn logs_seven_then_spins(after: &str) -> Program {
    let logged = format!("i32.const 7 call $log {SPIN}");
    let mut program = da(1, "", &logged, after, abi::STATIC_ARENA_BYTES);
    program.plain += RECURSE;
    program.instrumented += RECURSE;
    program
}

fn compare_program(program: &Program) -> Result<Comparison, oracle::Mismatch> {
    let engine = engine();
    let built = build(program, Levers::default());
    let expected = reference(&engine, &built.plain);
    compare(&engine, &built.plain, &built.instrumented, &expected)
}

/// `$down` recurses `$n` frames deep and returns. `$down2` takes two frames per level.
const DOWN: &str = r#"
    (func $down (param $n i32)
      (if (local.get $n) (then (call $down (i32.sub (local.get $n) (i32.const 1))))))
    (func $down2 (param $n i32)
      (if (local.get $n) (then (call $down2_next (i32.sub (local.get $n) (i32.const 1))))))
    (func $down2_next (param $n i32) (call $down2 (local.get $n)))"#;

/// Transformed runs get more native stack than the reference, so a faithful one whose frames
/// take more of it doesn't overflow where the reference didn't.
#[test]
fn a_faithful_run_does_not_overflow_first() {
    let mut program = da(
        1,
        "",
        "i32.const 2000 call $down",
        "i32.const 2000 call $down2",
        abi::STATIC_ARENA_BYTES,
    );
    program.plain += DOWN;
    program.instrumented += DOWN;
    let comparison = compare_program(&program);
    assert_eq!(comparison.ok(), Some(Comparison::Matched { forks: 1 }));
}

/// `$downh` recurses `$n` levels like `$down`, through nine frames per level.
const DOWN_HOPS: &str = r#"
    (func $downh (param $n i32)
      (if (local.get $n) (then (call $h1 (i32.sub (local.get $n) (i32.const 1))))))
    (func $h1 (param i32) (call $h2 (local.get 0)))
    (func $h2 (param i32) (call $h3 (local.get 0)))
    (func $h3 (param i32) (call $h4 (local.get 0)))
    (func $h4 (param i32) (call $h5 (local.get 0)))
    (func $h5 (param i32) (call $h6 (local.get 0)))
    (func $h6 (param i32) (call $h7 (local.get 0)))
    (func $h7 (param i32) (call $h8 (local.get 0)))
    (func $h8 (param i32) (call $downh (local.get 0)))"#;

/// Levels deep enough that nine frames per level overflow the transformed run's stack, while
/// one frame per level fits the reference's.
const HOP_LEVELS: u32 = 2000;

/// A transformed run whose larger frames overflow where the finished reference didn't runs
/// again with more stack, and matches when it finishes there. A run that gets no further with
/// more stack keeps its mismatch.
#[test]
fn larger_frames_that_overflow_a_finished_reference_run_again() {
    let hops = |after: &str| {
        let plain = format!("i32.const {HOP_LEVELS} call $down");
        let mut program = da(1, "", &plain, after, abi::STATIC_ARENA_BYTES);
        program.plain += &format!("{DOWN}\n{RECURSE}");
        program.instrumented += &format!("{DOWN}\n{DOWN_HOPS}\n{RECURSE}");
        program
    };
    let faithful = format!("i32.const {HOP_LEVELS} call $downh");
    let engine = engine();
    let built = build(&hops(&faithful), Levers::default());
    let first = transformed(&engine, &built.instrumented, Resume::SameInstance);
    assert!(
        matches!(first.end, End::StackOverflow { .. }),
        "the faithful form must overflow the first run: {:?}",
        first.end
    );
    let comparison = compare_program(&hops(&faithful));
    assert_eq!(comparison.ok(), Some(Comparison::Matched { forks: 1 }));

    let mismatch = compare_program(&hops("call $rec"))
        .expect_err("an overflow that more stack doesn't move must not match");
    assert!(
        matches!(mismatch.actual.end, End::StackOverflow { .. }),
        "{mismatch:?}"
    );
}

/// The reference ran out of fuel, so an overflow right after the fork is the pass's.
#[test]
fn an_overflow_after_the_fork_is_flagged() {
    let mismatch = compare_program(&logs_seven_then_spins("call $rec"))
        .expect_err("an overflow right after the fork must not match");
    assert_eq!(mismatch.reason, Reason::Prefix);
}

/// An overflow before the run ever captures is flagged too.
#[test]
fn an_overflow_before_the_capture_is_flagged() {
    let logged = format!("i32.const 7 call $log {SPIN}");
    let mut early = logs_seven_then_spins(&logged);
    early.instrumented = early
        .instrumented
        .replace("call $__wafflify_leaf", "call $rec call $__wafflify_leaf");
    let mismatch =
        compare_program(&early).expect_err("an overflow before the capture must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Forks {
            expected: 1,
            actual: 0
        }
    );
}

/// An overflow whose innermost frame is named like the pass's code is the pass's.
#[test]
fn an_overflow_in_pass_code_is_flagged() {
    let mismatch = compare_program(&logs_seven_then_spins("call $__wafflify_zz_recurse"))
        .expect_err("an overflow in pass code must not match");
    assert_eq!(mismatch.reason, Reason::GeneratedTrap);
}

/// An overflow while the mode is still REWIND is the pass's.
#[test]
fn an_overflow_mid_rewind_is_flagged() {
    let logged = format!("i32.const 7 call $log {SPIN}");
    let mut rewinding = logs_seven_then_spins(&logged);
    rewinding.instrumented = rewinding.instrumented.replace(
        "i32.const 4 call $__wafflify_restore_0",
        "call $rec i32.const 4 call $__wafflify_restore_0",
    );
    let mismatch = compare_program(&rewinding).expect_err("an overflow mid-rewind must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Unfinished {
            mode: Mode::Rewind.value()
        }
    );
}

/// The plain form logs 7 and 8 after the fork, then recurses until the native stack runs out.
const LOGS_THEN_RECURSES: &str = "i32.const 7 call $log i32.const 8 call $log call $rec";

/// `$da` whose plain form runs [`LOGS_THEN_RECURSES`] after the fork, and whose instrumented
/// form runs `after`.
fn logs_then_recurses(after: &str) -> Program {
    let mut program = da(1, "", LOGS_THEN_RECURSES, after, abi::STATIC_ARENA_BYTES);
    program.plain += RECURSE;
    program.instrumented += RECURSE;
    program
}

/// Compares a run that overflows with a reference that overflows after logging twice. More
/// stack gets the run no further, so it must stop at `log_count` entries and `captures`.
fn assert_overflows_short(program: &Program, log_count: u64, captures: u32) {
    let engine = engine();
    let built = build(program, Levers::default());
    let expected = reference(&engine, &built.plain);
    assert_eq!(expected.logs, ["i32 7", "i32 8"]);
    assert_eq!(
        expected.end,
        End::StackOverflow {
            function: Some(String::from("rec"))
        }
    );
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("an overflow short of the reference's must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Overflow {
            expected: Stop {
                log_count: 2,
                captures: 1
            },
            actual: Stop {
                log_count,
                captures
            },
        }
    );
}

/// The faithful form reaches the reference's overflow.
#[test]
fn a_faithful_overflow_reaches_the_reference_overflow() {
    let comparison = compare_program(&logs_then_recurses(LOGS_THEN_RECURSES));
    assert_eq!(comparison.ok(), Some(Comparison::Prefix));
}

/// Both runs overflow, but the transformed run skips a log entry and overflows first.
#[test]
fn an_overflow_that_skips_a_log_is_flagged() {
    let program = logs_then_recurses("i32.const 7 call $log call $rec");
    assert_overflows_short(&program, 1, 1);
}

/// Both runs overflow, but the transformed run overflows right after the fork.
#[test]
fn an_overflow_right_after_the_fork_is_flagged() {
    assert_overflows_short(&logs_then_recurses("call $rec"), 0, 1);
}

/// Both runs overflow, but the transformed run overflows before it captures.
#[test]
fn an_overflow_before_an_overflowing_reference_captures_is_flagged() {
    let mut program = logs_then_recurses(LOGS_THEN_RECURSES);
    program.instrumented = program
        .instrumented
        .replace("call $__wafflify_leaf", "call $rec call $__wafflify_leaf");
    assert_overflows_short(&program, 0, 0);
}

/// `$deep` logs `$n` and recurses forever. `$hops` does the same through eight more frames per
/// level, so it overflows first even with the transformed run's larger stack, and needs more.
const DEEP_LOGS: &str = r#"
    (func $deep (param $n i32)
      (call $log (local.get $n))
      (call $deep (i32.add (local.get $n) (i32.const 1))))
    (func $hops (param $n i32) (param $step i32)
      (call $log (i32.add (local.get $n) (local.get $step)))
      (call $hop1 (local.get $n) (local.get $step)))
    (func $hop1 (param i32 i32) (call $hop2 (local.get 0) (local.get 1)))
    (func $hop2 (param i32 i32) (call $hop3 (local.get 0) (local.get 1)))
    (func $hop3 (param i32 i32) (call $hop4 (local.get 0) (local.get 1)))
    (func $hop4 (param i32 i32) (call $hop5 (local.get 0) (local.get 1)))
    (func $hop5 (param i32 i32) (call $hop6 (local.get 0) (local.get 1)))
    (func $hop6 (param i32 i32) (call $hop7 (local.get 0) (local.get 1)))
    (func $hop7 (param i32 i32) (call $hop8 (local.get 0) (local.get 1)))
    (func $hop8 (param i32 i32)
      (call $hops (i32.add (local.get 0) (i32.const 1)) (local.get 1)))"#;

/// When both runs overflow and the transformed run's larger frames overflow first, it runs again
/// with more stack until it reaches the reference's end, and must log what the reference did.
#[test]
fn larger_frames_that_overflow_first_run_again_with_more_stack() {
    let deep = |after: &str| {
        let mut program = da(
            1,
            "",
            "i32.const 0 call $deep",
            after,
            abi::STATIC_ARENA_BYTES,
        );
        program.plain += DEEP_LOGS;
        program.instrumented += DEEP_LOGS;
        program
    };
    let engine = engine();
    let built = build(
        &deep("i32.const 0 i32.const 0 call $hops"),
        Levers::default(),
    );
    let expected = reference(&engine, &built.plain);
    assert!(
        matches!(expected.end, End::StackOverflow { .. }),
        "{:?}",
        expected.end
    );
    let comparison = compare(&engine, &built.plain, &built.instrumented, &expected);
    assert_eq!(comparison.ok(), Some(Comparison::Prefix));

    let built = build(
        &deep("i32.const 0 i32.const 1 call $hops"),
        Levers::default(),
    );
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a different value before the overflow must not match");
    assert_eq!(mismatch.reason, Reason::Prefix);
}

/// A reference that forks once and spins without logging still needs its capture.
#[test]
fn a_reference_that_logged_nothing_needs_its_captures() {
    let mut program = da(1, "", SPIN, SPIN, abi::STATIC_ARENA_BYTES);
    program.instrumented = program
        .instrumented
        .replace("call $__wafflify_leaf", "drop drop i32.const 1")
        .replace(SPIN, "");
    let mismatch = compare_program(&program).expect_err("a run that never captures must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Forks {
            expected: 1,
            actual: 0
        }
    );
}

/// The plain program logs the memory size, logs again while memory has its two pages, then
/// spins. With the chunk's page mirrored, the reference logs once, and the transformed run is
/// stopped and compared there.
#[test]
fn a_prefix_is_held_to_the_mirrored_reference() {
    let after = format!(
        "memory.size call $log
      memory.size i32.const 2 i32.eq if i32.const 2 call $log end {SPIN}"
    );
    let engine = engine();
    let built = build(&da(1, "", &after, &after, 64), Levers::default());
    let expected = reference(&engine, &built.plain);
    assert_eq!(expected.logs, ["i32 2", "i32 2"]);
    let comparison = compare(&engine, &built.plain, &built.instrumented, &expected);
    assert_eq!(comparison.ok(), Some(Comparison::Prefix));
}

/// A frame that captures again each time it resumes never finishes. The reference called
/// `suspend` once, so the run that hits the fork limit is a mismatch.
#[test]
fn oracle_flags_a_rewind_that_never_completes() {
    let recapture = "i32.const 1024 i32.const 65536 call $__wafflify_leaf local.set $t
      global.get $__wafflify_mode
      if
        i32.const 0 i32.const 4 call $__wafflify_save_0
        i64.const 0 return
      end";
    let mismatch = compare_da("", "", recapture, abi::STATIC_ARENA_BYTES)
        .expect_err("a frame that recaptures on every resume must not match");
    assert_eq!(
        mismatch.reason,
        Reason::Forks {
            expected: 1,
            actual: oracle::MAX_FORKS
        }
    );
}

/// `$da` traps on REWIND before it reaches the leaf, where the plain `$da` traps after the
/// fork with the same code in the same function. The run ends in REWIND, which only the pass can
/// cause.
#[test]
fn oracle_flags_a_trap_mid_rewind() {
    let engine = engine();
    let da = r#"
    (func $da (result i64) (local $t i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if unreachable end
      i32.const 1024 i32.const 65536 call $__wafflify_leaf local.set $t
      global.get $__wafflify_mode
      if
        i32.const 0 i32.const 4 call $__wafflify_save_0
        i64.const 0 return
      end
      unreachable)"#;
    let built = build(&traps_after_fork(da), Levers::default());
    let expected = reference(&engine, &built.plain);
    let mismatch = compare(&engine, &built.plain, &built.instrumented, &expected)
        .expect_err("a trap mid-rewind must not match a trap after the fork");
    assert_eq!(mismatch.actual.end, expected.end);
    assert_eq!(
        mismatch.reason,
        Reason::Unfinished {
            mode: Mode::Rewind.value()
        }
    );
}

/// A reference that forks more than the limit allows can't be compared to the end, but the
/// transformed run's logs must still agree with it as far as the run got.
#[test]
fn a_program_that_forks_past_the_limit_is_compared_by_prefix() {
    let engine = engine();
    let calls = oracle::MAX_FORKS as usize + 6;
    let faithful = build(
        &da(calls, "", "", "", abi::STATIC_ARENA_BYTES),
        Levers::default(),
    );
    let expected = reference(&engine, &faithful.plain);
    assert_eq!(expected.suspends, calls as u32);
    let comparison = compare(&engine, &faithful.plain, &faithful.instrumented, &expected);
    assert_eq!(comparison.ok(), Some(Comparison::Prefix));

    let six = build(
        &da(calls, "", "", "i64.const 6 return", abi::STATIC_ARENA_BYTES),
        Levers::default(),
    );
    let mismatch = compare(&engine, &six.plain, &six.instrumented, &expected)
        .expect_err("a different value before the limit must not match");
    assert_eq!(mismatch.reason, Reason::Prefix);
}

/// Plain `$even` and `$odd` recurse into each other down to the intrinsic.
const CHAIN: &str = r#"
    (func $even (param $n i32) (result i64)
      (if (result i64) (i32.eqz (local.get $n))
        (then (i64.extend_i32_u (call $suspend (i32.const 1024) (i32.const 65536))))
        (else (i64.add (call $odd (i32.sub (local.get $n) (i32.const 1)))
          (i64.extend_i32_u (local.get $n))))))
    (func $odd (param $n i32) (result i64)
      (if (result i64) (i32.eqz (local.get $n))
        (then (i64.extend_i32_u (call $suspend (i32.const 1024) (i32.const 65536))))
        (else (i64.add (i64.mul (call $even (i32.sub (local.get $n) (i32.const 1))) (i64.const 3))
          (i64.extend_i32_u (local.get $n))))))"#;

/// One chain function (function ID `id`) with a `bytes`-byte record pushed and popped through
/// `$__wafflify_push` and `$__wafflify_pop` directly. It saves `$n` at both ends of the payload,
/// and a pop traps unless the two copies agree, so a record split or overwritten across chunks
/// shows up. As in `$deep`, the `if` routes a rewind by the restored `$n`.
fn chain_function(name: &str, id: u32, bytes: u32, callee: &str, combine: &str) -> String {
    let last = bytes - abi::record::TRAILER_BYTES - 4;
    let push = |site: u32| {
        format!(
            "i32.const {site} i32.const {id} i32.const {bytes} call $__wafflify_push local.tee $p
        if
          local.get $p local.get $n i32.store
          local.get $p local.get $n i32.store offset={last}
        end
        i64.const 0 return"
        )
    };
    let (leaf, call) = (push(0), push(1));
    format!(
        r#"
    (func ${name} (param $n i32) (result i64) (local $p i32) (local $t i32) (local $r i64)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const {id} i32.const {bytes} call $__wafflify_pop local.tee $p
        i32.load local.tee $n
        local.get $p i32.load offset={last}
        i32.ne
        if unreachable end
      end
      local.get $n i32.eqz
      if (result i64)
        i32.const 1024 i32.const 65536 call $__wafflify_leaf local.set $t
        global.get $__wafflify_mode
        if
        {leaf}
        end
        local.get $t i64.extend_i32_u
      else
        local.get $n i32.const 1 i32.sub call ${callee} local.set $r
        global.get $__wafflify_mode
        if
        {call}
        end
        local.get $r {combine} local.get $n i64.extend_i32_u i64.add
      end)"#
    )
}

/// `$start` forks once per depth in `depths`, through `$even` and `$odd` frames whose records
/// take `even_bytes` and `odd_bytes`.
fn chain(even_bytes: u32, odd_bytes: u32, depths: &[u32], memory: &str) -> Program {
    let calls: Vec<String> = depths
        .iter()
        .map(|depth| format!("i32.const {depth} call $even"))
        .collect();
    let calls: Vec<&str> = calls.iter().map(String::as_str).collect();
    let (plain_start, start) = start(&calls, "");
    let even = chain_function("even", 1, even_bytes, "odd", "");
    let odd = chain_function("odd", 2, odd_bytes, "even", "i64.const 3 i64.mul");
    Program {
        prelude: format!(r#"(memory (export "memory") {memory})"#),
        plain: format!("{CHAIN}\n{plain_start}"),
        instrumented: format!("{even}\n{odd}\n{start}"),
        layouts: vec![vec![]],
        saved_globals: Vec::new(),
        raw_record_bytes: even_bytes.max(odd_bytes),
        host_suspend: false,
    }
}

/// The record sizes the chain tests use: frames of tens of kilobytes, so captures build chains
/// of two- and three-page chunks linked to grown chunks as well as to the first.
const CHAIN_RECORDS: [(u32, u32); 2] = [(20_000, 100_000), (140_000, 70_000)];

/// Captures that span several grown chunks round-trip on both paths.
#[test]
fn records_round_trip_across_chains_of_grown_chunks() {
    let engine = engine();
    let depths = [1, 6, 2, 9, 3, 1, 12, 4];
    for (even, odd) in CHAIN_RECORDS {
        let built = build(&chain(even, odd, &depths, "2"), Levers::default());
        let expected = reference(&engine, &built.plain);
        returned(&expected);
        let forks = compare(&engine, &built.plain, &built.instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{even}/{odd}: {mismatch:?}"));
        assert_eq!(
            forks,
            Comparison::Matched {
                forks: depths.len() as u32
            },
            "{even}/{odd}"
        );
        let pages = transformed(&engine, &built.instrumented, Resume::SameInstance).pages;
        assert!(pages.iter().max() > Some(&4), "{even}/{odd}: {pages:?}");
    }
}

/// After the deepest fork, the chunks it grew serve every shallower one, whatever order the
/// record sizes come in, so memory stays flat.
#[test]
fn spare_chunks_keep_memory_flat_across_forks_of_varied_depth() {
    let engine = engine();
    let depths = [9, 1, 2, 1, 2, 5, 3, 8, 1, 2, 7, 4, 6, 1, 9, 2];
    for (even, odd) in CHAIN_RECORDS
        .into_iter()
        .chain([(140_000, 20_000), (20_000, 140_000)])
    {
        let built = build(&chain(even, odd, &depths, "2"), Levers::default());
        let expected = reference(&engine, &built.plain);
        returned(&expected);
        compare(&engine, &built.plain, &built.instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{even}/{odd}: {mismatch:?}"));
        for resume in [Resume::SameInstance, Resume::FreshInstance] {
            let pages = transformed(&engine, &built.instrumented, resume).pages;
            assert_eq!(pages.len(), depths.len());
            assert!(
                pages.iter().all(|&size| size == pages[0]),
                "{even}/{odd} {resume:?}: {pages:?}"
            );
        }
    }
}

/// With a maximum of 9 pages, a deep enough capture runs out of memory partway through a chain.
/// The run ends exhausted on both paths, after logging what the reference logged up to there.
#[test]
fn a_chain_that_outgrows_the_maximum_ends_exhausted() {
    let engine = engine();
    let depths = [1, 2, 3, 30];
    for (even, odd) in CHAIN_RECORDS {
        let built = build(&chain(even, odd, &depths, "2 9"), Levers::default());
        let expected = reference(&engine, &built.plain);
        returned(&expected);
        for resume in [Resume::SameInstance, Resume::FreshInstance] {
            let outcome = transformed(&engine, &built.instrumented, resume);
            assert_eq!(outcome.end, End::Exhausted, "{even}/{odd} {resume:?}");
            assert!(outcome.forks > 0, "{even}/{odd} {resume:?}");
            assert!(outcome.pages.iter().all(|&size| size <= 9));
            assert!(
                expected.logs.starts_with(&outcome.logs),
                "{even}/{odd} {resume:?}"
            );
            assert_eq!(
                outcome.logs.len(),
                outcome.forks as usize,
                "{even}/{odd} {resume:?}"
            );
        }
    }
}

/// A push larger than the record size the chunks were sized for breaks the pass's own sizing,
/// and the growth helper traps rather than overrunning a chunk.
#[test]
fn growth_traps_on_a_record_above_the_chunk_size() {
    let engine = engine();
    let mut program = chain(140_000, 70_000, &[3], "2");
    program.raw_record_bytes = 70_000;
    let built = build(&program, Levers::default());
    let outcome = transformed(&engine, &built.instrumented, Resume::SameInstance);
    let End::Trapped(trap) = outcome.end else {
        panic!("{:?}", outcome.end);
    };
    assert_eq!(trap.function.as_deref(), Some("__wafflify_grow"));
}
