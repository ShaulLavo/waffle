//! Expressions and function bodies: copied byte for byte, with the checkpoints inserted, direct
//! function indices shifted past the added imports, and supervised waits routed to their
//! wrappers.

use super::{InterruptError, InterruptStats, types};
use crate::hints::FunctionHints;
use alloc::vec::Vec;
use core::ops::Range;
use wasm_encoder::{BranchHint, Encode};
use wasmparser::{BinaryReader, FunctionBody, MemArg, Operator, OperatorsReader};

/// The opcodes the pass writes.
pub(super) mod op {
    pub const UNREACHABLE: u8 = 0x00;
    pub const IF: u8 = 0x04;
    pub const END: u8 = 0x0b;
    pub const CALL: u8 = 0x10;
    pub const RETURN_CALL: u8 = 0x12;
    pub const LOCAL_GET: u8 = 0x20;
    pub const LOCAL_TEE: u8 = 0x22;
    pub const GLOBAL_GET: u8 = 0x23;
    pub const GLOBAL_SET: u8 = 0x24;
    pub const I32_CONST: u8 = 0x41;
    pub const I32_EQZ: u8 = 0x45;
    pub const I32_LT_S: u8 = 0x48;
    pub const I32_SUB: u8 = 0x6b;
    pub const REF_FUNC: u8 = 0xd2;
    /// The empty block type.
    pub const VOID: u8 = 0x40;
}

/// Which of [`Context::waits`] a wait calls.
const WAIT32: usize = 0;
const WAIT64: usize = 1;

/// What every splice needs to know.
pub(super) struct Context {
    pub imported_functions: u32,
    pub added_imports: u32,
    /// The supervised wait wrappers, for `wait32` and `wait64`.
    pub waits: Option<[u32; 2]>,
    /// The countdown checkpoint, at loop headers and, under the countdown policy, entries.
    pub checkpoint: Vec<u8>,
}

impl Context {
    /// A function index in the output: imports keep theirs, defined functions move past the
    /// added imports.
    pub fn shifted(&self, index: u32) -> u32 {
        shifted(index, self.imported_functions, self.added_imports)
    }
}

/// Function `index` in the output of a module with `imported_functions` imported functions,
/// after `added_imports` more are appended to them.
pub(super) fn shifted(index: u32, imported_functions: u32, added_imports: u32) -> u32 {
    if index < imported_functions {
        return index;
    }
    index + added_imports
}

/// `call $fatal; if; unreachable; end`: trap on a nonzero host result.
pub(super) fn host_check(fatal: u32) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(op::CALL);
    fatal.encode(&mut out);
    out.extend([op::IF, op::VOID, op::UNREACHABLE, op::END]);
    out
}

/// Decrement the countdown; when it reaches zero, reset it and run the host check.
pub(super) fn checkpoint(global: u32, fatal: u32, interval: u32) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(op::GLOBAL_GET);
    global.encode(&mut out);
    out.extend([op::I32_CONST, 1, op::I32_SUB, op::GLOBAL_SET]);
    global.encode(&mut out);
    out.push(op::GLOBAL_GET);
    global.encode(&mut out);
    out.extend([op::I32_EQZ, op::IF, op::VOID, op::I32_CONST]);
    (interval as i32).encode(&mut out);
    out.push(op::GLOBAL_SET);
    global.encode(&mut out);
    out.extend(host_check(fatal));
    out.push(op::END);
    out
}

/// Where the pass is in one function's hints.
struct HintCursor<'h> {
    input: &'h [BranchHint],
    next: usize,
    /// Where the body starts in the input.
    body_start: usize,
    output: Vec<BranchHint>,
}

impl HintCursor<'_> {
    /// Moves the hints on the instruction at `start` in the input to `moved`, its offset in the
    /// output body. A hint must name the start of an `if` or a `br_if`.
    fn at(&mut self, start: usize, op: &Operator<'_>, moved: usize) -> Result<(), InterruptError> {
        let offset = (start - self.body_start) as u32;
        while let Some(hint) = self.input.get(self.next) {
            if hint.branch_func_offset > offset {
                return Ok(());
            }
            let on_branch = matches!(op, Operator::If { .. } | Operator::BrIf { .. });
            if hint.branch_func_offset < offset || !on_branch {
                return Err(misplaced(hint.branch_func_offset));
            }
            self.output.push(BranchHint {
                branch_func_offset: moved as u32,
                branch_hint_value: hint.branch_hint_value,
            });
            self.next += 1;
        }
        Ok(())
    }

    fn finish(self) -> Result<Vec<BranchHint>, InterruptError> {
        match self.input.get(self.next) {
            Some(hint) => Err(misplaced(hint.branch_func_offset)),
            None => Ok(self.output),
        }
    }
}

fn misplaced(offset: u32) -> InterruptError {
    InterruptError::new(alloc::format!(
        "branch hint at offset {offset} does not name an if or br_if"
    ))
}

/// One splice: copies `bytes` from where `ops` starts through the `end` that closes the
/// expression into `out`, and returns the position after it.
struct Splice<'s, 'h> {
    bytes: &'s [u8],
    out: &'s mut Vec<u8>,
    context: &'s Context,
    /// Input bytes from here up to the current instruction are not yet copied.
    copied: usize,
    /// Where `out` was when the function body started: hint offsets count from it.
    out_start: usize,
    hints: Option<HintCursor<'h>>,
    stats: &'s mut InterruptStats,
}

