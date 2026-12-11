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
    self, Fit, Growth, TransformError, TransformOptions, TransformStats, Transformed, over_cutoff,
};
use alloc::collections::{BTreeMap, BTreeSet};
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
    /// Input functions with a body the transform sized still over its limit in the output: one
    /// the transform could not fit even before instrumentation, or one that sizing ran out of
    /// passes or room for.
    pub functions_over_target: u32,
}

/// Fork transform passes at most. The first sizes each function by an estimate of what
/// instrumentation adds; each later one gives the functions whose instrumented bodies still miss
/// their limits the room they measurably need.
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
/// instrumented module, or no function's room can grow. Each function's limits are lowered by
/// its room ([`transform::Fit`]): first what instrumentation adds to its input body, as growth
/// spread over it. A function with a body that met its limit before instrumentation and misses
/// it after then gets the room that body measurably needs ([`room_for`]), which lowers the limit
/// below that body. The estimate misses when the transform's own globals, imports and calls
/// change the width of an index instrumentation writes, or when a piece holds more than its
/// share of the function's loops. A body that lands exactly on its limit meets it.
fn sized(bytes: &[u8], options: &ProcessOptions) -> Result<Sized, ProcessError> {
    let inputs = body_sizes(bytes);
    let mut room = growth(bytes, &inputs, &options.interrupt)?;
    let mut passes = 0;
    loop {
        passes += 1;
        let transformed = transform::transform_before(bytes, &options.transform, &room)
            .map_err(ProcessError::Fork)?;
        let instrumented =
            interrupt::instrument(&transformed.bytes, &options.interrupt, &transformed.hints)
                .map_err(ProcessError::Interrupt)?;
        let checkpoint = instrumented.stats.checkpoint_bytes;
        let misses = Misses::of(&transformed, (&instrumented.bytes, checkpoint), &inputs);
        if passes == MAX_SIZING_PASSES || !misses.widen(&mut room) {
            return Ok(Sized {
                transformed,
                instrumented,
                passes,
                over_target: misses.functions,
            });
        }
    }
}

/// The bodies the transform sized that miss their limits in the instrumented module.
struct Misses {
    /// Input functions with such a body, including one already over its limit before
    /// instrumentation.
    functions: u32,
    /// Per input function with a body that met its limit before instrumentation and misses it
    /// after, the room that lowers its limits below every such body.
    room: BTreeMap<u32, Growth>,
}

impl Misses {
    /// `inputs` holds the input's body sizes in code section order, and `checkpoint` the bytes
    /// of each checkpoint in the instrumented module.
    fn of(
        transformed: &Transformed,
        (instrumented, checkpoint): (&[u8], u32),
        inputs: &[usize],
    ) -> Misses {
        let before = body_sizes(&transformed.bytes);
        let after = body_sizes(instrumented);
        let mut functions = BTreeSet::new();
        let mut room = BTreeMap::<u32, Growth>::new();
        for target in &transformed.targets {
            let (body, limit) = (target.body as usize, target.bytes as usize);
            if after[body] <= limit {
                continue;
            }
            functions.insert(target.position);
            if before[body] > limit {
                continue;
            }
            let input = inputs[target.position as usize];
            let sizes = (before[body], after[body], limit);
            let needed = room_for(target.fit, sizes, input, checkpoint);
            let most = room.entry(target.position).or_default();
            *most = tighter(*most, needed);
        }
        Misses {
            functions: functions.len() as u32,
            room,
        }
    }

    /// Raises each function's room to what its misses need, and says whether any rose. A pass
    /// that raises none would transform the module the same way again.
    fn widen(&self, room: &mut [Growth]) -> bool {
        let mut rose = false;
        for (&position, needed) in &self.room {
            let current = &mut room[position as usize];
            let raised = tighter(*current, *needed);
            rose |= raised != *current;
            *current = raised;
        }
        rose
    }
}

/// The room that covers both `a` and `b`: the larger spread and the smaller cap.
fn tighter(a: Growth, b: Growth) -> Growth {
    let cap = match (a.cap, b.cap) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };
    Growth {
        spread: a.spread.max(b.spread),
        cap,
    }
}

/// Bytes of the smallest loop: `loop`, an empty block type and `end`. A run of them is the
/// densest code instrumentation grows: one checkpoint for each.
const SMALLEST_LOOP_BYTES: u64 = 3;

