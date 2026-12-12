//! The costs of the returns in `region_body` and of handing the values back in `call_region`.
//! Measure the variable-width instructions once, only for a body that needs outlining.

use super::{Exits, MAX_FUNCTION_VALUES, ROOT};
use crate::runtime::{RuntimeError, zero};
use alloc::vec::Vec;
use wasm_encoder::{Encode, Function, Instruction};
use wasmparser::ValType;

/// The existing allowances for fixed control flow, including routing and the capture block.
const REGION_BYTES: usize = 256;
const CALL_BYTES: usize = 32;
/// Per exit: block, end, i32.const (codes through 65), return. The one possibly wider
/// result block type is covered by REGION_BYTES.
const EXIT_BYTES: usize = 2 + 1 + 3 + 1;
/// Dispatch opens and closes a block, adds a table entry and branches to the actual label.
const DISPATCH_BYTES: usize = 2 + 1 + 1 + 6;

pub struct Frame<'f> {
    /// Per node: its body joins its parent arm's check.
    pub merged: &'f [bool],
    pub values: usize,
    results: usize,
    loads: usize,
    capture: usize,
    result_loads: usize,
    padding: usize,
    declarations: usize,
}

impl<'f> Frame<'f> {
    pub fn new(
        merged: &'f [bool],
        values: &[ValType],
        results: &[ValType],
        scratch: &[wasm_encoder::ValType],
    ) -> Result<Self, RuntimeError> {
        let mut bytes = Vec::new();
        let code = values.len() as u32;
        Ok(Self {
            merged,
            values: values.len(),
            results: results.len(),
            loads: loads(&mut bytes, 0, values.len()),
            capture: zeros(&mut bytes, values)?,
            result_loads: loads(&mut bytes, code + 1, results.len()),
            padding: zeros(&mut bytes, results)?,
            declarations: Function::new_with_locals_types(scratch.iter().copied()).byte_len(),
        })
    }

    pub(super) fn fits_results(&self, exits: Exits) -> bool {
        let returned = if exits & ROOT != 0 { self.results } else { 0 };
        self.values + usize::from(exits != 0) + returned <= MAX_FUNCTION_VALUES
    }

    /// Every exit and fallthrough load the frame. Capture emits its typed zeros even without
    /// a site. A return supplies real results, so only the other exits, fallthrough and capture
    /// need result zeros. That is again one more set than the number of exits.
    pub(super) fn room(&self, budget: usize, exits: Exits) -> usize {
        let count = exits.count_ones() as usize;
        let padding = if exits & ROOT != 0 { self.padding } else { 0 };
        let overhead = REGION_BYTES
            + self.declarations
            + self.capture
            + (count + 1) * (self.loads + padding)
            + count * EXIT_BYTES;
        budget.saturating_sub(overhead)
    }

    /// local.set and local.get have equal widths. Only a returning region passes results
    /// back. Budget for capture in the original caller. If this stub is later grouped,
    /// it can branch to the enclosing region's capture block instead of padding results.
    pub(super) fn stub_bytes(&self, exits: Exits, sites: u32) -> usize {
        let results = if exits & ROOT != 0 {
            self.result_loads
        } else {
            0
        };
        let capture = if sites > 0 { self.padding } else { 0 };
        CALL_BYTES
            + 2 * (self.loads + results)
            + capture
            + DISPATCH_BYTES * exits.count_ones() as usize
    }
}

fn loads(bytes: &mut Vec<u8>, first: u32, count: usize) -> usize {
    bytes.clear();
    for index in first..first + count as u32 {
        Instruction::LocalGet(index).encode(bytes);
    }
    bytes.len()
}

fn zeros(bytes: &mut Vec<u8>, types: &[ValType]) -> Result<usize, RuntimeError> {
    bytes.clear();
    for &ty in types {
        zero(ty)?.encode(bytes);
    }
    Ok(bytes.len())
}