impl Splice<'_, '_> {
    fn flush(&mut self, end: usize) {
        self.out.extend_from_slice(&self.bytes[self.copied..end]);
        self.copied = end;
    }

    fn run(&mut self, mut ops: OperatorsReader<'_>) -> Result<usize, InterruptError> {
        let mut depth = 0u32;
        loop {
            let start = ops.original_position() as usize;
            let operator = ops.read()?;
            let end = ops.original_position() as usize;
            if let Some(hints) = self.hints.as_mut() {
                let moved = self.out.len() + (start - self.copied) - self.out_start;
                hints.at(start, &operator, moved)?;
            }
            // Every opcode whose immediate is checked here is one byte long.
            match operator {
                Operator::Block { blockty } | Operator::If { blockty } => {
                    types::block_type(blockty, self.bytes[start + 1])?;
                    depth += 1;
                }
                Operator::TryTable { try_table } => {
                    types::block_type(try_table.ty, self.bytes[start + 1])?;
                    depth += 1;
                }
                Operator::Loop { blockty } => {
                    types::block_type(blockty, self.bytes[start + 1])?;
                    depth += 1;
                    self.flush(end);
                    self.out.extend_from_slice(&self.context.checkpoint);
                    self.stats.loops += 1;
                }
                Operator::End if depth == 0 => {
                    self.flush(end);
                    return Ok(end);
                }
                Operator::End => depth -= 1,
                Operator::Call { function_index } => {
                    self.index(op::CALL, function_index, start..end);
                }
                Operator::ReturnCall { function_index } => {
                    self.index(op::RETURN_CALL, function_index, start..end);
                }
                Operator::RefFunc { function_index } => {
                    self.index(op::REF_FUNC, function_index, start..end);
                }
                Operator::TypedSelect { .. } | Operator::TypedSelectMulti { .. } => {
                    types::select_types(BinaryReader::new(
                        &self.bytes[start + 1..end],
                        start as u64 + 1,
                    ))?;
                }
                Operator::RefNull { hty } => types::heap_type(hty)?,
                Operator::MemoryAtomicWait32 { memarg } => self.wait(WAIT32, memarg, start..end)?,
                Operator::MemoryAtomicWait64 { memarg } => self.wait(WAIT64, memarg, start..end)?,
                _ => {}
            }
        }
    }

    /// Re-encodes an instruction that names a function, shifted.
    fn index(&mut self, opcode: u8, function: u32, instruction: Range<usize>) {
        self.flush(instruction.start);
        self.out.push(opcode);
        self.context.shifted(function).encode(self.out);
        self.copied = instruction.end;
    }

    /// `memory.atomic.wait{32,64}` becomes `i32.const offset; call $wrapper`.
    fn wait(
        &mut self,
        width: usize,
        memarg: MemArg,
        instruction: Range<usize>,
    ) -> Result<(), InterruptError> {
        let Some(waits) = self.context.waits else {
            return Err(InterruptError::new(
                "atomic.wait is unbounded and unsupported",
            ));
        };
        self.flush(instruction.start);
        self.out.push(op::I32_CONST);
        (memarg.offset as u32 as i32).encode(self.out);
        self.out.push(op::CALL);
        waits[width].encode(self.out);
        self.copied = instruction.end;
        self.stats.waits += 1;
        Ok(())
    }
}

/// Splices the constant expression `reader` is at, and moves `reader` past it.
pub(super) fn expression(
    bytes: &[u8],
    reader: &mut BinaryReader<'_>,
    out: &mut Vec<u8>,
    context: &Context,
    stats: &mut InterruptStats,
) -> Result<(), InterruptError> {
    let start = reader.original_position() as usize;
    let mut splice = Splice {
        bytes,
        out,
        context,
        copied: start,
        out_start: 0,
        hints: None,
        stats,
    };
    let end = splice.run(OperatorsReader::new(reader.clone()))?;
    reader.read_bytes(end - start)?;
    Ok(())
}

/// What a body adds before its first instruction.
pub(super) struct Prologue<'p> {
    /// The start function's unconditional host check.
    pub start_gate: Option<&'p [u8]>,
    pub entry: &'p [u8],
}

/// Splices one function body, without its size, onto `out`, and returns its moved hints.
pub(super) fn body(
    bytes: &[u8],
    body: &FunctionBody<'_>,
    out: &mut Vec<u8>,
    context: &Context,
    prologue: Prologue<'_>,
    hints: Option<&FunctionHints>,
    stats: &mut InterruptStats,
) -> Result<Vec<BranchHint>, InterruptError> {
    let body_start = body.range().start as usize;
    let ops = body.get_operators_reader()?;
    let locals_end = ops.original_position() as usize;
    types::locals(BinaryReader::new(
        &bytes[body_start..locals_end],
        body_start as u64,
    ))?;
    let out_start = out.len();
    out.extend_from_slice(&bytes[body_start..locals_end]);
    out.extend_from_slice(prologue.start_gate.unwrap_or_default());
    out.extend_from_slice(prologue.entry);
    let mut splice = Splice {
        bytes,
        out,
        context,
        copied: locals_end,
        out_start,
        hints: hints.map(|function| HintCursor {
            input: &function.hints,
            next: 0,
            body_start,
            output: Vec::new(),
        }),
        stats,
    };
    splice.run(ops)?;
    splice.hints.map_or(Ok(Vec::new()), HintCursor::finish)
}
