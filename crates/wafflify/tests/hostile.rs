//! Hostile input: truncated and mutated bytes of a valid module yield a result or an error,
//! never a panic, and deeply nested constructs don't overflow the stack.

mod common;

use common::{PASS_ROOT, SUSPEND};
use wafflify::{AnalyzeOptions, TransformOptions, analyze, transform};

/// One closure with every construct the walk reads: tables, indirect calls, block types,
/// `try_table` catches, loops, `if`s and globals.
fn seed() -> Vec<u8> {
    common::module(&format!(
        "(module {SUSPEND}
           (type $v (func))
           (type $pair (func (param i32) (result i32 i32)))
           (tag $e (param i32))
           (memory 1)
           (global $g funcref (ref.func $leafward))
           (global $counter (mut i32) (i32.const 0))
           (table 2 funcref (ref.func $leafward))
           (elem (table 0) (i32.const 1) funcref (global.get $g))
           (func $leafward (drop (call $suspend (i32.const 0) (i32.const 0))))
           (func $f (param i32) (result i32) (local i64 v128)
             (block $out
               (loop $again
                 (block $c1
                   (block $c0
                     (br_table $c0 $c1 $out (local.get 0)))
                   (call_indirect (type $v) (i32.const 0)))
                 (if (local.get 0)
                   (then (call $leafward))
                   (else (global.set $counter (i32.const 1))))
                 (drop (block (result exnref)
                   (try_table (catch_all_ref 0) (call $leafward) (throw $e (i32.const 1)))
                   unreachable))
                 (br_if $again (local.tee 0 (i32.sub (local.get 0) (i32.const 1))))))
             (local.get 0)
             (i32.const 9)
             (block (type $pair) (drop) (i32.const 3) (i32.const 4))
             i32.add
             i32.add)
           (func (export \"_start\")))"
    ))
}

fn options() -> AnalyzeOptions {
    AnalyzeOptions::input(None)
}

#[test]
fn seed_is_valid() {
    let analysis = analyze(&seed(), &options()).expect("the seed module is valid");
    assert!(analysis.rejections.is_empty(), "{:?}", analysis.rejections);
    assert_eq!(analysis.canonical.functions, 2, "leafward and f");
}

#[test]
fn truncated_modules_do_not_panic() {
    let bytes = seed();
    for length in 0..bytes.len() {
        let _ = analyze(&bytes[..length], &options());
    }
}

#[test]
fn mutated_modules_do_not_panic() {
    let bytes = seed();
    let mut mutated = bytes.clone();
    for position in 0..bytes.len() {
        for value in [0x00, 0x01, 0x7f, 0x80, 0xff, bytes[position] ^ 0x01] {
            mutated[position] = value;
            let _ = analyze(&mutated, &options());
        }
        mutated[position] = bytes[position];
    }
}

/// Several mutations at once, from a fixed xorshift sequence so a failure reproduces.
#[test]
fn multiply_mutated_modules_do_not_panic() {
    let bytes = seed();
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    for _ in 0..20_000 {
        let mut mutated = bytes.clone();
        for _ in 0..1 + next() % 4 {
            let position = (next() % bytes.len() as u64) as usize;
            mutated[position] = next() as u8;
        }
        let _ = analyze(&mutated, &options());
    }
}

/// A site under 40,000 nested blocks: a 120 KB body, over the outline threshold, whose region
/// search would descend once per block.
#[test]
fn deeply_nested_blocks_do_not_overflow() {
    const DEPTH: usize = 40_000;
    let wat = format!(
        "(module {SUSPEND}
           (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
           (func (export \"work\") {}(drop (call $fork)){})
           {PASS_ROOT})",
        "block ".repeat(DEPTH),
        " end".repeat(DEPTH),
    );
    let output = transform(&common::module(&wat), &TransformOptions::default());
    assert!(output.is_ok(), "{:?}", output.err());
}
