//! Interrupt instrumentation (S4 §8): the crate's port of the TypeScript interrupt rewriter
//! (`packages/waffle/interrupt/rewriter-internal.ts`) at [`REWRITER_REVISION`].
//!
//! Every defined-function entry and loop header consumes one tick of a module-wide countdown.
//! The host's `runtime_proc.__waffle_fatal` is called only when the countdown reaches zero, and
//! the countdown is reset before that call, so a synchronous reentry is safe. A nonzero host
//! result traps. The supervised profile replaces each `memory.atomic.wait` with a call to a
//! wrapper around a tracked host wait. A start function is wrapped so a fatal check runs first.
//!
//! The pass splices: it copies the input's bytes and inserts or re-encodes only what it must, so
//! its output is byte-identical to the TypeScript rewriter's on every module both accept. A
//! differential test holds the two to that. Custom sections are dropped, as there, except the
//! branch hints a caller hands in ([`FunctionHints`], from the fork transform), which the pass
//! moves to their instructions' new offsets. Linking metadata is refused, so an object file or a
//! shared library is never turned into an executable module.

mod code;
mod sections;
pub mod signatures;
mod types;

use crate::MAX_INPUT_BYTES;
use crate::functions::FunctionMap;
use crate::hints::FunctionHints;
use alloc::string::String;
use alloc::vec::Vec;
use wasmparser::{BinaryReaderError, Validator, WasmFeatures};

/// The TypeScript rewriter revision this pass is equivalent to. A behavior change on either side
/// is a new revision on both.
pub const REWRITER_REVISION: u32 = 34;

/// The production countdown interval.
pub const INTERVAL: u32 = 4096;

/// The largest interval: the countdown is an i32.
pub const MAX_INTERVAL: u32 = i32::MAX as u32;

/// Import module of the host checks.
pub const HOST_MODULE: &str = "runtime_proc";
/// `runtime_proc.__waffle_fatal() -> i32`: the checkpoint's host call; nonzero traps.
pub const FATAL_IMPORT: &str = "__waffle_fatal";
/// The supervised profile's tracked waits, with `memory.atomic.wait32`/`64`'s operands and the
/// memory offset as a fourth parameter.
pub const WAIT32_IMPORT: &str = "__waffle_wait32";
pub const WAIT64_IMPORT: &str = "__waffle_wait64";

/// What the pass accepts: the TypeScript rewriter's fail-closed list. MVP, mutable globals,
/// sign extension, saturating conversions, bulk memory, multi-value, untyped reference types,
/// SIMD128, threads, tail calls and exceptions in the new format.
pub const FEATURES: WasmFeatures = WasmFeatures::WASM2
    .union(WasmFeatures::THREADS)
    .union(WasmFeatures::TAIL_CALL)
    .union(WasmFeatures::EXCEPTIONS);

/// Which guests the instrumentation is for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum Profile {
    /// Ordinary guests: `memory.atomic.wait` is refused.
    #[default]
    Ordinary,
    /// Supervised threads: one imported shared `env.memory` with a maximum, and every
    /// `memory.atomic.wait` becomes a tracked host wait.
    Supervised,
}

impl Profile {
    pub const ALL: [Profile; 2] = [Profile::Ordinary, Profile::Supervised];

    /// The name the TypeScript `InterruptProfile` uses.
    pub fn name(self) -> &'static str {
        match self {
            Profile::Ordinary => "ordinary",
            Profile::Supervised => "supervised-thread",
        }
    }

    pub fn from_name(name: &str) -> Option<Profile> {
        Profile::ALL
            .into_iter()
            .find(|profile| profile.name() == name)
    }

    /// Imports the pass appends: the fatal check, and the two waits when supervised.
    fn added_imports(self) -> u32 {
        match self {
            Profile::Ordinary => 1,
            Profile::Supervised => 3,
        }
    }
}

/// When a defined function's entry checks in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Policy {
    /// On the countdown, like loop headers.
    #[default]
    Countdown,
    /// On every entry, unconditionally: a benchmark baseline. Loop headers keep the countdown.
    Entry,
}

impl Policy {
    pub const ALL: [Policy; 2] = [Policy::Countdown, Policy::Entry];

