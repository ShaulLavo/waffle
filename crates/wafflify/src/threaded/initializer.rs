//! The memory initializer `wasm-ld --shared-memory` makes the start function, recognized by its
//! structure and constant operands, never by a name.
//!
//! LLVM's linker emits one guard word and three nested blocks:
//!
//! ```text
//! block $drop
//!   block $wait
//!     block $init
//!       (i32.atomic.rmw.cmpxchg guard 0 1) br_table $init $wait $drop
//!     end
//!     memory.init per segment; the TLS base global, then its template; memory.fill for bss
//!     (i32.atomic.store guard 2) (drop (memory.atomic.notify guard -1)) br $drop
//!   end
//!   (drop (memory.atomic.wait32 guard 1 -1))
//! end
//! data.drop per segment except the TLS template
//! ```
//!
//! Binaryen's `-Oz` keeps this shape and may reorder independent constant operands, and a
//! position-independent link spells an address as `__memory_base` plus a constant. A small
//! evaluator over straight-line code therefore records each effect with constant operands, and
//! the matcher checks the effects of each block.

use super::{Reason, ShapeError};
use alloc::vec::Vec;
use wasmparser::{BlockType, MemArg, Operator};

/// Wasm's `-1` as the unsigned i32 operand `memory.atomic.notify` reads as "wake every waiter".
const WAKE_ALL: i64 = u32::MAX as i64;
/// The guard word: 0 before the first instance starts, 1 while it copies, 2 once complete.
const GUARD_COMPLETE: i64 = 2;
const GUARD_UNSTARTED: i64 = 0;
const GUARD_COPYING: i64 = 1;
/// `memory.atomic.wait32`'s timeout for "no timeout".
const WAIT_FOREVER: i64 = -1;

pub(super) struct Op<'a> {
    pub op: Operator<'a>,
    pub offset: u64,
}

/// One effect of the initializer, with its constant operands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Effect {
    Init {
        segment: u32,
        dest: i64,
        source: i64,
        len: i64,
    },
    Fill {
        dest: i64,
        value: i64,
        len: i64,
    },
    SetGlobal {
        global: u32,
        value: i64,
    },
    Store {
        address: i64,
        value: i64,
    },
    Notify {
        address: i64,
        count: i64,
    },
    Exchange {
        address: i64,
        expected: i64,
        replacement: i64,
    },
    Wait {
        address: i64,
        expected: i64,
        timeout: i64,
    },
    DropSegment(u32),
}

/// The initializer's three paths, as effects.
pub(super) struct Initializer {
    pub guard: i64,
    /// The first instance's path, in order.
    pub init: Vec<Effect>,
    /// Segments every instance drops after the guard completes.
    pub drops: Vec<u32>,
}

/// A straight-line run of operators the evaluator understood.
struct Stretch {
    effects: Vec<Effect>,
    /// Operand stack at the end: `None` for a result the evaluator does not track.
    stack: Vec<Option<i64>>,
    end: usize,
}

struct Evaluator<'c> {
    /// Per global index: the value of an immutable global with a constant initializer.
    constants: &'c [Option<i64>],
    effects: Vec<Effect>,
    stack: Vec<Option<i64>>,
    offset: u64,
}

