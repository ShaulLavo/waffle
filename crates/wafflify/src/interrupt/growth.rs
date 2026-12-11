//! What instrumentation adds to a body, instruction by instruction, so a pass that runs before it
//! can size its bodies as the engine finally sees them. Instrumentation is local and
//! deterministic ([`super::code`]): a checkpoint after each `loop` header and at each body's
//! entry, and function indices shifted past the added imports. Everything else it copies byte for
//! byte, except a supervised wait, which a module the fork transform admits never holds: fork
//! admission refuses shared memory and atomics.

use super::{InterruptOptions, Policy, code};
use wasm_encoder::Instruction;

/// What instrumentation adds to each body of one module.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Growth {
    /// Bytes of the countdown checkpoint after each `loop` header.
    pub checkpoint: u32,
    /// Bytes added at each body's entry.
    pub entry: u32,
    /// The module's imported functions: their indices stay, every other index moves past the
    /// added imports.
    pub imported_functions: u32,
    pub added_imports: u32,
}

impl Growth {
    /// What `options` adds to the bodies of a module with `globals` globals and
    /// `imported_functions` imported functions, none of them its start function, which
    /// instrumentation gates. The countdown global comes after every global the module has.
    pub fn of(options: &InterruptOptions, globals: u32, imported_functions: u32) -> Growth {
        let checkpoint = code::checkpoint(globals, imported_functions, options.interval).len();
        let entry = match options.policy {
            Policy::Countdown => checkpoint,
            Policy::Entry => code::host_check(imported_functions).len(),
        };
        Growth {
            checkpoint: checkpoint as u32,
            entry: entry as u32,
            imported_functions,
            added_imports: options.profile.added_imports(),
        }
    }

    /// The bytes instrumentation adds to `instruction`, written as the shortest encoding.
    pub fn instruction(&self, instruction: &Instruction<'_>) -> usize {
        match instruction {
            Instruction::Loop(_) => self.checkpoint as usize,
            Instruction::Call(function)
            | Instruction::ReturnCall(function)
            | Instruction::RefFunc(function) => {
                index_bytes(self.shifted(*function)) - index_bytes(*function)
            }
            _ => 0,
        }
    }

    fn shifted(&self, function: u32) -> u32 {
        code::shifted(function, self.imported_functions, self.added_imports)
    }
}

/// Bytes of `index`'s shortest LEB128 encoding.
fn index_bytes(index: u32) -> usize {
    (32 - index.leading_zeros()).max(1).div_ceil(7) as usize
}

#[cfg(test)]
mod tests {
    use super::{Growth, index_bytes};
    use crate::interrupt::{InterruptOptions, Policy};
    use wasm_encoder::{BlockType, Instruction};

    #[test]
    fn index_bytes_change_at_each_seven_bits() {
        for (index, bytes) in [(0, 1), (127, 1), (128, 2), (16_383, 2), (16_384, 3)] {
            assert_eq!(index_bytes(index), bytes, "{index}");
        }
        assert_eq!(index_bytes(u32::MAX), 5);
    }

    /// An index grows only where the shift carries it across a width, and an import's never.
    #[test]
    fn indices_grow_where_the_shift_crosses_a_width() {
        let growth = Growth::of(&InterruptOptions::default(), 3, 10);
        assert_eq!(growth.added_imports, 1);
        assert_eq!(growth.instruction(&Instruction::Call(126)), 0);
        assert_eq!(growth.instruction(&Instruction::Call(127)), 1);
        assert_eq!(growth.instruction(&Instruction::ReturnCall(16_383)), 1);
        assert_eq!(growth.instruction(&Instruction::RefFunc(128)), 0);
        let imports = Growth::of(&InterruptOptions::default(), 3, 200);
        assert_eq!(imports.instruction(&Instruction::Call(127)), 0);
        assert_eq!(imports.instruction(&Instruction::Call(200)), 0);
    }

    /// The checkpoint's countdown global widens at 128 globals; the entry is the checkpoint, or
    /// the host check under the entry policy.
    #[test]
    fn checkpoints_widen_with_the_countdown_global() {
        let narrow = Growth::of(&InterruptOptions::default(), 127, 0);
        let wide = Growth::of(&InterruptOptions::default(), 128, 0);
        assert_eq!(wide.checkpoint, narrow.checkpoint + 4);
        assert_eq!(narrow.entry, narrow.checkpoint);
        assert_eq!(narrow.instruction(&Instruction::Loop(BlockType::Empty)), 24);
        let entry = InterruptOptions {
            policy: Policy::Entry,
            ..InterruptOptions::default()
        };
        assert_eq!(Growth::of(&entry, 127, 0).entry, 6);
    }
}
