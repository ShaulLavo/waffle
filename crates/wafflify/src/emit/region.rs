//! Emission of outlined regions (see [`crate::outline`]): the call that replaces a region's
//! items in its caller, and the region function itself.

use super::{CALL, CALL_INDEX_BYTES, Emitter, Label, NONE};
use crate::outline::{Exit, Measure};
use crate::runtime::{RuntimeError, zero};
use alloc::borrow::Cow;
use alloc::vec;
use alloc::vec::Vec;
use wasm_encoder::{BlockType, Instruction};

/// A route target: an item, or a region's items as one.
#[derive(Clone, Copy)]
pub(super) enum Target {
    Item(crate::ir::Item),
    Region(u32),
}

impl Emitter<'_, '_> {
    /// Records an offset when this body measures itself for outlining: the offset once
    /// instrumented, so the measured sizes include what instrumentation adds.
    pub(super) fn mark(&mut self, record: impl FnOnce(&mut Measure, u32)) {
        let at = (self.out.byte_len() + self.grown) as u32;
        if let Some(measure) = self.measure.as_mut() {
            record(measure, at);
        }
    }

    /// The region that starts at this item, other than the one being emitted.
    pub(super) fn region_at(&self, node: u32, arm: u32, item: usize) -> Option<u32> {
        self.outline
            .at(node, arm, item)
            .filter(|region| Some(*region) != self.region)
    }

    /// A region's items in its caller: close its route block (in a rewind body), call it with
    /// the frame's values, return when it captured, take the values back and branch to its
    /// exit.
    pub(super) fn call_region(&mut self, region: u32) -> Result<(), RuntimeError> {
        let data = &self.outline.regions[region as usize];
        let (sites, exits, ends_unreachable) =
            (data.sites, data.exits.clone(), data.ends_unreachable);
        if sites > 0 && self.copy {
            self.close();
        }
        self.push_values();
        self.call_outlined(region);
        if sites > 0 {
            self.if_mode();
            self.labels.push(Label::Check);
            self.return_zeros()?;
            self.close();
        }
        let code = self.values;
        if !exits.is_empty() {
            self.ins(Instruction::LocalSet(code));
        }
        for local in (0..self.values).rev() {
            self.ins(Instruction::LocalSet(local));
        }
        let returns = self.ir.results.len() as u32;
        if exits.contains(&Exit::Root) {
            for result in (0..returns).rev() {
                self.ins(Instruction::LocalSet(code + 1 + result));
            }
        }
        self.dispatch(&exits);
        if ends_unreachable {
            self.ins(Instruction::Unreachable);
        }
        Ok(())
    }

    /// Calls this function's outlined function `number`, whose index is written once it is
    /// placed, as five bytes: sized at its widest.
    pub(super) fn call_outlined(&mut self, number: u32) {
        self.out.raw([CALL]);
        self.calls.push((self.out.byte_len(), number));
        self.out.raw([0; CALL_INDEX_BYTES]);
        self.widest += 1;
    }

    /// Branches on a region's exit code: 0 falls through, `k + 1` goes to exit `k`, a return
    /// with the function's results.
    fn dispatch(&mut self, exits: &[Exit]) {
        if exits.is_empty() {
            return;
        }
        let code = self.values;
        let fall = self.open(BlockType::Empty, Label::Check);
        let mut labels = vec![NONE; exits.len()];
        for exit in (0..exits.len()).rev() {
            labels[exit] = self.open(BlockType::Empty, Label::Check);
        }
        self.ins(Instruction::LocalGet(code));
        let depths: Vec<u32> = core::iter::once(fall)
            .chain(labels.iter().copied())
            .map(|label| self.depth(label))
            .collect();
        let default = self.depth(fall);
        self.ins(Instruction::BrTable(Cow::Owned(depths), default));
        for exit in exits {
            self.close();
            if *exit == Exit::Root {
                for result in 0..self.ir.results.len() as u32 {
                    self.ins(Instruction::LocalGet(code + 1 + result));
                }
            }
            self.ins(Instruction::Br(self.exit_depth(*exit)));
        }
        self.close();
    }

    /// A region function: exit blocks around the region's items, each followed by its return.
    /// In a rewind body it routes into the region's items first.
    ///
    /// ```wat
    /// block $trap
    ///   block $captured
    ///     block $exit_n ... block $exit_1    ;; a return's exit block yields the results
    ///       <route blocks and check> <items>
    ///       <values> (i32.const 0) return
    ///     end <values> (i32.const 1) return ...
    ///   end
    ///   <zeros> return                       ;; a capture inside branches to $captured
    /// end
    /// unreachable
    /// ```
    pub(super) fn region_body(&mut self, region: u32) -> Result<(), RuntimeError> {
        self.region = Some(region);
        let data = &self.outline.regions[region as usize];
        let (node, arm, start, end) = (data.node, data.arm, data.start, data.end);
        let exits = data.exits.clone();
        self.open(BlockType::Empty, Label::Trap);
        let captured = self.open(BlockType::Empty, Label::Check);
        self.captured_label = captured;
        self.exit_label = vec![NONE; exits.len()];
        for (exit, target) in exits.iter().enumerate().rev() {
            let ty = if *target == Exit::Root {
                let results = self.ir.results.clone();
                self.block_type(&[], &results)?
            } else {
                BlockType::Empty
            };
            self.exit_label[exit] = self.open(ty, Label::Exit);
        }
        if self.copy {
            let targets = self.targets(node, arm, start as usize, end as usize);
            for target in targets.iter().rev() {
                self.open_target(*target)?;
            }
            let first = self.outline.regions[region as usize].first_site;
            if !targets.is_empty() {
                self.region_check(first, &targets);
            }
        }
        self.walk((node, arm), start as usize, end as usize, true)?;
        self.region_return(&exits, None)?;
        for exit in 0..exits.len() {
            self.close();
            self.region_return(&exits, Some(exit))?;
        }
        self.close();
        self.captured_label = NONE;
        self.return_zeros()?;
        self.close();
        self.ins(Instruction::Unreachable);
        self.ins(Instruction::End);
        Ok(())
    }

    /// The routing check at a region function's start: on a rewind, branch to the target that
    /// holds the recorded site.
    fn region_check(&mut self, first: u32, targets: &[Target]) {
        let region = self.region.map_or(0, |region| region as usize);
        let count = self.outline.regions[region].sites;
        let mut labels = vec![NONE; count as usize];
        let mut assign = |first_site: u32, sites: u32, label: u32| {
            for site in first_site..first_site + sites {
                if let Some(slot) = labels.get_mut((site - first) as usize) {
                    *slot = label;
                }
            }
        };
        for target in targets {
            self.target_ranges(*target, &mut assign);
        }
        self.checks += 1;
        self.if_mode();
        self.labels.push(Label::Check);
        self.route(first, &labels);
        self.close();
    }

    /// Returns from a region function: the function's results when it can return (zeros unless
    /// this is the return exit, whose block yields them), the frame's values, and the exit code.
    fn region_return(&mut self, exits: &[Exit], exit: Option<usize>) -> Result<(), RuntimeError> {
        let returning = exit.is_some_and(|exit| exits[exit] == Exit::Root);
        if exits.contains(&Exit::Root) && !returning {
            for ty in self.ir.results.clone() {
                self.ins(zero(ty)?);
            }
        }
        self.push_values();
        if !exits.is_empty() {
            let code = exit.map_or(0, |exit| exit + 1);
            self.ins(Instruction::I32Const(code as i32));
        }
        self.ins(Instruction::Return);
        Ok(())
    }
}
