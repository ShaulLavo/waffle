//! WAT fixtures for the integration tests.

#![allow(dead_code)]

use wafflify::admit::Side;
use wafflify::{Analysis, AnalyzeOptions, analyze};

/// The intrinsic import every closure fixture calls.
pub const SUSPEND: &str =
    r#"(import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))"#;

/// What the pass needs from a module that imports the intrinsic: a memory for the arena and a
/// defined `_start` to wrap. Fixtures add it last, so it shifts no function index they name.
pub const PASS_ROOT: &str = r#"(memory 1) (func (export "_start"))"#;

pub fn module(wat: &str) -> Vec<u8> {
    wat::parse_str(wat).unwrap_or_else(|error| panic!("fixture does not parse: {error}\n{wat}"))
}

pub fn analyze_side(wat: &str, side: Side) -> Analysis {
    let options = AnalyzeOptions {
        side,
        ..AnalyzeOptions::input(None)
    };
    analyze(&module(wat), &options).unwrap_or_else(|error| panic!("analysis failed: {error}"))
}

pub fn analyze_input(wat: &str) -> Analysis {
    analyze_side(wat, Side::Input)
}

/// The rule names a module is rejected for, in order.
pub fn rules(wat: &str) -> Vec<&'static str> {
    analyze_input(wat)
        .rejections
        .iter()
        .map(|rejection| rejection.rule.name())
        .collect()
}

/// A program: the suspend import, three log imports, an exported memory, `$fork` over a 64 KiB
/// arena at 1024, and `$fork_small` over a 256-byte arena that has to grow.
pub fn program(body: &str) -> Vec<u8> {
    module(&format!(
        r#"(module
            {SUSPEND}
            (import "env" "log" (func $log (param i32)))
            (import "env" "log64" (func $log64 (param i64)))
            (import "env" "logf64" (func $logf64 (param f64)))
            (memory (export "memory") 3)
            (func $fork (result i32) (call $suspend (i32.const 1024) (i32.const 65536)))
            (func $fork_small (result i32) (call $suspend (i32.const 1024) (i32.const 256)))
            {body})"#
    ))
}

/// The operators of defined function `index` (counting imports), each as its `Debug` text.
pub fn operators(wasm: &[u8], index: u32) -> Vec<String> {
    use wasmparser::{Payload, TypeRef};
    let mut imported = 0;
    let mut defined = 0;
    for payload in wasmparser::Parser::new(0).parse_all(wasm) {
        match payload.expect("parse") {
            Payload::ImportSection(reader) => {
                let functions = reader.into_imports().filter(|import| {
                    matches!(import.as_ref().expect("import").ty, TypeRef::Func(_))
                });
                imported += functions.count() as u32;
            }
            Payload::CodeSectionEntry(body) => {
                if imported + defined == index {
                    let reader = body.get_operators_reader().expect("operators");
                    return reader
                        .into_iter()
                        .map(|operator| format!("{:?}", operator.expect("operator")))
                        .collect();
                }
                defined += 1;
            }
            _ => {}
        }
    }
    panic!("no function {index}");
}
