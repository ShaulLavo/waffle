//! Wafflify: admission, closure analysis, the fork continuation transform and interrupt
//! instrumentation for guest WebAssembly (ADR 009).
//!
//! This crate is the core shared by the native command-line tool and the `wasm32-unknown-unknown`
//! build. It has no `std`, no `unsafe`, and explicit limits on input size and analysis work, so
//! hostile input yields a named rejection or an error, never a panic or an unbounded run.
//!
//! [`analyze`] runs admission and the closure without transforming anything; [`transform`] runs
//! the fork continuation transform; [`instrument`] adds interrupt checkpoints; [`process`] runs
//! the whole pipeline a guest goes through.

#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

pub mod abi;
pub mod admit;
mod analysis;
pub mod closure;
mod emit;
pub mod hints;
pub mod interrupt;
mod ir;
pub mod liveness;
mod module;
mod outline;
mod process;
pub mod runtime;
pub mod transform;

pub use analysis::{Analysis, AnalyzeError, AnalyzeOptions, ClosureRow, Leaf, Liveness, analyze};
pub use hints::FunctionHints;
pub use interrupt::{InterruptError, InterruptOptions, InterruptStats, instrument};
pub use module::MAX_INPUT_BYTES;
pub use process::{ProcessError, ProcessOptions, Processed, imports_suspend, process};
pub use runtime::{Levers, MAX_RECORD_BYTES};
pub use transform::{
    OPTIMIZING_TIER_MAX_BODY_BYTES, OUTLINE_ABOVE, SPLIT_COPIES_ABOVE, TransformError,
    TransformOptions, TransformStats, Transformed, transform,
};
