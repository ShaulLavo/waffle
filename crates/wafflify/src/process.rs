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
use crate::transform::{self, TransformError, TransformOptions, TransformStats};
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
    pub bytes: alloc::vec::Vec<u8>,
    /// What the fork transform did, when the module imports the intrinsic.
    pub fork: Option<TransformStats>,
    pub interrupt: InterruptStats,
    /// Where each output function came from: the input's defined functions and their rewind
    /// copies.
    pub functions: FunctionMap,
}

/// Processes one module.
pub fn process(bytes: &[u8], options: &ProcessOptions) -> Result<Processed, ProcessError> {
    if !imports_suspend(bytes) {
        let instrumented = interrupt::instrument(bytes, &options.interrupt, &[])
            .map_err(ProcessError::Interrupt)?;
        return Ok(Processed {
            bytes: instrumented.bytes,
            fork: None,
            interrupt: instrumented.stats,
            functions: instrumented.functions,
        });
    }
    let transformed =
        transform::transform(bytes, &options.transform).map_err(ProcessError::Fork)?;
    let instrumented =
        interrupt::instrument(&transformed.bytes, &options.interrupt, &transformed.hints)
            .map_err(ProcessError::Interrupt)?;
    let mut interrupt = instrumented.stats;
    interrupt.input_bytes = bytes.len();
    Ok(Processed {
        bytes: instrumented.bytes,
        fork: Some(transformed.stats),
        interrupt,
        functions: instrumented.functions.after(&transformed.functions),
    })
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
