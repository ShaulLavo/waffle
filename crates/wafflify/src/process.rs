//! The one entry point for a guest module (S4 §4.1): admission, the fork transform when the
//! module imports `wafflify.suspend`, then interrupt instrumentation.
//!
//! The fork transform encodes its module once. The interrupt pass then splices that encoding, as
//! it splices any module, and moves the fork pass's branch hints to their instructions' new
//! offsets, so the hints ship. It reads them from the transform's list, never from a custom
//! section, so the composition does not depend on how the transform shapes its code (§4.8).

use crate::abi;
use crate::functions::FunctionMap;
use crate::interrupt::{self, Instrumented, InterruptError, InterruptOptions, InterruptStats};
use crate::transform::{
    self, TransformError, TransformOptions, TransformStats, Transformed, over_cutoff,
};
use alloc::collections::BTreeMap;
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
    /// Fork transform passes it took for every body to meet its limit once instrumented
    /// ([`Transformed::targets`]); zero without the transform.
    pub sizing_passes: u32,
    /// Functions with a body still over its limit after the last pass; zero unless sizing ran
    /// out of passes.
    pub functions_over_target: u32,
}

/// Fork transform passes at most. The first sizes each function by an estimate of what
/// instrumentation adds; each later one gives the functions whose instrumented bodies still miss
/// their limits that much more room.
const MAX_SIZING_PASSES: u32 = 4;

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
    let Sized {
        transformed,
        instrumented,
        passes,
        over_target,
    } = sized(bytes, options)?;
    let mut interrupt = instrumented.stats;
    interrupt.input_bytes = bytes.len();
    Ok(Processed {
        sizing_passes: passes,
        functions_over_target: over_target,
        ..Processed::measured(
            &transformed.bytes,
            instrumented.bytes,
            Some(transformed.stats),
            interrupt,
            instrumented.functions.after(&transformed.functions),
        )
    })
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
            sizing_passes: 0,
            functions_over_target: 0,
        }
    }
}

/// The fork transform exactly as [`process`] runs it, for tests that compare against it.
#[doc(hidden)]
pub fn fork_transform(bytes: &[u8], options: &ProcessOptions) -> Result<Transformed, ProcessError> {
    Ok(sized(bytes, options)?.transformed)
}

/// The fork transform's last pass and its instrumented module.
struct Sized {
    transformed: Transformed,
    instrumented: Instrumented,
    passes: u32,
    over_target: u32,
}

/// Transforms and instruments until every body the transform sized meets its limit in the
/// instrumented module. Each function's limits are lowered by its allowance: first what
/// instrumentation adds to its input body. A function with a body over its limit once
/// instrumented then gets what instrumentation measurably added to that body. The transform sized
/// that body to its limit less the old allowance, so the measured growth exceeds it and the new
/// limit falls below the body that missed. The estimate is usually exact; it misses when the
/// transform's own globals, imports and calls change the width of an index instrumentation
/// writes. A body that lands exactly on its limit meets it.
fn sized(bytes: &[u8], options: &ProcessOptions) -> Result<Sized, ProcessError> {
    let mut allowance = growth(bytes, &options.interrupt)?;
    let mut passes = 0;
    loop {
        passes += 1;
        let transformed = transform::transform_before(bytes, &options.transform, &allowance)
            .map_err(ProcessError::Fork)?;
        let instrumented =
            interrupt::instrument(&transformed.bytes, &options.interrupt, &transformed.hints)
                .map_err(ProcessError::Interrupt)?;
        let over = overshoots(&transformed, &instrumented.bytes);
        if over.is_empty() || passes == MAX_SIZING_PASSES {
            let over_target = over.len() as u32;
            return Ok(Sized {
                transformed,
                instrumented,
                passes,
                over_target,
            });
        }
        for (position, growth) in over {
            let room = &mut allowance[position as usize];
            *room = (*room).max(growth);
        }
    }
}

/// Each input function with a body over its limit in the instrumented module, with the most
/// instrumentation added to such a body. A body already over its limit before instrumentation is
/// left out: the transform could not fit it, and more room would not help.
fn overshoots(transformed: &Transformed, instrumented: &[u8]) -> Vec<(u32, u32)> {
    let before = body_sizes(&transformed.bytes);
    let after = body_sizes(instrumented);
    let mut over = BTreeMap::<u32, u32>::new();
    for target in &transformed.targets {
        let limit = target.bytes as usize;
        let body = target.body as usize;
        if before[body] > limit || after[body] <= limit {
            continue;
        }
        let growth = over.entry(target.position).or_default();
        *growth = (*growth).max((after[body] - before[body]) as u32);
    }
    over.into_iter().collect()
}

/// The first estimate of each function's allowance, in input order: what instrumentation adds to
/// its input body. Each body the transform emits for a function walks the input body once and
/// adds no loop and no wait, so instrumentation adds about this much to any of them.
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
