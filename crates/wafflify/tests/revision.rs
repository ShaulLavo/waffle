//! [`wafflify::REVISION`] names the output of `process`. A prepared program's receipt records
//! it, and the runtime refuses a receipt from another revision (S4 §8.4), so any change to what
//! `process` writes for some input must come with a new revision. This test holds the revision
//! to a digest of `process`'s output and index map on a fixed set of modules: a change that moves
//! the digest fails here until the revision is bumped and the new digest recorded.

mod common;

use wafflify::interrupt::{InterruptOptions, Profile};
use wafflify::{ProcessOptions, process};

/// The revision and the digest its output has. Bump both together.
const PINNED: (u32, u64) = (2, 0x7231_a5ed_f526_ff55);

fn modules() -> Vec<(Profile, String)> {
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
    vec![
        (Profile::Ordinary, fork),
        (Profile::Ordinary, String::from(plain)),
        (Profile::Supervised, String::from(supervised)),
    ]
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
    for (profile, wat) in modules() {
        let options = ProcessOptions {
            interrupt: InterruptOptions {
                profile,
                ..InterruptOptions::default()
            },
            ..ProcessOptions::default()
        };
        let processed = process(&common::module(&wat), &options).unwrap();
        assert_eq!(processed.fork.is_some(), wat.contains(common::SUSPEND));
        if let Some(fork) = &processed.fork {
            assert!(
                fork.compact_functions > 0,
                "the digest covers the compact form"
            );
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
    assert_eq!(
        (wafflify::REVISION, digest),
        PINNED,
        "process's output changed: bump wafflify::REVISION and record the new digest beside it"
    );
}