    /// The name the TypeScript rewriter's `policy` option uses.
    pub fn name(self) -> &'static str {
        match self {
            Policy::Countdown => "countdown",
            Policy::Entry => "entry",
        }
    }

    pub fn from_name(name: &str) -> Option<Policy> {
        Policy::ALL.into_iter().find(|policy| policy.name() == name)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InterruptOptions {
    pub profile: Profile,
    /// The countdown's reset value, 1 to [`MAX_INTERVAL`].
    pub interval: u32,
    pub policy: Policy,
}

impl Default for InterruptOptions {
    fn default() -> Self {
        InterruptOptions {
            profile: Profile::Ordinary,
            interval: INTERVAL,
            policy: Policy::Countdown,
        }
    }
}

/// Why the pass refused a module, worded as the TypeScript rewriter words it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterruptError {
    pub reason: String,
}

impl InterruptError {
    pub(crate) fn new(reason: impl Into<String>) -> InterruptError {
        InterruptError {
            reason: reason.into(),
        }
    }
}

impl From<BinaryReaderError> for InterruptError {
    fn from(error: BinaryReaderError) -> Self {
        InterruptError::new(alloc::format!(
            "{} at offset {:#x}",
            error.message(),
            error.offset()
        ))
    }
}

impl core::fmt::Display for InterruptError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "Cannot instrument WebAssembly: {}", self.reason)
    }
}

/// What the pass did, for reports.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InterruptStats {
    pub input_bytes: usize,
    pub output_bytes: usize,
    /// Defined functions, each with an entry checkpoint.
    pub functions: u32,
    /// Loop headers, each with a countdown checkpoint.
    pub loops: u32,
    /// Bytes of one checkpoint.
    pub checkpoint_bytes: u32,
    /// `memory.atomic.wait` instructions routed to the supervised wrappers.
    pub waits: u32,
    /// Branch hints carried to the output.
    pub branch_hints: u32,
}

#[derive(Debug)]
pub struct Instrumented {
    pub bytes: Vec<u8>,
    pub stats: InterruptStats,
    /// The input's defined functions, moved past the added imports.
    pub functions: FunctionMap,
}

/// The module [`instrument`] would write, without validating it, for measuring what the pass
/// adds to each body. It is never shipped, so a body it grows past the engines' function size
/// limit is no error here: the fork transform cuts such a body before the real pass runs.
pub(crate) fn unvalidated(
    bytes: &[u8],
    options: &InterruptOptions,
) -> Result<Vec<u8>, InterruptError> {
    check_input(bytes, options)?;
    Ok(sections::rewrite(bytes, options, &[])?.0)
}

/// Refuses options and input [`instrument`] can't take.
fn check_input(bytes: &[u8], options: &InterruptOptions) -> Result<(), InterruptError> {
    if options.interval == 0 || options.interval > MAX_INTERVAL {
        return Err(InterruptError::new("interval must be a positive i32"));
    }
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(InterruptError::new(alloc::format!(
            "input of {} bytes exceeds the {MAX_INPUT_BYTES}-byte limit",
            bytes.len()
        )));
    }
    validate(bytes).map_err(|reason| {
        InterruptError::new(alloc::format!(
            "original module is not valid WebAssembly: {reason}"
        ))
    })
}

/// Instruments one module. `hints` are branch hints on the input's defined functions, by input
/// function index, sorted by function and then offset; each must name an `if` or `br_if`.
pub fn instrument(
    bytes: &[u8],
    options: &InterruptOptions,
    hints: &[FunctionHints],
) -> Result<Instrumented, InterruptError> {
    check_input(bytes, options)?;
    let (output, mut stats, functions) = sections::rewrite(bytes, options, hints)?;
    validate(&output).map_err(|reason| {
        InterruptError::new(alloc::format!(
            "rewritten module failed validation: {reason}"
        ))
    })?;
    stats.input_bytes = bytes.len();
    stats.output_bytes = output.len();
    Ok(Instrumented {
        bytes: output,
        stats,
        functions,
    })
}

fn validate(bytes: &[u8]) -> Result<(), BinaryReaderError> {
    Validator::new_with_features(FEATURES)
        .validate_all(bytes)
        .map(|_| ())
}
