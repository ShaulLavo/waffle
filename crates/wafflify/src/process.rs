//! The one entry point for a guest module (S4 §4.1): admission, the fork transform when the
//! module imports `wafflify.suspend`, then interrupt instrumentation.
//!
//! The fork transform encodes its module once. The interrupt pass then splices that encoding, as
//! it splices any module, and moves the fork pass's branch hints to their instructions' new
//! offsets, so the hints ship. It reads them from the transform's list, never from a custom
//! section, so the composition does not depend on how the transform shapes its code (§4.8).

use crate::abi;
use crate::functions::FunctionMap;
use crate::interrupt::{self, InterruptError, InterruptOptions, InterruptStats};
use crate::transform::{
    self, TransformError, TransformOptions, TransformStats, Transformed, over_cutoff,
};
use alloc::vec::Vec;
use wasmparser::{Parser, Payload};

#[derive(Clone, Copy, Debug, Default)]
pub struct ProcessOptions {
    pub transform: TransformOptions,
    pub interrupt: InterruptOptions,
}

#[derive(Debug)]
pub enum ProcessError {
    /// The fork transform refused the module or failed.
    Fork(TransformError),
    /// The interrupt pass refused the module.
    Interrupt(InterruptError),
}

impl core::fmt::Display for ProcessError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            ProcessError::Fork(error) => write!(f, "fork transform: {error}"),
            ProcessError::Interrupt(error) => write!(f, "{error}"),
        }
    }
}

pub struct Processed {
    pub bytes: Vec<u8>,
    /// What the fork transform did, when the module imports the intrinsic.
    pub fork: Option<TransformStats>,
    pub interrupt: InterruptStats,
    /// Where each output function came from: the input's defined functions and their rewind
    /// copies.
    pub functions: FunctionMap,
    /// The output's largest function body, in encoded bytes.
    pub largest_body_bytes: usize,
    /// Bodies over the optimizing tier's cutoff
    /// ([`OPTIMIZING_TIER_MAX_BODY_BYTES`](crate::OPTIMIZING_TIER_MAX_BODY_BYTES)) that the
    /// transform's rules allow none to be: the fork transform's breaches, and every body that
    /// instrumentation pushes over the cutoff. Instrumentation keeps the bodies it reads in their
    /// order and adds its own functions (the wait wrappers and the start wrapper) after them, so
    /// each body it read keeps the verdict it had: a body already over the cutoff, such as a
    /// non-fork module's input body, stays allowed. The transform's exemption for functions with
    /// too many values to outline is not carried: such a body that instrumentation pushes over
    /// the cutoff counts as a breach.
    pub cutoff_breaches: u32,
}

/// Processes one module.
pub fn process(bytes: &[u8], options: &ProcessOptions) -> Result<Processed, ProcessError> {
    if !imports_suspend(bytes) {
        let instrumented = interrupt::instrument(bytes, &options.interrupt, &[])
            .map_err(ProcessError::Interrupt)?;
        return Ok(Processed::measured(
            bytes,
            instrumented.bytes,
            None,
            instrumented.stats,
            instrumented.functions,
        ));
    }
    let transformed = fork_transform(bytes, options)?;
    let instrumented =
        interrupt::instrument(&transformed.bytes, &options.interrupt, &transformed.hints)
            .map_err(ProcessError::Interrupt)?;
    let mut interrupt = instrumented.stats;
    interrupt.input_bytes = bytes.len();
    Ok(Processed::measured(
        &transformed.bytes,
        instrumented.bytes,
        Some(transformed.stats),
        interrupt,
        instrumented.functions.after(&transformed.functions),
    ))
}

impl Processed {
    /// Measures the output's bodies against the ones instrumentation read.
    fn measured(
        before: &[u8],
        bytes: Vec<u8>,
        fork: Option<TransformStats>,
        interrupt: InterruptStats,
        functions: FunctionMap,
    ) -> Processed {
        let before = body_sizes(before);
        let after = body_sizes(&bytes);
        let pushed_over = after
            .iter()
            .enumerate()
            .filter(|&(position, &size)| {
                over_cutoff(size) && !over_cutoff(before.get(position).copied().unwrap_or(0))
            })
            .count() as u32;
        let breaches = fork.as_ref().map_or(0, |stats| stats.cutoff_breaches);
        Processed {
            bytes,
            fork,
            interrupt,
            functions,
            largest_body_bytes: after.iter().copied().max().unwrap_or(0),
            cutoff_breaches: breaches + pushed_over,
        }
    }
}

/// The fork transform as [`process`] runs it on a module that imports the intrinsic: each
/// function's split, outline and compact capture limits leave room for what instrumentation adds
/// to its body, so they hold for the bodies the engine finally sees.
pub fn fork_transform(bytes: &[u8], options: &ProcessOptions) -> Result<Transformed, ProcessError> {
    let growth = growth(bytes, &options.interrupt)?;
    transform::transform_before(bytes, &options.transform, &growth).map_err(ProcessError::Fork)
}

/// What instrumentation adds to each defined function's body, in input order: its checkpoints,
/// and a byte for each call index whose shift crosses a LEB128 width. Each body the transform
/// emits for a function walks its input body once and adds no loop and no wait, so
/// instrumentation adds at most this to it, to within a byte for each call the transform adds
/// whose index crosses a width: the default limits' margin under the cutoff covers those.
fn growth(bytes: &[u8], options: &InterruptOptions) -> Result<Vec<u32>, ProcessError> {
    let instrumented =
        interrupt::instrument(bytes, options, &[]).map_err(ProcessError::Interrupt)?;
    let before = body_sizes(bytes);
    let after = body_sizes(&instrumented.bytes);
    Ok(before
        .iter()
        .zip(&after)
        .map(|(before, after)| after.saturating_sub(*before) as u32)
        .collect())
}

/// Every defined function's encoded body size, in code section order, of a module that
/// validated.
fn body_sizes(bytes: &[u8]) -> Vec<usize> {
    Parser::new(0)
        .parse_all(bytes)
        .filter_map(|payload| match payload {
            Ok(Payload::CodeSectionEntry(body)) => {
                let range = body.range();
                Some((range.end - range.start) as usize)
            }
            _ => None,
        })
        .collect()
}

/// Whether the module imports `wafflify.suspend`. A module that doesn't parse doesn't: the
/// interrupt pass names what is wrong with it.
pub fn imports_suspend(bytes: &[u8]) -> bool {
    for payload in Parser::new(0).parse_all(bytes) {
        let Ok(payload) = payload else {
            return false;
        };
        let Payload::ImportSection(reader) = payload else {
            continue;
        };
        return reader.into_imports().flatten().any(|import| {
            import.module == abi::INTRINSIC_MODULE && import.name == abi::SUSPEND_IMPORT
        });
    }
    false
}