impl Evaluator<'_> {
    fn error(&self, reason: Reason) -> ShapeError {
        ShapeError {
            reason,
            offset: self.offset,
        }
    }

    fn pop(&mut self) -> Result<i64, ShapeError> {
        let value = self.stack.pop().flatten();
        value.ok_or_else(|| self.error(Reason::NonConstantOperand))
    }

    /// The effective address. The analysis has already checked the module has one memory.
    fn address(&mut self, memarg: &MemArg) -> Result<i64, ShapeError> {
        Ok(self.pop()? + memarg.offset as i64)
    }

    fn global(&self, global: u32) -> Result<i64, ShapeError> {
        let value = self.constants.get(global as usize).copied().flatten();
        value.ok_or_else(|| self.error(Reason::NonConstantOperand))
    }

    /// Applies one operator. Returns `false` for an operator outside straight-line code.
    fn step(&mut self, op: &Operator<'_>) -> Result<bool, ShapeError> {
        let effect = match op {
            Operator::I32Const { value } => return self.push(Some(i64::from(*value as u32))),
            Operator::I64Const { value } => return self.push(Some(*value)),
            Operator::GlobalGet { global_index } => {
                let value = self.global(*global_index)?;
                return self.push(Some(value));
            }
            Operator::I32Add => {
                let (right, left) = (self.pop()?, self.pop()?);
                let sum = (left as u32).wrapping_add(right as u32);
                return self.push(Some(i64::from(sum)));
            }
            Operator::Drop => {
                self.stack
                    .pop()
                    .ok_or_else(|| self.error(Reason::Initializer))?;
                return Ok(true);
            }
            Operator::GlobalSet { global_index } => Effect::SetGlobal {
                global: *global_index,
                value: self.pop()?,
            },
            Operator::MemoryInit { data_index, mem: 0 } => {
                let (len, source, dest) = (self.pop()?, self.pop()?, self.pop()?);
                let segment = *data_index;
                Effect::Init {
                    segment,
                    dest,
                    source,
                    len,
                }
            }
            Operator::MemoryFill { mem: 0 } => {
                let (len, value, dest) = (self.pop()?, self.pop()?, self.pop()?);
                Effect::Fill { dest, value, len }
            }
            Operator::DataDrop { data_index } => Effect::DropSegment(*data_index),
            Operator::I32AtomicStore { memarg } => {
                let value = self.pop()?;
                let address = self.address(memarg)?;
                Effect::Store { address, value }
            }
            _ => return self.step_result(op),
        };
        self.effects.push(effect);
        Ok(true)
    }

    /// The atomic operators that leave a result the initializer drops or branches on.
    fn step_result(&mut self, op: &Operator<'_>) -> Result<bool, ShapeError> {
        let effect = match op {
            Operator::MemoryAtomicNotify { memarg } => {
                let count = self.pop()?;
                let address = self.address(memarg)?;
                Effect::Notify { address, count }
            }
            Operator::I32AtomicRmwCmpxchg { memarg } => {
                let (replacement, expected) = (self.pop()?, self.pop()?);
                let address = self.address(memarg)?;
                Effect::Exchange {
                    address,
                    expected,
                    replacement,
                }
            }
            Operator::MemoryAtomicWait32 { memarg } => {
                let (timeout, expected) = (self.pop()?, self.pop()?);
                let address = self.address(memarg)?;
                Effect::Wait {
                    address,
                    expected,
                    timeout,
                }
            }
            _ => return Ok(false),
        };
        self.effects.push(effect);
        self.push(None)
    }

    fn push(&mut self, value: Option<i64>) -> Result<bool, ShapeError> {
        self.stack.push(value);
        Ok(true)
    }
}

