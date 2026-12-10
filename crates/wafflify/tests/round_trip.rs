//! The round-trip oracle and the generated runtime, on hand-instrumented programs.
//!
//! Every program captures and rewinds on the same instance and on a fresh one, under both
//! encodings of the record helpers. Broken instrumentation must be flagged: a frame that skips
//! a live local differs on both paths, and a root that skips a global differs only on the fresh
//! instance.

mod fixtures;
mod oracle;

use fixtures::{ARENA, Built, Program, build, start};
use oracle::{End, Outcome, Resume, compare, engine, reference, transformed};
use wafflify::abi::{self, Mode};
use wafflify::runtime::{self, Levers};
use wasmparser::ValType::{I32, I64};
use wasmtime::{Module, Store};

/// The fixtures call the layout helpers; the levers below only switch the record helpers.
const LAYOUT_HELPERS: Levers = Levers {
    layout_helpers: true,
    record_helpers: false,
    site_saves: true,
};

const BOTH_ENCODINGS: [Levers; 2] = [
    Levers {
        record_helpers: true,
        ..LAYOUT_HELPERS
    },
    Levers {
        record_helpers: false,
        ..LAYOUT_HELPERS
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
        i32.const 2 call $restore_2 drop local.set $x
      end
      local.get $x
      i32.const 1024 {length} call $__wafflify_leaf local.set $r
      global.get $__wafflify_mode
      if
        i32.const 0 local.get $x i32.const 2 call $save_2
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
        i32.const 1 call $restore_1 drop local.set $y local.set $n
      else
        local.get $n i32.wrap_i64 local.set $y
        global.get $g i32.const 1 i32.add global.set $g
      end
      local.get $n
      local.get $y call $c local.set $r
      global.get $__wafflify_mode
      if
        i32.const 0 local.get $n local.get $y i32.const 1 call $save_1
        i64.const 0 return
      end
      local.get $r i64.extend_i32_u i64.add
      local.get $y i64.extend_i32_u i64.add)"#;

/// `$b` with an empty record: on REWIND it skips the prefix that sets `$y`, so `$y` is 0.
const B_SKIPS_A_LOCAL: &str = r#"
    (func $b (param $n i64) (result i64) (local $y i32) (local $r i32)
      global.get $__wafflify_mode i32.const 2 i32.eq
      if
        i32.const 1 call $restore_0 drop
      else
        local.get $n i32.wrap_i64 local.set $y
        global.get $g i32.const 1 i32.add global.set $g
      end
      local.get $n
      local.get $y call $c local.set $r
      global.get $__wafflify_mode
      if
        i32.const 0 i32.const 1 call $save_0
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
        i32.const 3 call $restore_2 drop local.set $n
      end
      local.get $n i32.eqz
      if (result i64)
        i32.const 1024 i32.const 64 call $__wafflify_leaf local.set $t
        global.get $__wafflify_mode
        if
          i32.const 0 local.get $n i32.const 3 call $save_2
          i64.const 0 return
        end
        local.get $t i64.extend_i32_u
      else
        local.get $n i32.const 1 i32.sub call $deep local.set $r
        global.get $__wafflify_mode
        if
          i32.const 1 local.get $n i32.const 3 call $save_2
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
            r#"(memory (export "memory") 2) (global $g (mut i32) (i32.const 0))"#,
        ),
        plain: format!("{THREE_FRAMES}\n{plain_start}"),
        instrumented: format!("{}\n{b}\n{start}", c_instrumented(length)),
        layouts: layouts(),
        saved_globals,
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
    }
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
        let forks = compare(&engine, &instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{levers:?}: {mismatch:?}"));
        assert_eq!(forks, Some(2), "{levers:?}");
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
        let forks = compare(&engine, &built.instrumented, &expected)
            .unwrap_or_else(|mismatch| panic!("{levers:?}: {mismatch:?}"));
        assert_eq!(forks, Some(3), "{levers:?}");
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
    let mismatch = compare(&engine, &built.instrumented, &expected)
        .expect_err("a frame that skips a live local must not match");
    assert_eq!(mismatch.resume, Resume::SameInstance);
    assert_eq!(mismatch.actual.0[0], "i64 81", "$y came back as 0");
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
    let mismatch = compare(&engine, &built.instrumented, &expected)
        .expect_err("a root that skips a global must not match on a fresh instance");
    assert_eq!(mismatch.resume, Resume::FreshInstance);
    assert_eq!(mismatch.actual.0[1], "i32 0", "$g came back as 0");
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
    let module = Module::new(&engine, &built.instrumented).expect("module");
    let mut store = Store::new(&engine, oracle::Host::default());
    store.set_fuel(oracle::FUEL).expect("fuel");
    let instance = oracle::linker(&engine)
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
    assert_eq!((outcome.end, outcome.forks), (End::Trapped, 0));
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
    assert_eq!((outcome.end, outcome.forks), (End::Trapped, 1));
    assert_eq!(outcome.logs, ["i64 121", "i32 1"]);
}
