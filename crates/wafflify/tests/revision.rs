//! [`wafflify::REVISION`] names the output of `process`. A prepared program's receipt records
//! it, and the runtime refuses a receipt from another revision (S4 §8.4), so any change to what
//! `process` writes for some input must come with a new revision. This test holds the revision
//! to a digest of `process`'s output and index map on a fixed set of modules: a change that moves
//! the digest fails here until the revision is bumped and the new digest recorded.

mod common;

use wafflify::interrupt::{InterruptOptions, Profile};
use wafflify::{ProcessOptions, TransformOptions, process};

/// The revision and the digest its output has. Bump both together.
const PINNED: (u32, u64) = (5, 0xe7dc_b785_e6c0_bd33);

fn modules() -> Vec<(Profile, TransformOptions, String)> {
    let fork = format!(
        r#"(module {}
            (type $t (func (result i32)))
            (table 2 funcref)
            (elem (i32.const 0) func $work $other)
            (memory (export "memory") 1)
            (global $g (mut i32) (i32.const 3))
            (func $work (result i32)
              (local i32 i64)
              (loop $l
                (br_if $l (i32.lt_u (local.tee 0 (i32.add (local.get 0) (i32.const 1))) (i32.const 3))))
              (if (result i32) (call $suspend (i32.const 1024) (i32.const 65536))
                (then (global.get $g))
                (else (i32.add (local.get 0) (i32.wrap_i64 (local.get 1))))))
            (func $other (result i32) (call_indirect (type $t) (i32.const 0)))
            (func $plain (result i32) (i32.const 9))
            (func $two (result i32) (local i32)
              (local.set 0 (call $suspend (i32.const 1024) (i32.const 65536)))
              (i32.add (local.get 0) (call $suspend (i32.const 1024) (i32.const 65536))))
            (func (export "_start") (drop (call $other)) (drop (call $plain)) (drop (call $two))))"#,
        common::SUSPEND
    );
    let plain = r#"(module
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (memory (export "memory") 1)
        (table 2 funcref)
        (elem (i32.const 0) func $a $b)
        (func $s)
        (start $s)
        (func $a (export "_start")
          (local i32)
          (loop $l (local.set 0 (i32.add (local.get 0) (i32.const 1)))
            (br_if $l (i32.lt_u (local.get 0) (i32.const 10))))
          (call $b) (drop (ref.func $b)) (call $exit (i32.const 0)))
        (func $b (block (loop (br 1)))))"#;
    let supervised = r#"(module
        (import "env" "memory" (memory 1 2 shared))
        (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
        (func (export "wait") (param i32) (result i32)
          (memory.atomic.wait32 offset=8 (local.get 0) (i32.const 0) (i64.const -1))))"#;
    let whole = TransformOptions::default();
    vec![
        (Profile::Ordinary, whole, fork),
        (Profile::Ordinary, whole, String::from(plain)),
        (Profile::Supervised, whole, String::from(supervised)),
        (Profile::Ordinary, wide_limits(), wide_frame()),
        (Profile::Ordinary, whole, branching_frame()),
    ]
}

/// A split and outline limit low enough that `wide_frame`'s region stubs alone are over it, so
/// the outliner groups them.
const WIDE_LIMIT: u32 = 8_000;

fn wide_limits() -> TransformOptions {
    TransformOptions {
        split_copies_above: WIDE_LIMIT,
        outline_above: WIDE_LIMIT,
        ..TransformOptions::default()
    }
}

/// A fork program whose `$work` function has 100 locals and a flat body of 12,000 statements.
fn wide_frame() -> String {
    let declared = "(local i32) ".repeat(100);
    let statements: String = (0..12_000)
        .map(|n| format!("(local.set 1 (i32.add (local.get 1) (i32.const {n})))\n"))
        .collect();
    format!(
        r#"(module {}
            (memory (export "memory") 1)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) {declared} (drop (call $fork)) {statements} (local.get 1))
            (func (export "_start") (drop (call $work))))"#,
        common::SUSPEND
    )
}

/// Each region can exit to any of 30 blocks. Every exit returns the whole frame.
fn branching_frame() -> String {
    use std::fmt::Write;

    const BLOCKS: usize = 30;
    const STATEMENTS: u32 = 60_000;
    let labels: String = (0..BLOCKS).map(|block| format!(" $b{block}")).collect();
    let switch = format!(
        "(if (i32.lt_s (local.get $acc) (i32.const -100)) (then (br_table{labels} (local.get $acc))))"
    );
    let mut body: String = (0..BLOCKS)
        .map(|block| format!("(block $b{block} "))
        .collect();
    for n in 0..STATEMENTS {
        if n % 50 == 0 {
            body.push_str(&switch);
        }
        if n == STATEMENTS / 2 {
            body.push_str("(local.set $acc (i32.add (local.get $acc) (call $fork)))");
        }
        write!(
            body,
            "(local.set $acc (i32.add (local.get $acc) (i32.const {n})))"
        )
        .unwrap();
    }
    let declared = "(local i32) ".repeat(978);
    let end = ")".repeat(BLOCKS);
    format!(
        r#"(module {}
            (import "env" "log" (func $log (param i32)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $work (result i32) (local $acc i32) {declared}
              {body}{end} (local.get $acc))
            (func (export "_start") (call $log (call $work))))"#,
        common::SUSPEND
    )
}

#[test]
fn failed_outlines_do_not_multiply_cutoff_breaches() {
    let input = common::module(&branching_frame());
    let processed = process(&input, &ProcessOptions::default()).unwrap();
    let fork = processed.fork.unwrap();
    assert_eq!(processed.cutoff_breaches, 1, "only the resume body");
    assert_eq!(fork.input_bodies_over_cutoff, 1);
    assert_eq!(fork.normal_bodies_over_cutoff, 1);
    assert_eq!(fork.rewind_bodies_over_cutoff, 1);
    assert_eq!(processed.functions_over_target, 1);
}

/// FNV-1a, 64 bits: a stable digest, not a security check.
fn fnv(digest: &mut u64, bytes: &[u8]) {
    for byte in bytes {
        *digest ^= u64::from(*byte);
        *digest = digest.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

#[test]
fn the_revision_names_the_output() {
    let mut digest = 0xcbf2_9ce4_8422_2325;
    let mut compact = 0;
    for (profile, transform, wat) in modules() {
        let options = ProcessOptions {
            transform,
            interrupt: InterruptOptions {
                profile,
                ..InterruptOptions::default()
            },
        };
        let processed = process(&common::module(&wat), &options).unwrap();
        assert_eq!(processed.fork.is_some(), wat.contains(common::SUSPEND));
        if let Some(fork) = &processed.fork {
            compact += fork.compact_functions;
        }
        assert_eq!(
            processed.interrupt.waits,
            u32::from(profile == Profile::Supervised)
        );
        fnv(&mut digest, &(processed.bytes.len() as u64).to_le_bytes());
        fnv(&mut digest, &processed.bytes);
        for run in processed.functions.runs() {
            for value in [run.output, run.source, run.count] {
                fnv(&mut digest, &value.to_le_bytes());
            }
        }
    }
    assert!(compact > 0, "the digest covers the compact form");
    assert_eq!(
        (wafflify::REVISION, digest),
        PINNED,
        "process's output changed: bump wafflify::REVISION and record the new digest beside it"
    );
}
