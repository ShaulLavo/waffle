//! A rewind's entry restore: popping the frame's record into the locals its site saved. A split
//! copy's restore prologue that is over the outline threshold keeps only the choice of restore,
//! and calls one of several restore functions, each holding the restores of a run of the
//! function's saved sets. A restore function takes the frame's values and returns them, as an
//! outlined region does.

use super::{Emitter, Label, NONE, TRAP, types_of};
use crate::runtime::{self, RuntimeError};
use alloc::borrow::Cow;
use alloc::vec::Vec;
use core::ops::Range;
use wasm_encoder::{BlockType, Instruction};
use wasmparser::ValType;

/// Encoded bytes one saved set's restore takes besides its local stores.
const RESTORE_BYTES: usize = 16;
/// Encoded bytes per local a restore stores, a prologue passes, or a routing entry takes.
const BYTES_PER_ENTRY: usize = 3;
/// Encoded bytes a restore function adds besides its restores, its values and its routing.
const RESTORE_FUNCTION_BYTES: usize = 64;

/// The distinct saved sets in site order, and each site's set.
pub(super) fn groups(site_saved: &[Vec<(u32, ValType)>]) -> (Vec<Vec<(u32, ValType)>>, Vec<usize>) {
    let mut groups: Vec<Vec<(u32, ValType)>> = Vec::new();
    let mut group_of = Vec::new();
    for saved in site_saved {
        let group = groups
            .iter()
            .position(|group| group == saved)
            .unwrap_or_else(|| {
                groups.push(saved.clone());
                groups.len() - 1
            });
        group_of.push(group);
    }
    (groups, group_of)
}

/// Runs of saved sets whose restore functions come to at most `budget` bytes by estimate, or
/// none when one function would hold them all.
pub(super) fn chunks(
    groups: &[Vec<(u32, ValType)>],
    sites: usize,
    values: usize,
    budget: usize,
) -> Vec<Range<usize>> {
    let fixed = RESTORE_FUNCTION_BYTES + (sites + 2 * values) * BYTES_PER_ENTRY;
    let room = budget.saturating_sub(fixed).max(1);
    let mut chunks = Vec::new();
    let (mut start, mut size) = (0, 0);
    for (group, saved) in groups.iter().enumerate() {
        let bytes = RESTORE_BYTES + saved.len() * BYTES_PER_ENTRY;
        if size + bytes > room && group > start {
            chunks.push(start..group);
            (start, size) = (group, 0);
        }
        size += bytes;
    }
    chunks.push(start..groups.len());
    if chunks.len() < 2 {
        return Vec::new();
    }
    chunks
}

impl Emitter<'_, '_> {
    /// A split copy's restore prologue, up to its call of the resume body: on a rewind it pops
    /// the frame's record into the locals (the copy's entry restore, or a call of the restore
    /// function that holds the site's), then pushes every parameter and local.
    /// [`super::Prologue::finish`] adds the call. Only a rewind enters a copy, so the mode test
    /// has no hint.
    pub(super) fn prologue(&mut self) -> Result<(), RuntimeError> {
        self.open(BlockType::Empty, Label::Trap);
        self.ins(self.mode());
        self.ins(Instruction::If(BlockType::Empty));
        self.labels.push(Label::Check);
        if self.chunks.is_empty() {
            self.entry_restore(0..self.plan.groups.len())?;
        } else {
            self.restore_calls();
        }
        self.close();
        self.push_values();
        Ok(())
    }

    /// A restore function: the restores of one run of saved sets, then every value returned.
    pub(super) fn restore_function(&mut self, chunk: u32) -> Result<(), RuntimeError> {
        self.open(BlockType::Empty, Label::Trap);
        self.entry_restore(self.chunks[chunk as usize].clone())?;
        self.push_values();
        self.ins(Instruction::Return);
        self.close();
        self.ins(Instruction::Unreachable);
        self.ins(Instruction::End);
        Ok(())
    }

    /// Picks the restore function of the recorded site's saved set and calls it with the
    /// frame's values.
    fn restore_calls(&mut self) {
        let chunks = self.chunks;
        let done = self.open(BlockType::Empty, Label::Check);
        let mut labels = alloc::vec![NONE; chunks.len()];
        for chunk in (0..chunks.len()).rev() {
            labels[chunk] = self.open(BlockType::Empty, Label::Check);
        }
        let chunk_of = |group: usize| chunks.iter().position(|chunk| chunk.contains(&group));
        let depths: Vec<u32> = self
            .plan
            .group_of
            .iter()
            .map(|group| {
                chunk_of(*group).map_or(self.depth(TRAP), |chunk| self.depth(labels[chunk]))
            })
            .collect();
        self.branch_on_site(depths);
        for chunk in 0..chunks.len() as u32 {
            self.close();
            self.push_values();
            self.call_outlined(chunk);
            for local in (0..self.values).rev() {
                self.ins(Instruction::LocalSet(local));
            }
            self.ins(Instruction::Br(self.depth(done)));
        }
        self.close();
    }

    /// Pops the frame's record: the site in its trailer picks which saved set to restore. Sites
    /// with the same saved locals share one restore; a site outside `chunk`'s sets traps.
    pub(super) fn entry_restore(&mut self, chunk: Range<usize>) -> Result<(), RuntimeError> {
        let done = self.open(BlockType::Empty, Label::Check);
        let mut labels = alloc::vec![NONE; chunk.len()];
        for group in chunk.clone().rev() {
            labels[group - chunk.start] = self.open(BlockType::Empty, Label::Check);
        }
        let depths: Vec<u32> = self
            .plan
            .group_of
            .iter()
            .map(|group| {
                let label = chunk.contains(group).then(|| labels[group - chunk.start]);
                self.depth(label.unwrap_or(TRAP))
            })
            .collect();
        self.branch_on_site(depths);
        for group in chunk {
            self.close();
            let saved = self.plan.groups[group].clone();
            self.restore(&saved)?;
            self.ins(Instruction::Br(self.depth(done)));
        }
        self.close();
        Ok(())
    }

    /// Branches on the site in the top record's trailer.
    fn branch_on_site(&mut self, depths: Vec<u32>) {
        let trap = self.depth(TRAP);
        self.ins(Instruction::GlobalGet(self.shared.globals.top));
        self.ins(Instruction::I32Const(
            crate::abi::record::TRAILER_BYTES as i32,
        ));
        self.ins(Instruction::I32Sub);
        self.ins(Instruction::I32Load(runtime::memarg(0)));
        self.ins(Instruction::BrTable(Cow::Owned(depths), trap));
    }

    /// Pops a record with `saved`'s layout into those locals and the site local.
    fn restore(&mut self, saved: &[(u32, ValType)]) -> Result<(), RuntimeError> {
        let (_, restore) = self.shared.layout_helpers(&types_of(saved))?;
        self.ins(Instruction::I32Const(self.function_id as i32));
        self.ins(Instruction::Call(restore));
        self.ins(Instruction::LocalSet(self.plan.site_local));
        for (local, _) in saved.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        Ok(())
    }

    /// Pushes every value of the frame.
    pub(super) fn push_values(&mut self) {
        for local in 0..self.values {
            self.ins(Instruction::LocalGet(local));
        }
    }
}