fn stretch(ops: &[Op<'_>], at: usize, constants: &[Option<i64>]) -> Result<Stretch, ShapeError> {
    let mut evaluator = Evaluator {
        constants,
        effects: Vec::new(),
        stack: Vec::new(),
        offset: 0,
    };
    let mut end = at;
    while let Some(op) = ops.get(end) {
        evaluator.offset = op.offset;
        if !evaluator.step(&op.op)? {
            break;
        }
        end += 1;
    }
    Ok(Stretch {
        effects: evaluator.effects,
        stack: evaluator.stack,
        end,
    })
}

/// The offset of the operator at `at`, or of the body's last operator.
fn offset_at(ops: &[Op<'_>], at: usize) -> u64 {
    let last = ops.last().map_or(0, |op| op.offset);
    ops.get(at).map_or(last, |op| op.offset)
}

fn expect(
    ops: &[Op<'_>],
    at: usize,
    matches: impl Fn(&Operator<'_>) -> bool,
) -> Result<usize, ShapeError> {
    match ops.get(at) {
        Some(op) if matches(&op.op) => Ok(at + 1),
        _ => Err(ShapeError {
            reason: Reason::Initializer,
            offset: offset_at(ops, at),
        }),
    }
}

fn is_empty_block(op: &Operator<'_>) -> bool {
    matches!(
        op,
        Operator::Block {
            blockty: BlockType::Empty
        }
    )
}

fn is_end(op: &Operator<'_>) -> bool {
    matches!(op, Operator::End)
}

/// `br_table $init $wait $drop` on the exchanged guard value.
fn is_dispatch(op: &Operator<'_>) -> bool {
    let Operator::BrTable { targets } = op else {
        return false;
    };
    let labels: Result<Vec<u32>, _> = targets.targets().collect();
    targets.default() == 2 && labels.is_ok_and(|labels| labels == [0, 1])
}

fn is_branch_to_drop(op: &Operator<'_>) -> bool {
    matches!(op, Operator::Br { relative_depth: 1 })
}

/// Each initializer path must leave the operand stack empty.
fn empty_stack(stretch: &Stretch, ops: &[Op<'_>]) -> Result<(), ShapeError> {
    if stretch.stack.is_empty() {
        return Ok(());
    }
    Err(ShapeError {
        reason: Reason::Initializer,
        offset: offset_at(ops, stretch.end),
    })
}

fn guard_of(exchange: &Stretch, ops: &[Op<'_>]) -> Result<i64, ShapeError> {
    // The branch must consume the exchange result, not a replacement constant.
    if exchange.stack != [None] {
        return Err(ShapeError {
            reason: Reason::Guard,
            offset: offset_at(ops, exchange.end),
        });
    }
    match exchange.effects.as_slice() {
        [
            Effect::Exchange {
                address,
                expected: GUARD_UNSTARTED,
                replacement: GUARD_COPYING,
            },
        ] => Ok(*address),
        _ => Err(ShapeError {
            reason: Reason::Guard,
            offset: offset_at(ops, exchange.end),
        }),
    }
}

/// Matches the start function's whole body against the linker's guarded initializer.
pub(super) fn match_initializer(
    ops: &[Op<'_>],
    constants: &[Option<i64>],
) -> Result<Initializer, ShapeError> {
    let mut at = 0;
    for _ in 0..3 {
        at = expect(ops, at, is_empty_block)?;
    }
    let exchange = stretch(ops, at, constants)?;
    let guard = guard_of(&exchange, ops)?;
    at = expect(ops, exchange.end, is_dispatch)?;
    at = expect(ops, at, is_end)?;
    let init = stretch(ops, at, constants)?;
    empty_stack(&init, ops)?;
    at = expect(ops, init.end, is_branch_to_drop)?;
    at = expect(ops, at, is_end)?;
    let wait = stretch(ops, at, constants)?;
    empty_stack(&wait, ops)?;
    let waits = [Effect::Wait {
        address: guard,
        expected: GUARD_COPYING,
        timeout: WAIT_FOREVER,
    }];
    if wait.effects != waits {
        let offset = offset_at(ops, wait.end);
        return Err(ShapeError {
            reason: Reason::Guard,
            offset,
        });
    }
    at = expect(ops, wait.end, is_end)?;
    let drop = stretch(ops, at, constants)?;
    empty_stack(&drop, ops)?;
    at = expect(ops, drop.end, is_end)?;
    if at != ops.len() {
        return Err(ShapeError {
            reason: Reason::Initializer,
            offset: offset_at(ops, at),
        });
    }
    let drops = drop.effects.iter().map(|effect| match effect {
        Effect::DropSegment(segment) => Ok(*segment),
        _ => Err(ShapeError {
            reason: Reason::Initializer,
            offset: offset_at(ops, drop.end),
        }),
    });
    Ok(Initializer {
        guard,
        init: init.effects,
        drops: drops.collect::<Result<_, _>>()?,
    })
}

/// The tail of the first instance's path: publish the complete guard and wake every waiter.
pub(super) fn publishes(effects: &[Effect], guard: i64) -> bool {
    effects
        == [
            Effect::Store {
                address: guard,
                value: GUARD_COMPLETE,
            },
            Effect::Notify {
                address: guard,
                count: WAKE_ALL,
            },
        ]
}
