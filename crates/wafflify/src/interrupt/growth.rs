//! What instrumentation adds to a body, instruction by instruction, so a pass that runs before it
//! can size its bodies as the engine finally sees them. Instrumentation is local and
//! deterministic ([`super::code`]): a checkpoint after each `loop` header and at each body's
//! entry, function indices shifted past the added imports, and supervised waits routed to their
//! wrappers. Everything else is copied byte for byte.

use super::{InterruptOptions, Policy, Profile, code};
use alloc::vec::Vec;
use wasm_encoder::{Encode, Instruction};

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
    /// Whether `memory.atomic.wait` becomes a call of its wrapper.
    pub waits: bool,
}

/// The widest encoding of a function index.
const INDEX_BYTES: usize = 5;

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
            waits: options.profile == Profile::Supervised,
        }
    }

    /// The bytes instrumentation adds to `instruction`, written as the shortest encoding. A
    /// wait's wrapper comes after every defined function, so its index is sized at its widest,
    /// [`INDEX_BYTES`]: that over-counts by at most 4 bytes, and the replacement's offset, which
    /// is an `i32.const`, by its bytes over the memory argument's.
    pub fn instruction(&self, instruction: &Instruction<'_>) -> usize {
        match instruction {
            Instruction::Loop(_) => self.checkpoint as usize,
            Instruction::Call(function)
            | Instruction::ReturnCall(function)
            | Instruction::RefFunc(function) => {
                index_bytes(self.shifted(*function)) - index_bytes(*function)
            }
            Instruction::MemoryAtomicWait32(memarg) | Instruction::MemoryAtomicWait64(memarg)
                if self.waits =>
            {
                let mut written = Vec::new();
                instruction.encode(&mut written);
                let mut offset = Vec::new();
                (memarg.offset as u32 as i32).encode(&mut offset);
                let replacement = 2 + offset.len() + INDEX_BYTES;
                replacement.saturating_sub(written.len())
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
    use crate::interrupt::{InterruptOptions, Policy, Profile};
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

    /// A supervised wait becomes `i32.const offset; call $wrapper`, sized with the widest index.
    #[test]
    fn supervised_waits_grow_into_their_wrapper_calls() {
        let wait = Instruction::MemoryAtomicWait32(crate::runtime::memarg(8));
        let ordinary = Growth::of(&InterruptOptions::default(), 0, 0);
        assert_eq!(ordinary.instruction(&wait), 0);
        let supervised = InterruptOptions {
            profile: Profile::Supervised,
            ..InterruptOptions::default()
        };
        // fe 01 00 08 becomes 41 08 10 and a five-byte index.
        assert_eq!(Growth::of(&supervised, 0, 0).instruction(&wait), 8 - 4);
    }
}
