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
        ..AnalyzeOptions::input(None, None)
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