/// The room that lowers a function's limit below one of its bodies that instrumentation grew from
/// `before` to `after` bytes, past `limit`.
///
/// For [`Fit::Whole`] that is the growth, spread. For [`Fit::Share`] the growth may be spread
/// like the code or held in one cluster of loops, and the body alone can't tell which, so the
/// room covers both. As spread, it is the growth the function's `input`-byte body would see at
/// that body's density, which scales the limit to at most `limit * before / after`. As a
/// cluster, it caps the bytes a piece may hold: at `limit - growth`, so a piece holding the
/// cluster fits with all of it; or, when the cluster's growth alone is over the limit and it
/// must be cut, at the most bytes of the densest code, loops of `checkpoint` bytes each, that
/// fit once grown. Every cap is under `before`, and a cap only falls, so each pass that misses
/// cuts smaller.
fn room_for(
    fit: Fit,
    (before, after, limit): (usize, usize, usize),
    input: usize,
    checkpoint: u32,
) -> Growth {
    let growth = (after - before) as u64;
    let clamp = |bytes: u64| u32::try_from(bytes).unwrap_or(u32::MAX);
    if fit == Fit::Whole {
        return Growth {
            spread: clamp(growth),
            cap: None,
        };
    }
    let limit = limit as u64;
    let cap = match limit.checked_sub(growth) {
        Some(left) if left > 0 => left,
        _ => limit * SMALLEST_LOOP_BYTES / (SMALLEST_LOOP_BYTES + u64::from(checkpoint)),
    };
    Growth {
        spread: clamp((input as u64 * growth).div_ceil(before as u64)),
        cap: Some(clamp(cap)),
    }
}

/// The first estimate of each function's room, in input order: what instrumentation adds to its
/// input body, as growth spread over it. Each body the transform emits for a function walks the
/// input body once and adds no loop and no wait, so instrumentation adds about this much to any
/// of them, in proportion to its share.
fn growth(
    bytes: &[u8],
    inputs: &[usize],
    options: &InterruptOptions,
) -> Result<Vec<Growth>, ProcessError> {
    let estimate = interrupt::unvalidated(bytes, options).map_err(ProcessError::Interrupt)?;
    let after = body_sizes(&estimate);
    Ok(inputs
        .iter()
        .zip(&after)
        .map(|(before, after)| Growth {
            spread: after.saturating_sub(*before) as u32,
            cap: None,
        })
        .collect())
}

/// Every defined function's encoded body size, in code section order, of a module that
/// validated or that the passes wrote.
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

#[cfg(test)]
mod tests {
    use super::{Fit, Growth, room_for, tighter};

    /// The room is computed in 64 bits and clamped: a 1 MB function whose 50 KB piece grew by
    /// 5 KB multiplies past 2^32, which a 32-bit `usize` would overflow.
    #[test]
    fn room_for_a_large_function_does_not_overflow() {
        let (before, after, input) = (50_000, 55_000, 1 << 20);
        assert!((input as u64) * 5_000 > u64::from(u32::MAX));
        let room = room_for(Fit::Share, (before, after, 54_000), input, 20);
        let expected = Growth {
            spread: 104_858,
            cap: Some(49_000),
        };
        assert_eq!(room, expected);
        let huge = room_for(Fit::Share, (1, 1 << 20, 1 << 19), 1 << 20, 20);
        assert_eq!(huge.spread, u32::MAX);
        let whole = room_for(Fit::Whole, (before, after, 54_000), input, 20);
        let spread = Growth {
            spread: 5_000,
            cap: None,
        };
        assert_eq!(whole, spread);
    }

    /// A cluster whose growth is over the limit by itself is cut into pieces of the densest
    /// code that fit: with 20-byte checkpoints, loops of 3 bytes grow 23 / 3 times over.
    #[test]
    fn a_cluster_over_the_limit_is_cut_to_the_densest_code_that_fits() {
        let room = room_for(Fit::Share, (40_000, 160_000, 96_000), 1 << 20, 20);
        assert_eq!(room.cap, Some(96_000 * 3 / 23));
        assert!(
            tighter(
                room,
                Growth {
                    spread: 0,
                    cap: Some(10_000)
                }
            )
            .cap == Some(10_000)
        );
    }
}
