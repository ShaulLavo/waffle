//! Wafflify: admission, closure analysis and the fork continuation transform for guest
//! WebAssembly (ADR 009).
//!
//! This crate is the core shared by the native command-line tool and the `wasm32-unknown-unknown`
//! build. It has no `std`, no `unsafe`, and explicit limits on input size and analysis work, so
//! hostile input yields a named rejection or an error, never a panic or an unbounded run.
//!
//! The current entry point, [`analyze`], runs admission and the closure, and projects what the
//! fork transform will cost without transforming anything.

#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

pub mod abi;
pub mod admit;
mod analysis;
pub mod closure;
mod emit;
mod ir;
pub mod liveness;
mod module;
pub mod project;
pub mod runtime;
pub mod shape;
pub mod transform;
mod walk;

pub use analysis::{
    Analysis, AnalyzeError, AnalyzeOptions, ClosureRow, HotFunction, Leaf, Routing, SavedSets,
    analyze,
};
pub use module::MAX_INPUT_BYTES;
pub use runtime::Levers;
pub use transform::{
    MAX_RECORD_BYTES, TransformError, TransformOptions, TransformStats, Transformed, transform,
};
