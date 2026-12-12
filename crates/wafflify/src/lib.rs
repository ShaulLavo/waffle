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

/// Revision of [`process`]'s output: its bytes and its index map. Any change that changes the
/// output for some input bumps it. A prepared program's receipt records it, and a program
/// prepared by another revision is prepared again from its source (S4 §8.4).
pub const REVISION: u32 = 5;

pub mod abi;
pub mod admit;
mod analysis;
pub mod closure;
mod emit;
pub mod functions;
pub mod hints;
pub mod interrupt;
mod ir;
pub mod liveness;
mod module;
mod outline;
mod process;
pub mod runtime;
#[cfg(test)]
mod threaded;
pub mod transform;

pub use analysis::{Analysis, AnalyzeError, AnalyzeOptions, ClosureRow, Leaf, Liveness, analyze};
pub use functions::FunctionMap;
pub use hints::FunctionHints;
pub use interrupt::{InterruptError, InterruptOptions, InterruptStats, instrument};
pub use module::MAX_INPUT_BYTES;
pub use process::{
    ProcessError, ProcessOptions, Processed, fork_transform, imports_suspend, process,
};
pub use runtime::{Levers, MAX_RECORD_BYTES};
pub use transform::{
    INLINING_MAX_BODY_BYTES, OPTIMIZING_TIER_MAX_BODY_BYTES, OUTLINE_ABOVE, SPLIT_COPIES_ABOVE,
    Target, TransformError, TransformOptions, TransformStats, Transformed, transform,
};
