//! Liveness of locals at sites (S4 §4.4 step 3).
//!
//! A control-flow graph is built from the structured body while it is walked, and a backwards
//! dataflow fixpoint computes the locals live into each basic block. A site ends its block, so
//! the locals live after it are the union of what its successors need.
//!
//! The approximation is conservative, never optimistic:
//! - Exceptional edges: every call, `throw` and `throw_ref` inside a `try_table` gets an edge to
//!   every catch target of every enclosing `try_table`, whatever the tag. Calls outside any
//!   `try_table` propagate exceptions out of the function and add no edge.
//! - Branches into dead code are kept, and dead code's uses count.
//! - If a function's graph is too large to solve within [`MAX_SOLVE_WORDS`] or [`MAX_SOLVE_WORK`],
//!   or the module's [`SolveBudget`] is spent, every local is treated as live at every site.

use alloc::vec;
use alloc::vec::Vec;

/// The largest `blocks × ⌈locals / 64⌉` one solve allocates, for the live-in sets and again for
/// the sets it returns: 2 × 8 MiB. Functions are solved one at a time, so this bounds the
/// module's peak as well, on the `wasm32` build too. The largest measured input, bun.wasm,
/// peaks at about 26 thousand words.
pub const MAX_SOLVE_WORDS: usize = 1 << 20;
/// The most word operations the solver performs for one function.
pub const MAX_SOLVE_WORK: u64 = 1 << 29;
/// The most word operations the solver performs for a whole module. Once it is spent, every
/// remaining function counts every local as live, so input that repeats a function near the
/// per-function limit can't multiply the work. bun.wasm takes about 12 million.
pub const MAX_MODULE_SOLVE_WORK: u64 = 1 << 31;

/// The module's solver budget, shared by every function's solve.
pub struct SolveBudget {
    remaining: u64,
    /// Word operations performed so far.
    pub spent: u64,
    /// The largest `blocks × ⌈locals / 64⌉` any solve allocated.
    pub peak_words: u64,
}

impl Default for SolveBudget {
    fn default() -> Self {
        SolveBudget::new(MAX_MODULE_SOLVE_WORK)
    }
}

impl SolveBudget {
    pub fn new(work: u64) -> SolveBudget {
        SolveBudget {
            remaining: work,
            spent: 0,
            peak_words: 0,
        }
    }

    fn charge(&mut self, work: u64) {
        self.remaining = self.remaining.saturating_sub(work);
        self.spent += work;
    }
}

const BITS: usize = u64::BITS as usize;
const ENTRY: u32 = 0;
const EXIT: u32 = 1;

#[derive(Default)]
struct Block {
    /// Locals read before any write in this block.
    uses: Vec<u32>,
    /// Locals written in this block.
    defs: Vec<u32>,
    successors: Vec<u32>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FrameKind {
    Function,
    Block,
    Loop,
    If { condition: u32, has_else: bool },
    TryTable,
}

struct Frame {
    kind: FrameKind,
    /// Where a branch to this frame's label goes: a loop's header or the block after `end`.
    branch: u32,
    /// The block after `end`.
    end: u32,
    /// For a `try_table`: the blocks its catch clauses land in.
    catches: Vec<u32>,
}

/// Builds the graph while the function is walked. Branch depths are validated by the caller's
/// validator before they reach here; an out-of-range depth is ignored, not trusted.
pub struct CfgBuilder {
    blocks: Vec<Block>,
    current: u32,
    frames: Vec<Frame>,
    /// Scratch: which locals the current block has defined.
    defined: Vec<u64>,
    /// The block each site ends.
    sites: Vec<u32>,
    locals: u32,
}

impl CfgBuilder {
    pub fn new(locals: u32) -> CfgBuilder {
        let words = (locals as usize).div_ceil(BITS);
        let mut builder = CfgBuilder {
            blocks: Vec::new(),
            current: ENTRY,
            frames: Vec::new(),
            defined: vec![0; words],
            sites: Vec::new(),
            locals,
        };
        builder.new_block();
        builder.new_block();
        builder.frames.push(Frame {
            kind: FrameKind::Function,
            branch: EXIT,
            end: EXIT,
            catches: Vec::new(),
        });
        builder
    }

    fn new_block(&mut self) -> u32 {
        self.blocks.push(Block::default());
        self.blocks.len() as u32 - 1
    }

    fn edge(&mut self, from: u32, to: u32) {
        self.blocks[from as usize].successors.push(to);
    }

    /// Ends the current block and continues in `next`.
    fn switch_to(&mut self, next: u32) {
        for &local in &self.blocks[self.current as usize].defs {
            self.defined[local as usize / BITS] = 0;
        }
        self.current = next;
    }

    /// Ends the current block after an unconditional transfer; what follows is unreachable.
    fn dead_end(&mut self) {
        let next = self.new_block();
        self.switch_to(next);
    }

    fn label(&self, depth: u32) -> Option<u32> {
        let index = self.frames.len().checked_sub(1 + depth as usize)?;
        Some(self.frames[index].branch)
    }

    fn exceptional_edges(&mut self) {
        let targets: Vec<u32> = self
            .frames
            .iter()
            .flat_map(|frame| frame.catches.iter().copied())
            .collect();
        for target in targets {
            self.edge(self.current, target);
        }
    }

    fn in_try_table(&self) -> bool {
        self.frames
            .iter()
            .any(|frame| frame.kind == FrameKind::TryTable)
    }

    pub fn local_get(&mut self, local: u32) {
        if local >= self.locals {
            return;
        }
        let (word, bit) = (local as usize / BITS, local as usize % BITS);
        if self.defined[word] & (1 << bit) == 0 {
            self.blocks[self.current as usize].uses.push(local);
        }
    }

    pub fn local_set(&mut self, local: u32) {
        if local >= self.locals {
            return;
        }
        let (word, bit) = (local as usize / BITS, local as usize % BITS);
        if self.defined[word] & (1 << bit) == 0 {
            self.defined[word] |= 1 << bit;
            self.blocks[self.current as usize].defs.push(local);
        }
    }

    pub fn block(&mut self) {
        let end = self.new_block();
        self.frames.push(Frame {
            kind: FrameKind::Block,
            branch: end,
            end,
            catches: Vec::new(),
        });
    }

    pub fn try_table(&mut self, catch_depths: &[u32]) {
        // Catch labels name the frames outside the try_table, so resolve them before pushing it.
        let catches = catch_depths
            .iter()
            .filter_map(|depth| self.label(*depth))
            .collect();
        let end = self.new_block();
        self.frames.push(Frame {
            kind: FrameKind::TryTable,
            branch: end,
            end,
            catches,
        });
    }

    pub fn loop_(&mut self) {
        let header = self.new_block();
        let end = self.new_block();
        self.edge(self.current, header);
        self.switch_to(header);
        self.frames.push(Frame {
            kind: FrameKind::Loop,
            branch: header,
            end,
            catches: Vec::new(),
        });
    }

    pub fn if_(&mut self) {
        let condition = self.current;
        let then = self.new_block();
        let end = self.new_block();
        self.edge(condition, then);
        self.switch_to(then);
        self.frames.push(Frame {
            kind: FrameKind::If {
                condition,
                has_else: false,
            },
            branch: end,
            end,
            catches: Vec::new(),
        });
    }

    pub fn else_(&mut self) {
        let Some(frame) = self.frames.last() else {
            return;
        };
        let FrameKind::If { condition, .. } = frame.kind else {
            return;
        };
        let end = frame.end;
        self.edge(self.current, end);
        let otherwise = self.new_block();
        self.edge(condition, otherwise);
        self.switch_to(otherwise);
        if let Some(frame) = self.frames.last_mut() {
            frame.kind = FrameKind::If {
                condition,
                has_else: true,
            };
        }
    }

    pub fn end(&mut self) {
        let Some(frame) = self.frames.pop() else {
            return;
        };
        if let FrameKind::If {
            condition,
            has_else: false,
        } = frame.kind
        {
            self.edge(condition, frame.end);
        }
        self.edge(self.current, frame.end);
        self.switch_to(frame.end);
    }

    pub fn br(&mut self, depth: u32) {
        if let Some(target) = self.label(depth) {
            self.edge(self.current, target);
        }
        self.dead_end();
    }

    pub fn br_if(&mut self, depth: u32) {
        if let Some(target) = self.label(depth) {
            self.edge(self.current, target);
        }
        let next = self.new_block();
        self.edge(self.current, next);
        self.switch_to(next);
    }

    /// `br_table`, and `br_on_*` forms that may or may not branch, pass every target here.
    pub fn br_table(&mut self, depths: impl Iterator<Item = u32>) {
        for depth in depths {
            if let Some(target) = self.label(depth) {
                self.edge(self.current, target);
            }
        }
        self.dead_end();
    }

    pub fn return_(&mut self) {
        self.edge(self.current, EXIT);
        self.dead_end();
    }

    pub fn unreachable(&mut self) {
        self.dead_end();
    }

    pub fn throw(&mut self) {
        self.exceptional_edges();
        self.dead_end();
    }

    /// A call. A site ends its block so its live-out set can be read; any other call ends its
    /// block only inside a `try_table`, where it has exceptional successors.
    pub fn call(&mut self, site: bool) {
        if !site && !self.in_try_table() {
            return;
        }
        if site {
            self.sites.push(self.current);
        }
        self.exceptional_edges();
        let next = self.new_block();
        self.edge(self.current, next);
        self.switch_to(next);
    }

    /// Solves liveness and returns the locals live after each site, in site order, or `None`
    /// when the graph is over the solver's limits or the module's budget is spent.
    pub fn solve(self, budget: &mut SolveBudget) -> Option<Vec<Vec<u64>>> {
        let words = (self.locals as usize).div_ceil(BITS);
        let count = self.blocks.len();
        let allocated = count.checked_mul(words)?;
        if allocated > MAX_SOLVE_WORDS {
            return None;
        }
        let limit = MAX_SOLVE_WORK.min(budget.remaining);
        // Every block's live-in set is read at least once, so a solve whose sets alone exceed
        // the work left can only fail. Refuse it before allocating them.
        if allocated as u64 > limit {
            return None;
        }
        budget.peak_words = budget.peak_words.max(allocated as u64);
        let mut predecessors: Vec<Vec<u32>> = vec![Vec::new(); count];
        for (block, data) in self.blocks.iter().enumerate() {
            for &successor in &data.successors {
                predecessors[successor as usize].push(block as u32);
            }
        }
        let mut live_in = vec![0u64; count * words];
        let mut scratch = vec![0u64; words];
        let mut queued = vec![true; count];
        let mut worklist: Vec<u32> = (0..count as u32).collect();
        let mut work: u64 = 0;
        while let Some(block) = worklist.pop() {
            queued[block as usize] = false;
            let data = &self.blocks[block as usize];
            self.live_out(block, &live_in, &mut scratch);
            transfer(data, &mut scratch);
            work +=
                (words * (data.successors.len() + 1) + data.defs.len() + data.uses.len()) as u64;
            if work > limit {
                budget.charge(work);
                return None;
            }
            let stored = &mut live_in[block as usize * words..][..words];
            if stored == scratch.as_slice() {
                continue;
            }
            stored.copy_from_slice(&scratch);
            for &predecessor in &predecessors[block as usize] {
                if !core::mem::replace(&mut queued[predecessor as usize], true) {
                    worklist.push(predecessor);
                }
            }
        }
        budget.charge(work);
        let site_live_out = |block: &u32| {
            let mut out = vec![0u64; words];
            self.live_out(*block, &live_in, &mut out);
            out
        };
        Some(self.sites.iter().map(site_live_out).collect())
    }

    /// Writes the union of `block`'s successors' live-in sets into `out`.
    fn live_out(&self, block: u32, live_in: &[u64], out: &mut [u64]) {
        let words = out.len();
        out.fill(0);
        for &successor in &self.blocks[block as usize].successors {
            let live = &live_in[successor as usize * words..][..words];
            for (out, live) in out.iter_mut().zip(live) {
                *out |= live;
            }
        }
    }
}

/// Turns a block's live-out set into its live-in set: kill its definitions, add its uses.
/// Uses are only those read before any write in the block, so the order is sound.
fn transfer(block: &Block, set: &mut [u64]) {
    for &local in &block.defs {
        set[local as usize / BITS] &= !(1 << (local as usize % BITS));
    }
    for &local in &block.uses {
        set[local as usize / BITS] |= 1 << (local as usize % BITS);
    }
}

/// Whether `local` is set in a bitset.
pub fn contains(set: &[u64], local: u32) -> bool {
    set.get(local as usize / BITS)
        .is_some_and(|word| word & (1 << (local as usize % BITS)) != 0)
}
