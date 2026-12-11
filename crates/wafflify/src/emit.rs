//! Emission of one closure function (S4 §4.4 steps 1–7) as two bodies.
//!
//! The **normal body** is the input body with a capture after each site:
//! `global.get $mode; if; <save the site's live locals>; return; end`, hinted not taken. It has
//! no routing, so fork-free code pays only for those tests. Values beneath a site and beneath a
//! construct that holds one are copied to temporaries (they stay on the stack too), so the
//! capture can save them.
//!
//! A small function's normal body may take the **compact** capture form instead: every site
//! saves one layout, the union of the sites' saved sets, and its capture is
//! `i32.const <site>; global.get $mode; br_if $capture; drop`, hinted not taken. One epilogue
//! after the body saves the record and returns typed zeros:
//!
//! ```wat
//! block $capture (result i32)
//!   <body, with a compact capture after each site>
//!   return
//! end
//! <local.get each local of the union>  i32.const <function ID>  call $save  <typed zeros>
//! ```
//!
//! The rewind copy restores the same union layout. A local the union restores at a site where it
//! is dead gets back the value the frame held, which nothing reads. The pass keeps the compact
//! form when its normal body is smaller than the per-site form's and, once instrumented, at most
//! [`crate::INLINING_MAX_BODY_BYTES`]: V8 inlines no callee larger than that, and
//! the per-site captures push many small functions over it.
//!
//! The **rewind copy** runs only on a rewind, and from then on until its frame returns. It pops
//! its frame's record, routes to the recorded site and calls the callee's copy there; its other
//! calls go to normal bodies. Its body is
//!
//! ```wat
//! block $trap                 ;; the routing default
//!   block $body (result R*)
//!     <body, with route blocks, routing checks, split sites and captures>
//!   end
//!   return
//! end
//! unreachable
//! ```
//!
//! Both bodies number sites and lay out each site's record the same way, so a frame captured in
//! either is restored by the copy.
//!
//! A copy whose encoded body is over the split threshold is **split** so the body a resumed frame
//! runs in stays under an engine's optimizing-tier size cutoff. The copy's slot then holds a
//! restore prologue: it pops the frame's record into its locals (the copy's entry restore) and
//! calls the **resume body** with every parameter and local. The resume body is the copy without
//! the entry restore, taking those values as parameters, so its local indices are the copy's. A
//! frame captured in it records the function's ID, so the next rewind enters the prologue.
//!
//! A normal or resume body still over the outline threshold is **outlined** (see
//! [`crate::outline`]), and a prologue over it calls **restore functions** that each hold the
//! restores of some saved sets (see `restore`). Capture records are the same either way.
//!
//! Every arm with route targets opens its route blocks at its start, last target outermost.
//! A site is a target with two blocks (`$after_k`, `$rw_k`); a construct that holds a site is a
//! target with one (`$rw`), or for an `if`, a join block and one trampoline per routed arm. A
//! `block` or `try_table` that opens an arm and holds a site shares the arm's program point, so
//! its body joins the arm's check (a merge chain), and the check sits in the innermost arm of
//! the chain. The function body's check also carries the entry restore.
//!
//! Normalization keeps every route boundary at an empty operand stack:
//! - values beneath a site's arguments are spilled right before the call (the arguments go
//!   through temporaries) and reloaded after the post-call check;
//! - values beneath a routed construct are spilled before its route block ends and reloaded
//!   right after, before the construct. Those temporaries are read on the route, so every site
//!   inside the construct saves them;
//! - the parameters of a routed `block`, `if` or `try_table` are spilled before it and reloaded
//!   at the start of each arm, after the arm's check;
//! - a routed `if` keeps its condition in a temporary, which the trampolines set on a route.
//!
//! Temporaries are allocated with a stack discipline, so a temporary that holds a value across a
//! construct or a call is never reused inside it.
//!
//! The walk keeps its own stack, so deeply nested input can't exhaust the native stack.

use crate::hints::NOT_TAKEN;
use crate::interrupt::Growth;
use crate::ir::{FunctionIr, Item, Kind, Node, Site};
use crate::module::Callee;
use crate::outline::{self, Exit, Frame, Measure, Outline};
use crate::runtime::{self, RuntimeError, Shared, encode_type, zero};
use crate::transform::over_cutoff;
use alloc::borrow::Cow;
use alloc::collections::BTreeMap;
use alloc::vec;
use alloc::vec::Vec;
use core::ops::Range;
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasm_encoder::{BlockType, BranchHint, Encode, Function, Instruction};
use wasmparser::{Operator, ValType};

mod region;
mod restore;
use region::Target;
use restore::groups;

/// Maps the input's function indices to the output's.
pub struct Remap {
    /// The suspend import's index in the input.
    pub suspend: u32,
    /// The leaf function's index in the output.
    pub leaf: u32,
}

impl Remap {
    pub fn function(&self, function: u32) -> u32 {
        match function.cmp(&self.suspend) {
            core::cmp::Ordering::Less => function,
            core::cmp::Ordering::Equal => self.leaf,
            core::cmp::Ordering::Greater => function - 1,
        }
    }
}

impl Reencode for Remap {
    type Error = core::convert::Infallible;

    fn function_index(
        &mut self,
        function: u32,
    ) -> Result<u32, wasm_encoder::reencode::Error<Self::Error>> {
        Ok(Remap::function(self, function))
    }
}

/// Rank of a saved value type, so layouts sort into a canonical order and functions share
/// helpers.
pub fn type_rank(ty: ValType) -> u8 {
    match ty {
        ValType::I32 => 0,
        ValType::I64 => 1,
        ValType::F32 => 2,
        ValType::F64 => 3,
        ValType::V128 => 4,
        ValType::Ref(_) => 5,
    }
}

/// Temporaries for one site's normalization. Empty unless values sit beneath its arguments.
#[derive(Default)]
struct SiteTemps {
    args: Vec<u32>,
    beneath: Vec<u32>,
    results: Vec<u32>,
}

/// Temporaries for one routed construct.
#[derive(Default)]
struct NodeTemps {
    condition: Option<u32>,
    params: Vec<u32>,
    outer: Vec<u32>,
}

/// A pool of temporaries per value type, allocated with a stack discipline.
struct Temps {
    base: u32,
    types: Vec<ValType>,
    free: BTreeMap<u8, Vec<u32>>,
}

impl Temps {
    fn alloc(&mut self, ty: ValType) -> u32 {
        let key = temp_key(ty);
        let reused = self.free.get_mut(&key).and_then(Vec::pop);
        reused.unwrap_or_else(|| {
            self.types.push(ty);
            self.base + self.types.len() as u32 - 1
        })
    }

    fn alloc_all(&mut self, types: &[ValType]) -> Vec<u32> {
        types.iter().map(|ty| self.alloc(*ty)).collect()
    }

    fn release(&mut self, locals: &[u32]) {
        for &local in locals.iter().rev() {
            let ty = self.types[(local - self.base) as usize];
            self.free.entry(temp_key(ty)).or_default().push(local);
        }
    }
}

/// Pool key: numeric types by rank; reference types by their heap type.
fn temp_key(ty: ValType) -> u8 {
    match ty {
        ValType::Ref(reference) => match reference.heap_type() {
            wasmparser::HeapType::Abstract {
                ty: wasmparser::AbstractHeapType::Func,
                ..
            } => 10,
            wasmparser::HeapType::Abstract {
                ty: wasmparser::AbstractHeapType::Extern,
                ..
            } => 11,
            _ => 12,
        },
        other => type_rank(other),
    }
}

/// Route planning for one function.
struct Plan {
    /// Per node: its body joins its parent arm's check.
    merged: Vec<bool>,
    /// Per node and arm: the arm hosts a routing check (the innermost arm of a chain with a site).
    host: Vec<Vec<bool>>,
    /// Per node and arm: the head of its merge chain.
    head: Vec<Vec<(u32, u32)>>,
    /// Per node and arm: live sites in the arm's subtree, as (first ID, count).
    range: Vec<Vec<(u32, u32)>>,
    site_temps: Vec<SiteTemps>,
    node_temps: Vec<NodeTemps>,
    /// Per node: its parameters were spilled, so each arm reloads them.
    spilled_params: Vec<bool>,
    temps: Temps,
    site_local: u32,
    index_local: Option<u32>,
    /// Per site: the locals its capture saves (live after it, its spilled values beneath and
    /// the spilled outer values of the constructs around it), in layout order.
    site_saved: Vec<Vec<(u32, ValType)>>,
    /// The distinct saved sets, each restored once by the entry restore, and each site's.
    groups: Vec<Vec<(u32, ValType)>>,
    group_of: Vec<usize>,
}

/// How a normal body captures a frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Capture {
    /// Each site saves its own set, inline after the site.
    PerSite,
    /// Every site saves the union of the sets through one epilogue.
    Compact,
}

/// The most values the compact form's one layout may hold; a function whose union is larger
/// keeps the per-site form. Every site saves the whole union, so a large union makes each
/// capture store values its own site doesn't need. 64 bounds that at 64 stores per capture and
/// one union record at 1 KiB even when every value is a `v128`; a function with a wider union
/// keeps the per-site form, which saves only what each site needs.
const COMPACT_LAYOUT_MAX_VALUES: usize = 64;

impl Plan {
    /// Every site saves the union of the sites' sets. False, with the plan unchanged, when the
    /// union is over [`COMPACT_LAYOUT_MAX_VALUES`].
    fn share(&mut self) -> bool {
        let mut union: Vec<(u32, ValType)> = self.site_saved.iter().flatten().copied().collect();
        union.sort_by_key(|(local, ty)| (type_rank(*ty), *local));
        union.dedup();
        if union.len() > COMPACT_LAYOUT_MAX_VALUES {
            return false;
        }
        self.site_saved = vec![union; self.site_saved.len()];
        (self.groups, self.group_of) = groups(&self.site_saved);
        true
    }
}

/// Where the rewind copies are.
pub struct Copies {
    /// Function index of the first copy; a closure function's copy is at `base + ordinal`.
    pub base: u32,
    /// Ordinal of each defined closure function, by input function index.
    pub ordinal: BTreeMap<u32, u32>,
    /// The table of copies, by ordinal, for rewinding through an indirect site.
    pub table: u32,
}

/// A function's rewind path: its copy, whole or split.
pub enum Rewind {
    /// The copy, in the copy's slot, with its mode-test hints.
    Whole(Patched),
    Split(Split),
}

/// A copy over the split threshold.
pub struct Split {
    /// The copy's slot: the restore prologue, finished once the resume body's index is known.
    pub prologue: Prologue,
    /// The resume body's parameters: the function's parameters, then every local in index order.
    pub params: Vec<ValType>,
    pub resume: Patched,
}

/// A body whose calls of its function's outlined functions name each by its number until they
/// have indices.
pub struct Patched {
    pub body: Function,
    pub hints: Vec<BranchHint>,
    /// Each call's index operand: its offset in the body and the region number.
    pub calls: Vec<(usize, u32)>,
    /// The bytes instrumentation adds to the body ([`Growth`]).
    pub grown: usize,
    /// Index operands sized at their widest: each over-counts the instrumented body by at most
    /// 4 bytes.
    pub widest: u32,
}

impl Patched {
    /// A body that instrumentation doesn't grow.
    pub fn plain(body: Function) -> Patched {
        Patched {
            body,
            hints: Vec::new(),
            calls: Vec::new(),
            grown: 0,
            widest: 0,
        }
    }

    /// The body's bytes once instrumented. Its calls of outlined functions are sized as the
    /// five-byte operands the transform writes, which instrumentation writes shortest: the sum
    /// over-counts by at most 4 bytes for each of [`Patched::widest`], and never under-counts, so
    /// a body it sizes within a limit meets that limit.
    pub fn sized(&self) -> usize {
        self.body.byte_len() + self.grown
    }

    /// The encoded body with outlined function `r`'s calls naming function `first + r`.
    pub fn finish(self, first: u32) -> Vec<u8> {
        let mut bytes = self.body.into_raw_body();
        for (offset, region) in self.calls {
            let mut index = first + region;
            for (byte, slot) in bytes[offset..offset + CALL_INDEX_BYTES]
                .iter_mut()
                .enumerate()
            {
                let more = if byte + 1 < CALL_INDEX_BYTES { 0x80 } else { 0 };
                *slot = (index & 0x7f) as u8 | more;
                index >>= 7;
            }
        }
        bytes
    }
}

/// A function outlined from one of a function's bodies: a region (see [`outline`]) or a restore
/// function. It takes the frame's values and returns them.
pub struct Outlined {
    pub params: Vec<ValType>,
    pub results: Vec<ValType>,
    pub body: Patched,
}

/// A region call's index operand is a five-byte LEB128, so the index can be written last.
const CALL_INDEX_BYTES: usize = 5;
const CALL: u8 = 0x10;

/// A restore prologue up to its call of the resume body.
pub struct Prologue(Patched);

/// The one-byte instructions [`Prologue::finish`] appends after its call:
/// `return; end; unreachable; end`.
const FINISH_TAIL_BYTES: usize = 4;

/// What [`Prologue::finish`] appends, with the call's index at its widest:
/// `call $resume`, then [`FINISH_TAIL_BYTES`].
const FINISH_BYTES: usize = 1 + CALL_INDEX_BYTES + FINISH_TAIL_BYTES;

impl Prologue {
    /// The finished prologue's bytes once instrumented, with the resume body's index at its
    /// widest.
    pub fn sized(&self) -> usize {
        self.0.sized() + FINISH_BYTES
    }

    /// Index operands sized at their widest, the resume body's among them.
    pub fn widest(&self) -> u32 {
        self.0.widest + 1
    }

    /// The prologue calling the resume body at `resume`, and its restore functions from `first`.
    pub fn finish(self, resume: u32, first: u32) -> Vec<u8> {
        let mut out = self.0;
        for instruction in [
            Instruction::Call(resume),
            Instruction::Return,
            Instruction::End,
            Instruction::Unreachable,
            Instruction::End,
        ] {
            out.body.instruction(&instruction);
        }
        out.finish(first)
    }
}

/// What emission measured for one function.
pub struct Emitted {
    /// The normal body, with every mode test hinted not taken: fork-free runs never take one.
    pub function: Patched,
    pub rewind: Rewind,
    /// The functions outlined from the function's bodies, by number: the prologue's restore
    /// functions and the resume body's regions (the first `rewind_outlined`), then the normal
    /// body's regions.
    pub outlined: Vec<Outlined>,
    pub rewind_outlined: u32,
    /// The largest site layout.
    pub layout: Vec<ValType>,
    pub sites: u32,
    pub checks: u32,
    /// The function has more values than an outlined function may take as parameters
    /// ([`outline::MAX_FUNCTION_VALUES`]), so none of its bodies is split or outlined.
    pub wide: bool,
    /// The normal body has the compact capture form.
    pub compact: bool,
}

/// Labels the emitter can branch to.
#[derive(Clone, Copy)]
enum Label {
    Trap,
    Body,
    Node,
    After,
    Rewind,
    Route,
    Join,
    Trampoline,
    Check,
    /// A region function's exit: past it, the function returns the exit's code.
    Exit,
}

struct Emitter<'e, 'a> {
    ir: &'e FunctionIr<'a>,
    plan: &'e Plan,
    shared: &'e mut Shared,
    remap: &'e mut Remap,
    copies: &'e Copies,
    /// Emitting the rewind copy rather than the normal body.
    copy: bool,
    /// Emitting a split copy's resume body: its prologue restored the locals, so the entry check
    /// routes without an entry restore.
    resume: bool,
    function_id: u32,
    out: Function,
    labels: Vec<Label>,
    /// Per node: the index of its output label.
    node_label: Vec<u32>,
    after_label: Vec<u32>,
    rewind_label: Vec<u32>,
    route_label: Vec<u32>,
    join_label: Vec<u32>,
    trampoline_label: BTreeMap<(u32, u32), u32>,
    checks: u32,
    hints: Vec<BranchHint>,
    /// The resume body's regions; empty for every other body.
    outline: &'e Outline,
    /// Emitting this region's function.
    region: Option<u32>,
    /// A split copy's restore functions, as runs of its saved sets.
    chunks: &'e [Range<usize>],
    /// What a return from this body returns: the function's results, or a region function's.
    frame_results: Vec<ValType>,
    /// The frame's values: the parameters of a resume body and of a region function.
    values: u32,
    /// Per region: its route block.
    region_label: Vec<u32>,
    /// Per exit of the region being emitted: its exit block.
    exit_label: Vec<u32>,
    /// In a region function: the block whose end returns typed zeros after a capture.
    captured_label: u32,
    capture: Capture,
    /// The compact form's `$capture` block, which receives the site; `NONE` in the per-site
    /// form.
    capture_label: u32,
    /// Region calls whose index is written later, as (offset, region).
    calls: Vec<(usize, u32)>,
    /// The plain resume body records item and arm offsets for outlining.
    measure: Option<Measure>,
    growth: Growth,
    /// What instrumentation adds to the body so far, its entry's included.
    grown: usize,
    /// Index operands so far sized at their widest.
    widest: u32,
}

const NONE: u32 = u32::MAX;
/// The copy's outermost label: the routing default.
const TRAP: u32 = 0;
/// A record's function ID is its last word.
const FUNCTION_ID_FROM_TOP: i32 = 4;

fn is_target(ir: &FunctionIr<'_>, merged: &[bool], item: Item) -> bool {
    match item {
        Item::Site(_) => true,
        Item::Node(child) => ir.nodes[child as usize].has_site && !merged[child as usize],
        Item::Op(_) => false,
    }
}

fn arm_range(ir: &FunctionIr<'_>, node: usize, arm: usize) -> (u32, u32) {
    let mut first = u32::MAX;
    let mut count = 0;
    for item in &ir.nodes[node].arms[arm].items {
        match *item {
            Item::Site(site) => {
                first = first.min(site);
                count += 1;
            }
            Item::Node(child) => {
                let child = &ir.nodes[child as usize];
                if child.sites > 0 {
                    first = first.min(child.first_site);
                    count += child.sites;
                }
            }
            Item::Op(_) => {}
        }
    }
    (if count == 0 { 0 } else { first }, count)
}

fn plan(ir: &FunctionIr<'_>) -> Plan {
    let count = ir.nodes.len();
    let mut merged = vec![false; count];
    let mut spilled_params = vec![false; count];
    for (node, data) in ir.nodes.iter().enumerate() {
        spilled_params[node] = data.has_site && !data.params.is_empty();
        let Some((parent, arm)) = data.parent else {
            continue;
        };
        let parent_data = &ir.nodes[parent as usize];
        merged[node] = matches!(data.kind, Kind::Block | Kind::TryTable)
            && data.has_site
            && !data.dead
            && data.params.is_empty()
            && parent_data.params.is_empty()
            && parent_data.arms[arm as usize].items.first() == Some(&Item::Node(node as u32));
    }
    let mut head: Vec<Vec<(u32, u32)>> = ir
        .nodes
        .iter()
        .enumerate()
        .map(|(node, data)| {
            (0..data.arms.len() as u32)
                .map(|arm| (node as u32, arm))
                .collect()
        })
        .collect();
    let range: Vec<Vec<(u32, u32)>> = (0..count)
        .map(|node| {
            (0..ir.nodes[node].arms.len())
                .map(|arm| arm_range(ir, node, arm))
                .collect()
        })
        .collect();
    // Parents precede children in node order, so heads propagate in one pass.
    for node in 0..count {
        if merged[node]
            && let Some((parent, arm)) = ir.nodes[node].parent
        {
            head[node][0] = head[parent as usize][arm as usize];
        }
    }
    let host = (0..count)
        .map(|node| {
            (0..ir.nodes[node].arms.len())
                .map(|arm| {
                    let first = ir.nodes[node].arms[arm].items.first();
                    let leads_merge =
                        matches!(first, Some(Item::Node(child)) if merged[*child as usize]);
                    let (head_node, head_arm) = head[node][arm];
                    !leads_merge && range[head_node as usize][head_arm as usize].1 > 0
                })
                .collect()
        })
        .collect();
    let locals = ir.locals.len() as u32;
    let site_local = locals;
    let has_indirect = ir
        .sites
        .iter()
        .any(|site| matches!(site.callee, Callee::Indirect { .. }));
    let index_local = has_indirect.then_some(locals + 1);
    let mut temps = Temps {
        base: locals + 1 + u32::from(has_indirect),
        types: Vec::new(),
        free: BTreeMap::new(),
    };
    let mut site_temps: Vec<SiteTemps> = ir.sites.iter().map(|_| SiteTemps::default()).collect();
    let mut node_temps: Vec<NodeTemps> = ir.nodes.iter().map(|_| NodeTemps::default()).collect();
    let mut site_outer: Vec<Vec<u32>> = vec![Vec::new(); ir.sites.len()];
    allocate_temps(
        ir,
        &merged,
        &spilled_params,
        &mut temps,
        &mut site_temps,
        &mut node_temps,
        &mut site_outer,
    );
    let type_of = |local: u32| match local.checked_sub(temps.base) {
        Some(offset) => temps.types[offset as usize],
        None => ir.locals[local as usize],
    };
    let site_saved: Vec<Vec<(u32, ValType)>> = (0..ir.sites.len())
        .map(|site| {
            let mut saved: Vec<(u32, ValType)> = ir.site_live[site]
                .iter()
                .chain(&site_temps[site].beneath)
                .chain(&site_outer[site])
                .map(|local| (*local, type_of(*local)))
                .collect();
            saved.sort_by_key(|(local, ty)| (type_rank(*ty), *local));
            saved.dedup();
            saved
        })
        .collect();
    let (groups, group_of) = groups(&site_saved);
    Plan {
        merged,
        host,
        head,
        range,
        site_temps,
        node_temps,
        spilled_params,
        temps,
        site_local,
        index_local,
        site_saved,
        groups,
        group_of,
    }
}

/// Assigns temporaries in emission order: a routed construct's temporaries are held until it
/// ends, a site's beneath temporaries until they are reloaded.
fn allocate_temps(
    ir: &FunctionIr<'_>,
    merged: &[bool],
    spilled_params: &[bool],
    temps: &mut Temps,
    site_temps: &mut [SiteTemps],
    node_temps: &mut [NodeTemps],
    site_outer: &mut [Vec<u32>],
) {
    let mut stack: Vec<(u32, u32, usize)> = vec![(0, 0, 0)];
    while let Some(&(node, arm, item)) = stack.last() {
        let data = &ir.nodes[node as usize];
        let Some(&current) = data.arms[arm as usize].items.get(item) else {
            stack.pop();
            if (arm as usize) + 1 < data.arms.len() {
                stack.push((node, arm + 1, 0));
                continue;
            }
            release_construct(temps, &node_temps[node as usize]);
            continue;
        };
        if let Some(top) = stack.last_mut() {
            top.2 += 1;
        }
        match current {
            Item::Op(_) => {}
            Item::Site(site) => {
                site_outer[site as usize] = stack
                    .iter()
                    .flat_map(|(node, _, _)| node_temps[*node as usize].outer.iter().copied())
                    .collect();
                let assigned = &mut site_temps[site as usize];
                assign_site_temps(&ir.sites[site as usize], temps, assigned);
            }
            Item::Node(child) => {
                if is_target(ir, merged, current) {
                    let spilled = spilled_params[child as usize];
                    let assigned = &mut node_temps[child as usize];
                    assign_node_temps(&ir.nodes[child as usize], spilled, temps, assigned);
                }
                stack.push((child, 0, 0));
            }
        }
    }
}

/// A construct's end releases its temporaries. A route writes an `if`'s condition in a
/// trampoline, so it is held for the whole `if`: no temporary restored inside the `if` may share
/// its local.
fn release_construct(temps: &mut Temps, held: &NodeTemps) {
    let mut release: Vec<u32> = held.condition.into_iter().collect();
    release.extend_from_slice(&held.params);
    release.extend_from_slice(&held.outer);
    temps.release(&release);
}

/// A site with values beneath its arguments holds them in temporaries across the call, with its
/// arguments and results in temporaries of their own while they are reordered.
fn assign_site_temps(info: &Site, temps: &mut Temps, assigned: &mut SiteTemps) {
    if info.beneath.is_empty() {
        return;
    }
    assigned.args = temps.alloc_all(&info.params);
    assigned.beneath = temps.alloc_all(&info.beneath);
    temps.release(&assigned.args);
    assigned.results = temps.alloc_all(&info.results);
    temps.release(&assigned.results);
    temps.release(&assigned.beneath);
}

/// A routed construct holds its condition (an `if`), its spilled parameters and the values
/// beneath it in temporaries until it ends.
fn assign_node_temps(node: &Node, spilled: bool, temps: &mut Temps, assigned: &mut NodeTemps) {
    if node.kind == Kind::If {
        assigned.condition = Some(temps.alloc(ValType::I32));
    }
    if spilled {
        assigned.params = temps.alloc_all(&node.params);
    }
    assigned.outer = temps.alloc_all(&node.outer);
}

/// Which body an [`Emitter`] writes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Body {
    Normal,
    Copy,
    /// A split copy's restore prologue.
    Prologue,
    /// A split copy's resume body.
    Resume,
    /// A region function outlined from the resume body.
    Region(u32),
    /// A region function outlined from the normal body.
    NormalRegion(u32),
    /// A restore function of a split copy's prologue.
    Restore(u32),
}

impl Body {
    /// The body of a region of this body.
    fn region(self, region: u32) -> Body {
        match self {
            Body::Normal => Body::NormalRegion(region),
            _ => Body::Region(region),
        }
    }
}

/// What one body's emission produced.
struct Out {
    body: Patched,
    checks: u32,
    measure: Option<Measure>,
}

/// When a copy is split and its resume body outlined. Every limit holds for the bodies once
/// instrumented: the pass sizes each candidate as its bytes plus what instrumentation adds to it.
#[derive(Clone, Copy)]
pub struct Thresholds {
    /// Split a copy whose body is over this many bytes.
    pub split_above: u32,
    /// Outline a resume body over this many bytes until every body is at most this size.
    pub outline_above: u32,
    /// The largest normal body the compact capture form may have, or `None` when the function
    /// can't get under it. The compact form is kept only when its normal body is also strictly
    /// smaller than the per-site form's.
    pub compact_up_to: Option<u32>,
    /// What instrumentation adds to each body.
    pub growth: Growth,
}

/// Attempts at outlining, each with a smaller budget, while a body is still over it.
const OUTLINE_ATTEMPTS: u32 = 4;
/// Attempts at outlining with a larger budget, each a LARGER_STEP-th larger, when none within
/// the budget meets it: up to 1.125^16, about 6.6 times the budget.
const LARGER_ATTEMPTS: u32 = 16;
const LARGER_STEP: usize = 8;

/// Emits one closure function, splitting its copy when the copy's encoded body is over the
/// split threshold and outlining the resume body when that is over the outline threshold.
/// Returns `None` when the function holds no live site and is left as it is.
pub fn function(
    ir: &FunctionIr<'_>,
    shared: &mut Shared,
    remap: &mut Remap,
    copies: &Copies,
    function_id: u32,
    thresholds: Thresholds,
) -> Result<Option<Emitted>, RuntimeError> {
    let Some(limit) = thresholds.compact_up_to else {
        return function_with(
            ir,
            shared,
            remap,
            copies,
            (function_id, thresholds),
            Capture::PerSite,
        );
    };
    let args = (function_id, thresholds);
    let mark = shared.mark();
    let Some(compact) = function_with(ir, shared, remap, copies, args, Capture::Compact)? else {
        return Ok(None);
    };
    let compact_bytes = compact.function.sized();
    shared.rollback(mark);
    let per_site = function_with(ir, shared, remap, copies, args, Capture::PerSite)?;
    let Some(per_site) = per_site else {
        return Ok(None);
    };
    if !compact_wins(compact_bytes, per_site.function.sized(), limit) {
        return Ok(Some(per_site));
    }
    shared.rollback(mark);
    function_with(ir, shared, remap, copies, args, Capture::Compact)
}

/// Whether a function keeps the compact form: its normal body is at most `limit` bytes once
/// instrumented and strictly smaller than the per-site form's.
fn compact_wins(compact_bytes: usize, per_site_bytes: usize, limit: u32) -> bool {
    compact_bytes <= limit as usize && compact_bytes < per_site_bytes
}

fn function_with(
    ir: &FunctionIr<'_>,
    shared: &mut Shared,
    remap: &mut Remap,
    copies: &Copies,
    (function_id, thresholds): (u32, Thresholds),
    capture: Capture,
) -> Result<Option<Emitted>, RuntimeError> {
    if ir.sites.is_empty() {
        return Ok(None);
    }
    let mut plan = plan(ir);
    let capture = match capture {
        Capture::Compact if plan.share() => Capture::Compact,
        _ => Capture::PerSite,
    };
    let mut values: Vec<ValType> = ir.locals.clone();
    values.push(ValType::I32);
    if plan.index_local.is_some() {
        values.push(ValType::I32);
    }
    values.extend_from_slice(&plan.temps.types);
    let mut locals = Vec::new();
    for (count, ty) in &ir.declared {
        locals.extend(core::iter::repeat_n(encode_type(*ty)?, *count as usize));
    }
    for ty in &values[ir.locals.len()..] {
        locals.push(encode_type(*ty)?);
    }
    // A body that calls regions keeps a region's exit code and the function's results here.
    let mut scratch = vec![wasm_encoder::ValType::I32];
    for ty in &ir.results {
        scratch.push(encode_type(*ty)?);
    }
    let mut layout: Vec<ValType> = Vec::new();
    let mut largest = 0;
    for saved in &plan.site_saved {
        let record = runtime::record_bytes(&types_of(saved))?;
        if record > largest {
            largest = record;
            layout = types_of(saved);
        }
    }
    let none = Outline::default();
    let mut emit = |body: Body, outline: &Outline, chunks: &[Range<usize>], measure: bool| {
        let declared = match body {
            Body::Normal if !outline.regions.is_empty() => {
                locals.iter().chain(&scratch).copied().collect()
            }
            Body::Normal | Body::Copy | Body::Prologue => locals.clone(),
            Body::Restore(_) => Vec::new(),
            Body::Resume if outline.regions.is_empty() => Vec::new(),
            Body::Resume | Body::Region(_) | Body::NormalRegion(_) => scratch.clone(),
        };
        let frame_results = match body {
            Body::Region(region) | Body::NormalRegion(region) => {
                outline.regions[region as usize].results(&values, &ir.results)
            }
            Body::Restore(_) => values.clone(),
            _ => ir.results.clone(),
        };
        let mut emitter = Emitter {
            ir,
            plan: &plan,
            shared: &mut *shared,
            remap: &mut *remap,
            copies,
            copy: !matches!(body, Body::Normal | Body::NormalRegion(_)),
            resume: matches!(body, Body::Resume | Body::Region(_)),
            function_id,
            out: Function::new_with_locals_types(declared),
            labels: Vec::new(),
            node_label: vec![NONE; ir.nodes.len()],
            after_label: vec![NONE; ir.sites.len()],
            rewind_label: vec![NONE; ir.sites.len()],
            route_label: vec![NONE; ir.nodes.len()],
            join_label: vec![NONE; ir.nodes.len()],
            trampoline_label: BTreeMap::new(),
            checks: 0,
            hints: Vec::new(),
            outline,
            region: None,
            chunks,
            frame_results,
            values: values.len() as u32,
            region_label: vec![NONE; outline.regions.len()],
            exit_label: Vec::new(),
            captured_label: NONE,
            capture,
            capture_label: NONE,
            calls: Vec::new(),
            measure: measure.then(|| Measure::new(ir)),
            growth: thresholds.growth,
            grown: thresholds.growth.entry as usize,
            widest: 0,
        };
        match body {
            Body::Prologue => emitter.prologue()?,
            Body::Restore(chunk) => emitter.restore_function(chunk)?,
            Body::Region(region) | Body::NormalRegion(region) => emitter.region_body(region)?,
            _ => emitter.body()?,
        }
        Ok(Out {
            body: Patched {
                body: emitter.out,
                hints: emitter.hints,
                calls: emitter.calls,
                grown: emitter.grown,
                widest: emitter.widest,
            },
            checks: emitter.checks,
            measure: emitter.measure,
        })
    };
    let frame = Frame {
        merged: &plan.merged,
        values: values.len(),
        returns: ir.results.len(),
        zeros: zero_bytes(&values)?,
        return_zeros: zero_bytes(&ir.results)?,
    };
    let outlinable = values.len() <= outline::MAX_FUNCTION_VALUES;
    let budget = Budget {
        limit: thresholds.outline_above as usize,
        entry: thresholds.growth.entry as usize,
    };
    let mut outlined = Vec::new();
    let copy = emit(Body::Copy, &none, &[], false)?;
    let checks = copy.checks;
    let over = copy.body.sized() > thresholds.split_above as usize;
    let rewind = if over && outlinable {
        let prologue = prologue(&mut emit, &plan, &values, budget, &mut outlined)?;
        let resume = outline_body(
            &mut emit,
            Body::Resume,
            (ir, &values, &frame),
            budget,
            &mut outlined,
        )?;
        Rewind::Split(Split {
            prologue,
            params: values.clone(),
            resume,
        })
    } else {
        Rewind::Whole(copy.body)
    };
    let rewind_outlined = outlined.len() as u32;
    let mut normal = emit(Body::Normal, &none, &[], false)?.body;
    let outline_normal = outlinable && normal.sized() > budget.limit;
    if outline_normal {
        normal = outline_body(
            &mut emit,
            Body::Normal,
            (ir, &values, &frame),
            budget,
            &mut outlined,
        )?;
    }
    Ok(Some(Emitted {
        function: normal,
        rewind,
        outlined,
        rewind_outlined,
        layout,
        sites: ir.sites.len() as u32,
        checks,
        wide: !outlinable,
        compact: capture == Capture::Compact && !outline_normal,
    }))
}

/// Emits one body: `(body, regions, restore functions, measure)`.
type Emit<'a> = dyn FnMut(Body, &Outline, &[Range<usize>], bool) -> Result<Out, RuntimeError> + 'a;

/// An outline limit, and what instrumentation adds at each body's entry.
#[derive(Clone, Copy)]
struct Budget {
    limit: usize,
    entry: usize,
}

impl Budget {
    /// The limit on what a body holds besides its entry.
    fn past_entry(&self) -> usize {
        self.limit.saturating_sub(self.entry)
    }
}

/// A split copy's restore prologue. One over `budget` calls restore functions, appended to
/// `outlined`, for its saved sets.
fn prologue(
    emit: &mut Emit<'_>,
    plan: &Plan,
    values: &[ValType],
    budget: Budget,
    outlined: &mut Vec<Outlined>,
) -> Result<Prologue, RuntimeError> {
    let none = Outline::default();
    let plain = Prologue(emit(Body::Prologue, &none, &[], false)?.body);
    let over = plain.sized() > budget.limit;
    let chunks = if over {
        restore::chunks(
            &plan.groups,
            plan.group_of.len(),
            values.len(),
            budget.past_entry(),
        )
    } else {
        Vec::new()
    };
    if chunks.is_empty() {
        return Ok(plain);
    }
    let base = outlined.len() as u32;
    let mut prologue = emit(Body::Prologue, &none, &chunks, false)?.body;
    renumber(&mut prologue, base);
    for chunk in 0..chunks.len() as u32 {
        let body = emit(Body::Restore(chunk), &none, &chunks, false)?.body;
        outlined.push(Outlined {
            params: Vec::from(values),
            results: Vec::from(values),
            body,
        });
    }
    Ok(Prologue(prologue))
}

/// Numbers a body's calls after the `base` functions already outlined from its function.
fn renumber(body: &mut Patched, base: u32) {
    for (_, number) in &mut body.calls {
        *number += base;
    }
}

/// A normal or resume body over `budget`, outlined: its regions are appended to `outlined`.
fn outline_body(
    emit: &mut Emit<'_>,
    plain: Body,
    function: (&FunctionIr<'_>, &[ValType], &Frame<'_>),
    budget: Budget,
    outlined: &mut Vec<Outlined>,
) -> Result<Patched, RuntimeError> {
    let none = Outline::default();
    let first = emit(plain, &none, &[], true)?;
    let largest = first.body.sized();
    let Some(measure) = first.measure.filter(|_| largest > budget.limit) else {
        return Ok(first.body);
    };
    debug_assert!(
        measure.nests(function.0, largest),
        "the measured arms don't nest in the emitted body"
    );
    let uncut = Attempt {
        body: first.body,
        regions: Vec::new(),
    };
    let score = Score::of(budget, largest, &[]);
    let Attempt {
        mut body,
        mut regions,
    } = search((score, uncut), budget, |target| {
        outline_within(emit, plain, function, &measure, (budget, target))
    })?;
    let base = outlined.len() as u32;
    renumber(&mut body, base);
    for region in &mut regions {
        renumber(&mut region.body, base);
    }
    outlined.extend(regions);
    Ok(body)
}

/// Chooses among the uncut body and its outlined attempts: `outline(target)` outlines it so each
/// body holds at most `target` bytes past its entry, or gives `None` when it cuts no region.
/// While the best is still over the budget by the emitted sizes, outlining runs again with a
/// smaller target. When none of those meets the budget, the regions can't be cut small enough to
/// hold their stubs, or their return paths leave no room for items worth cutting, so outlining
/// runs with larger targets until one meets its own. The attempt
/// with the best [`Score`] wins, the earlier one on a tie.
fn search<A>(
    uncut: (Score, A),
    budget: Budget,
    mut outline: impl FnMut(usize) -> Result<Option<(Score, A)>, RuntimeError>,
) -> Result<A, RuntimeError> {
    let mut best = uncut;
    let mut target = budget.past_entry();
    for _ in 0..OUTLINE_ATTEMPTS {
        let Some(attempt) = outline(target)? else {
            break;
        };
        best = better(best, attempt);
        let smaller = target * 3 / 4;
        if best.0.largest <= budget.limit || smaller == target {
            break;
        }
        target = smaller;
    }
    let mut target = budget.past_entry();
    for _ in 0..LARGER_ATTEMPTS {
        if best.0.largest <= budget.limit {
            break;
        }
        target += target.div_ceil(LARGER_STEP);
        let Some(attempt) = outline(target)? else {
            continue;
        };
        let met = attempt.0.largest <= target + budget.entry;
        best = better(best, attempt);
        if met {
            break;
        }
    }
    Ok(best.1)
}

/// `attempt` when its score is better than `best`'s, else `best`.
fn better<A>(best: (Score, A), attempt: (Score, A)) -> (Score, A) {
    if attempt.0 < best.0 {
        return attempt;
    }
    best
}

/// What an outlining attempt is ranked by, lower first: how many of its bodies are over the
/// optimizing tier's cutoff, then the size of its largest body.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Score {
    over: usize,
    largest: usize,
}

impl Score {
    /// The score of a body of `body` bytes past its entry and its `regions` of those bytes.
    fn of(budget: Budget, body: usize, regions: &[usize]) -> Score {
        let regions_over = regions.iter().filter(|&&size| over_cutoff(size)).count();
        Score {
            over: regions_over + usize::from(over_cutoff(body + budget.entry)),
            largest: regions.iter().copied().fold(body, usize::max),
        }
    }
}

/// A body and the regions outlined from it.
struct Attempt {
    body: Patched,
    regions: Vec<Outlined>,
}

/// `plain` outlined so each of its bodies holds at most `target` bytes past its entry, or `None`
/// when no region is cut.
fn outline_within(
    emit: &mut Emit<'_>,
    plain: Body,
    (ir, values, frame): (&FunctionIr<'_>, &[ValType], &Frame<'_>),
    measure: &Measure,
    (budget, target): (Budget, usize),
) -> Result<Option<(Score, Attempt)>, RuntimeError> {
    let outline = outline::select(ir, frame, measure, target);
    if outline.regions.is_empty() {
        return Ok(None);
    }
    let body = emit(plain, &outline, &[], false)?.body;
    let mut sizes = Vec::with_capacity(outline.regions.len());
    let mut regions = Vec::with_capacity(outline.regions.len());
    for (index, region) in outline.regions.iter().enumerate() {
        let region_body = emit(plain.region(index as u32), &outline, &[], false)?.body;
        sizes.push(region_body.sized());
        regions.push(Outlined {
            params: Vec::from(values),
            results: region.results(values, &ir.results),
            body: region_body,
        });
    }
    let score = Score::of(budget, body.sized(), &sizes);
    Ok(Some((score, Attempt { body, regions })))
}

/// The encoded bytes of a zero for each of `types`.
fn zero_bytes(types: &[ValType]) -> Result<usize, RuntimeError> {
    let mut sink = Vec::new();
    for ty in types {
        zero(*ty)?.encode(&mut sink);
    }
    Ok(sink.len())
}

fn types_of(saved: &[(u32, ValType)]) -> Vec<ValType> {
    saved.iter().map(|(_, ty)| *ty).collect()
}

impl Emitter<'_, '_> {
    fn ins(&mut self, instruction: Instruction<'_>) {
        self.put(&instruction);
    }

    /// Writes `instruction` and counts what instrumentation adds to it.
    fn put(&mut self, instruction: &Instruction<'_>) {
        self.grown += self.growth.instruction(instruction);
        self.out.instruction(instruction);
    }

    /// `global.get $mode; if`, hinted not taken.
    fn if_mode(&mut self) {
        self.ins(self.mode());
        self.hints.push(BranchHint {
            branch_func_offset: self.out.byte_len() as u32,
            branch_hint_value: NOT_TAKEN,
        });
        self.ins(Instruction::If(BlockType::Empty));
    }

    fn open(&mut self, ty: BlockType, label: Label) -> u32 {
        self.ins(Instruction::Block(ty));
        self.labels.push(label);
        self.labels.len() as u32 - 1
    }

    fn close(&mut self) {
        self.ins(Instruction::End);
        self.labels.pop();
    }

    fn depth(&self, label: u32) -> u32 {
        self.labels.len() as u32 - 1 - label
    }

    fn block_type(
        &mut self,
        params: &[ValType],
        results: &[ValType],
    ) -> Result<BlockType, RuntimeError> {
        Ok(match (params, results) {
            ([], []) => BlockType::Empty,
            ([], [ty]) => BlockType::Result(encode_type(*ty)?),
            _ => BlockType::FunctionType(self.shared.types.index(params, results)?),
        })
    }

    fn mode(&self) -> Instruction<'static> {
        Instruction::GlobalGet(self.shared.globals.mode)
    }

    fn body(&mut self) -> Result<(), RuntimeError> {
        let items = self.ir.nodes[0].arms[0].items.len();
        if !self.copy && self.capture == Capture::Compact && self.outline.regions.is_empty() {
            return self.compact_body(items);
        }
        if !self.copy {
            self.walk((0, 0), 0, items, false)?;
            self.ins(Instruction::End);
            return Ok(());
        }
        self.open(BlockType::Empty, Label::Trap);
        let results = self.ir.results.clone();
        let body_type = self.block_type(&[], &results)?;
        self.open(body_type, Label::Body);
        self.walk((0, 0), 0, items, false)?;
        self.close();
        self.ins(Instruction::Return);
        self.close();
        self.ins(Instruction::Unreachable);
        self.ins(Instruction::End);
        Ok(())
    }

    /// The normal body in the compact form: the body inside `$capture`, then the one epilogue,
    /// which receives the site and saves the frame through the union layout.
    fn compact_body(&mut self, items: usize) -> Result<(), RuntimeError> {
        self.capture_label = self.open(BlockType::Result(wasm_encoder::ValType::I32), Label::Check);
        self.walk((0, 0), 0, items, false)?;
        self.ins(Instruction::Return);
        self.close();
        self.capture_label = NONE;
        let saved = self.plan.site_saved[0].clone();
        let (save, _) = self.shared.layout_helpers(&types_of(&saved))?;
        for (local, _) in &saved {
            self.ins(Instruction::LocalGet(*local));
        }
        self.ins(Instruction::I32Const(self.function_id as i32));
        self.ins(Instruction::Call(save));
        for ty in self.ir.results.clone() {
            self.ins(zero(ty)?);
        }
        self.ins(Instruction::End);
        Ok(())
    }

    /// Items `start..end` of the bottom arm and everything nested in them, in order, with an
    /// explicit stack of (node, arm, next item, prologue emitted). A region's items are its call.
    fn walk(
        &mut self,
        bottom: (u32, u32),
        start: usize,
        end: usize,
        opened: bool,
    ) -> Result<(), RuntimeError> {
        let mut stack: Vec<(u32, u32, usize, bool)> = vec![(bottom.0, bottom.1, start, opened)];
        while let Some(&(node, arm, item, opened)) = stack.last() {
            if !opened {
                self.arm_prologue(node, arm)?;
                if let Some(top) = stack.last_mut() {
                    top.3 = true;
                }
                continue;
            }
            let ir = self.ir;
            let items = &ir.nodes[node as usize].arms[arm as usize].items;
            let limit = if stack.len() == 1 { end } else { items.len() };
            let Some(&current) = items.get(item).filter(|_| item < limit) else {
                if stack.len() == 1 && self.region.is_some() {
                    break;
                }
                self.end_arm(&mut stack, node, arm);
                continue;
            };
            self.step(&mut stack, (node, arm, item), current)?;
        }
        Ok(())
    }

    /// One item of the walk, or the call of the region that starts at it.
    fn step(
        &mut self,
        stack: &mut Vec<(u32, u32, usize, bool)>,
        (node, arm, item): (u32, u32, usize),
        current: Item,
    ) -> Result<(), RuntimeError> {
        self.mark(|measure, at| measure.items[node as usize][arm as usize][item] = at);
        let region = self.region_at(node, arm, item);
        let next = region.map_or(item + 1, |region| {
            self.outline.regions[region as usize].end as usize
        });
        if let Some(top) = stack.last_mut() {
            top.2 = next;
        }
        if let Some(region) = region {
            return self.call_region(region);
        }
        match current {
            Item::Op(op) => self.operator(op, stack),
            Item::Site(site) => self.site(site),
            Item::Node(child) => self.enter_node(stack, current, child),
        }
    }

    /// The end of an arm: the next arm's `else`, or else the node's end, with a copy's implicit
    /// `else` and catch guard.
    fn end_arm(&mut self, stack: &mut Vec<(u32, u32, usize, bool)>, node: u32, arm: u32) {
        self.mark(|measure, at| measure.arms[node as usize][arm as usize].1 = at);
        stack.pop();
        if (arm as usize) + 1 < self.ir.nodes[node as usize].arms.len() {
            self.ins(Instruction::Else);
            stack.push((node, arm + 1, 0, false));
            return;
        }
        if self.copy {
            self.implicit_else(node);
        }
        if node == 0 {
            return;
        }
        self.close();
        if self.copy {
            self.catch_guard(node);
        }
    }

    /// A child node. Before a construct that holds a site, a copy spills its operands and closes
    /// its route block, and the normal body copies the values beneath it to temporaries.
    fn enter_node(
        &mut self,
        stack: &mut Vec<(u32, u32, usize, bool)>,
        item: Item,
        child: u32,
    ) -> Result<(), RuntimeError> {
        if is_target(self.ir, &self.plan.merged, item) {
            if self.copy {
                self.before_target(child);
            } else {
                self.copy_outer(child);
            }
        }
        self.open_node(child, stack)?;
        stack.push((child, 0, 0, false));
        Ok(())
    }

    /// Route blocks for an arm's targets, last target outermost, then the arm's check and the
    /// parameter reload.
    fn arm_prologue(&mut self, node: u32, arm: u32) -> Result<(), RuntimeError> {
        self.mark(|measure, at| measure.arms[node as usize][arm as usize].0 = at);
        if !self.copy {
            return Ok(());
        }
        let data = &self.ir.nodes[node as usize];
        if data.kind == Kind::Loop && data.catch_target && !data.has_site {
            self.guard();
        }
        let items = data.arms[arm as usize].items.len();
        let targets = self.targets(node, arm, 0, items);
        for target in targets.iter().rev() {
            self.open_target(*target)?;
        }
        if self.plan.host[node as usize][arm as usize] {
            self.check(node, arm)?;
        }
        if self.plan.spilled_params[node as usize] {
            let params = self.plan.node_temps[node as usize].params.clone();
            for local in params {
                self.ins(Instruction::LocalGet(local));
            }
        }
        Ok(())
    }

    /// The route targets among items `from..to` of an arm, a region's items as one target.
    fn targets(&self, node: u32, arm: u32, from: usize, to: usize) -> Vec<Target> {
        let items = &self.ir.nodes[node as usize].arms[arm as usize].items;
        let mut targets = Vec::new();
        let mut item = from;
        while item < to {
            if let Some(region) = self.region_at(node, arm, item) {
                if self.outline.regions[region as usize].sites > 0 {
                    targets.push(Target::Region(region));
                }
                item = self.outline.regions[region as usize].end as usize;
                continue;
            }
            if is_target(self.ir, &self.plan.merged, items[item]) {
                targets.push(Target::Item(items[item]));
            }
            item += 1;
        }
        targets
    }

    /// A route target's blocks: a site's result and rewind blocks, a routed `if`'s join and
    /// trampolines, or another construct's or a region's route block.
    fn open_target(&mut self, target: Target) -> Result<(), RuntimeError> {
        let target = match target {
            Target::Region(region) => {
                self.region_label[region as usize] = self.open(BlockType::Empty, Label::Route);
                return Ok(());
            }
            Target::Item(item) => item,
        };
        match target {
            Item::Site(site) => {
                let results = self.ir.sites[site as usize].results.clone();
                let ty = self.block_type(&[], &results)?;
                self.after_label[site as usize] = self.open(ty, Label::After);
                self.rewind_label[site as usize] = self.open(BlockType::Empty, Label::Rewind);
            }
            Item::Node(child) if self.ir.nodes[child as usize].kind == Kind::If => {
                self.open_trampolines(child);
            }
            Item::Node(child) => {
                self.route_label[child as usize] = self.open(BlockType::Empty, Label::Route);
            }
            Item::Op(_) => {}
        }
        Ok(())
    }

    /// A routed `if`'s join block, then one trampoline per arm with sites, last arm outermost.
    fn open_trampolines(&mut self, child: u32) {
        self.join_label[child as usize] = self.open(BlockType::Empty, Label::Join);
        let arms: Vec<u32> = self.routed_arms(child).map(|(arm, _, _)| arm).collect();
        for arm in arms.into_iter().rev() {
            let label = self.open(BlockType::Empty, Label::Trampoline);
            self.trampoline_label.insert((child, arm), label);
        }
    }

    /// A routed `if`'s arms that hold sites: the arm, its first site and its site count.
    fn routed_arms(&self, child: u32) -> impl Iterator<Item = (u32, u32, u32)> + '_ {
        self.plan.range[child as usize]
            .iter()
            .enumerate()
            .filter(|(_, (_, sites))| *sites != 0)
            .map(|(arm, &(first_site, sites))| (arm as u32, first_site, sites))
    }

    /// The chain of arms from a check's head down to its host.
    fn chain(&self, head: (u32, u32)) -> Vec<(u32, u32)> {
        let mut chain = vec![head];
        let (mut node, mut arm) = head;
        while let Some(&Item::Node(child)) = self.ir.nodes[node as usize].arms[arm as usize]
            .items
            .first()
            .filter(|item| matches!(item, Item::Node(child) if self.plan.merged[*child as usize]))
        {
            node = child;
            arm = 0;
            chain.push((node, arm));
        }
        chain
    }

    /// The label each site in the chain's range routes to.
    fn route_targets(&self, chain: &[(u32, u32)], first: u32, count: u32) -> Vec<u32> {
        let mut targets = vec![NONE; count as usize];
        let mut assign = |first_site: u32, sites: u32, label: u32| {
            for site in first_site..first_site + sites {
                if let Some(slot) = targets.get_mut((site - first) as usize) {
                    *slot = label;
                }
            }
        };
        for &(node, arm) in chain {
            let items = self.ir.nodes[node as usize].arms[arm as usize].items.len();
            for target in self.targets(node, arm, 0, items) {
                self.target_ranges(target, &mut assign);
            }
        }
        targets
    }

    /// The sites an item routes and the label each range routes to: a site to its rewind block,
    /// a routed `if`'s arms to their trampolines, another routed construct to its route block.
    fn target_ranges(&self, target: Target, assign: &mut impl FnMut(u32, u32, u32)) {
        let item = match target {
            Target::Region(region) => {
                let data = &self.outline.regions[region as usize];
                assign(
                    data.first_site,
                    data.sites,
                    self.region_label[region as usize],
                );
                return;
            }
            Target::Item(item) => item,
        };
        match item {
            Item::Site(site) => assign(site, 1, self.rewind_label[site as usize]),
            Item::Node(child) if is_target(self.ir, &self.plan.merged, item) => {
                let data = &self.ir.nodes[child as usize];
                if data.kind != Kind::If {
                    assign(
                        data.first_site,
                        data.sites,
                        self.route_label[child as usize],
                    );
                    return;
                }
                for (arm, first_site, sites) in self.routed_arms(child) {
                    let label = self.trampoline_label.get(&(child, arm));
                    assign(first_site, sites, label.copied().unwrap_or(NONE));
                }
            }
            Item::Op(_) | Item::Node(_) => {}
        }
    }

    /// One routing check: `global.get $mode; if; [entry restore]; br_table; end`.
    fn check(&mut self, node: u32, arm: u32) -> Result<(), RuntimeError> {
        let head = self.plan.head[node as usize][arm as usize];
        let (first, count) = self.plan.range[head.0 as usize][head.1 as usize];
        let chain = self.chain(head);
        let targets = self.route_targets(&chain, first, count);
        self.checks += 1;
        self.if_mode();
        self.labels.push(Label::Check);
        if head == (0, 0) && !self.resume {
            self.entry_restore(0..self.plan.groups.len())?;
        }
        self.route(first, &targets);
        self.close();
        Ok(())
    }

    /// Branches on the site local to the label of each site from `first`; any other site traps.
    fn route(&mut self, first: u32, targets: &[u32]) {
        let depths: Vec<u32> = targets
            .iter()
            .map(|label| self.depth(if *label == NONE { TRAP } else { *label }))
            .collect();
        let default = self.depth(TRAP);
        self.ins(Instruction::LocalGet(self.plan.site_local));
        if first != 0 {
            self.ins(Instruction::I32Const(first as i32));
            self.ins(Instruction::I32Sub);
        }
        self.ins(Instruction::BrTable(Cow::Owned(depths), default));
    }

    /// The capture after a site, hinted not taken. Per-site form: push the site's record through
    /// its layout's save helper and return typed zeros. Compact form: branch to `$capture` with
    /// the site.
    fn post_check(&mut self, site: u32) -> Result<(), RuntimeError> {
        if self.capture_label != NONE {
            self.ins(Instruction::I32Const(site as i32));
            self.ins(self.mode());
            self.hints.push(BranchHint {
                branch_func_offset: self.out.byte_len() as u32,
                branch_hint_value: NOT_TAKEN,
            });
            self.ins(Instruction::BrIf(self.depth(self.capture_label)));
            self.ins(Instruction::Drop);
            return Ok(());
        }
        self.if_mode();
        self.labels.push(Label::Check);
        let saved = self.plan.site_saved[site as usize].clone();
        let (save, _) = self.shared.layout_helpers(&types_of(&saved))?;
        self.ins(Instruction::I32Const(site as i32));
        for (local, _) in &saved {
            self.ins(Instruction::LocalGet(*local));
        }
        self.ins(Instruction::I32Const(self.function_id as i32));
        self.ins(Instruction::Call(save));
        self.return_zeros()?;
        self.close();
        Ok(())
    }

    /// Returns typed zeros: the frame is unwinding, so no caller reads them. A region function
    /// returns its many values once, past its capture block.
    fn return_zeros(&mut self) -> Result<(), RuntimeError> {
        if self.captured_label != NONE {
            self.ins(Instruction::Br(self.depth(self.captured_label)));
            return Ok(());
        }
        let results = self.frame_results.clone();
        for ty in results {
            self.ins(zero(ty)?);
        }
        self.ins(Instruction::Return);
        Ok(())
    }

    /// An `if` without `else` passes its parameters through. Once they are spilled, the
    /// emitted `if` has none, so its `else` reloads them.
    fn implicit_else(&mut self, node: u32) {
        let data = &self.ir.nodes[node as usize];
        if data.kind != Kind::If || data.arms.len() > 1 || !self.plan.spilled_params[node as usize]
        {
            return;
        }
        self.ins(Instruction::Else);
        let params = self.plan.node_temps[node as usize].params.clone();
        for local in params {
            self.ins(Instruction::LocalGet(local));
        }
    }

    fn guard(&mut self) {
        self.if_mode();
        self.ins(Instruction::Unreachable);
        self.ins(Instruction::End);
    }

    fn catch_guard(&mut self, node: u32) {
        let data = &self.ir.nodes[node as usize];
        if data.catch_target && data.kind != Kind::Loop {
            self.guard();
        }
    }

    /// Branch depth in the output for an input label at the current point.
    fn branch_depth(&self, relative: u32, stack: &[(u32, u32, usize, bool)]) -> u32 {
        let target = match stack.len().checked_sub(1 + relative as usize) {
            Some(position) => stack[position].0,
            // Past the bottom of a region function's stack: a label around the region.
            None => {
                let mut node = stack[0].0;
                for _ in stack.len()..=relative as usize {
                    node = self.ir.nodes[node as usize]
                        .parent
                        .map_or(0, |(parent, _)| parent);
                }
                node
            }
        };
        self.exit_depth(if target == 0 {
            Exit::Root
        } else {
            Exit::Node(target)
        })
    }

    /// The depth of a branch target: an open construct's label, the function's label, or in a
    /// region function, the exit block of a label around the region.
    fn exit_depth(&self, target: Exit) -> u32 {
        if let Exit::Node(node) = target
            && self.node_label[node as usize] != NONE
        {
            return self.depth(self.node_label[node as usize]);
        }
        let Some(region) = self.region else {
            return self.labels.len() as u32;
        };
        let exits = &self.outline.regions[region as usize].exits;
        let exit = exits.iter().position(|exit| *exit == target);
        debug_assert!(
            exit.is_some(),
            "{target:?} is not an exit of region {region}"
        );
        exit.map_or(self.depth(TRAP), |exit| self.depth(self.exit_label[exit]))
    }

    fn operator(&mut self, op: u32, stack: &[(u32, u32, usize, bool)]) -> Result<(), RuntimeError> {
        let operator = &self.ir.ops[op as usize];
        let instruction = match operator {
            Operator::Br { relative_depth } => {
                Instruction::Br(self.branch_depth(*relative_depth, stack))
            }
            Operator::BrIf { relative_depth } => {
                Instruction::BrIf(self.branch_depth(*relative_depth, stack))
            }
            Operator::BrTable { targets } => {
                let depths = targets
                    .targets()
                    .map(|depth| depth.map(|depth| self.branch_depth(depth, stack)))
                    .collect::<Result<Vec<u32>, _>>()
                    .map_err(|_| RuntimeError::UnencodableOperator(op))?;
                let default = self.branch_depth(targets.default(), stack);
                Instruction::BrTable(Cow::Owned(depths), default)
            }
            Operator::Return if self.region.is_some() => {
                Instruction::Br(self.exit_depth(Exit::Root))
            }
            other => self
                .remap
                .instruction(other.clone())
                .map_err(|_| RuntimeError::UnencodableOperator(op))?,
        };
        self.put(&instruction);
        Ok(())
    }

    fn call_instruction(&mut self, site: u32) -> Instruction<'static> {
        match self.ir.sites[site as usize].callee {
            Callee::Direct(function) => Instruction::Call(self.remap.function(function)),
            Callee::Indirect { type_index, table } => Instruction::CallIndirect {
                type_index,
                table_index: table,
            },
        }
    }

    /// A site in the normal body: the call, then its capture. Values beneath the arguments are
    /// copied to temporaries first, so the capture can save them.
    fn normal_site(&mut self, site: u32) -> Result<(), RuntimeError> {
        let info = &self.ir.sites[site as usize];
        let indirect = matches!(info.callee, Callee::Indirect { .. });
        let temps = &self.plan.site_temps[site as usize];
        let (args, beneath) = (temps.args.clone(), temps.beneath.clone());
        let index = self.plan.index_local.unwrap_or(0);
        if !beneath.is_empty() {
            if indirect {
                self.ins(Instruction::LocalSet(index));
            }
            for local in args.iter().rev() {
                self.ins(Instruction::LocalSet(*local));
            }
            self.copy_beneath(&beneath);
            for local in &args {
                self.ins(Instruction::LocalGet(*local));
            }
            if indirect {
                self.ins(Instruction::LocalGet(index));
            }
        }
        let call = self.call_instruction(site);
        self.ins(call);
        self.post_check(site)
    }

    /// Copies the values on top of the stack to `locals` and leaves them on the stack.
    fn copy_beneath(&mut self, locals: &[u32]) {
        let Some((first, rest)) = locals.split_first() else {
            return;
        };
        for local in rest.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        self.ins(Instruction::LocalTee(*first));
        for local in rest {
            self.ins(Instruction::LocalGet(*local));
        }
    }

    /// In the normal body: copies the values beneath a construct that holds a site, under its
    /// parameters, to the construct's temporaries.
    fn copy_outer(&mut self, node: u32) {
        let temps = &self.plan.node_temps[node as usize];
        let (condition, params, outer) =
            (temps.condition, temps.params.clone(), temps.outer.clone());
        if outer.is_empty() {
            return;
        }
        if let Some(condition) = condition {
            self.ins(Instruction::LocalSet(condition));
        }
        for local in params.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        self.copy_beneath(&outer);
        for local in &params {
            self.ins(Instruction::LocalGet(*local));
        }
        if let Some(condition) = condition {
            self.ins(Instruction::LocalGet(condition));
        }
    }

    /// The call a copy makes on a rewind: the callee's copy, found by the next record's
    /// function ID for an indirect site. The leaf is its own copy.
    fn rewind_call(&mut self, site: u32) -> Instruction<'static> {
        match self.ir.sites[site as usize].callee {
            Callee::Direct(function) => match self.copies.ordinal.get(&function) {
                Some(ordinal) => Instruction::Call(self.copies.base + ordinal),
                None => Instruction::Call(self.remap.function(function)),
            },
            Callee::Indirect { type_index, .. } => {
                self.ins(Instruction::GlobalGet(self.shared.globals.top));
                self.ins(Instruction::I32Const(FUNCTION_ID_FROM_TOP));
                self.ins(Instruction::I32Sub);
                self.ins(Instruction::I32Load(runtime::memarg(0)));
                Instruction::CallIndirect {
                    type_index,
                    table_index: self.copies.table,
                }
            }
        }
    }

    /// A split site in the copy: normal call and `br $after`, the end of `$rw`, the rewind
    /// call, the end of `$after`, the capture and the beneath reload.
    fn site(&mut self, site: u32) -> Result<(), RuntimeError> {
        if !self.copy {
            return self.normal_site(site);
        }
        let info = &self.ir.sites[site as usize];
        let indirect = matches!(info.callee, Callee::Indirect { .. });
        let params = info.params.clone();
        let temps = &self.plan.site_temps[site as usize];
        let (args, beneath, results) = (
            temps.args.clone(),
            temps.beneath.clone(),
            temps.results.clone(),
        );
        let index = self.plan.index_local.unwrap_or(0);
        if !beneath.is_empty() {
            if indirect {
                self.ins(Instruction::LocalSet(index));
            }
            // The arguments are on top: store them, then the values beneath, then reload the
            // arguments.
            for local in args.iter().rev().chain(beneath.iter().rev()) {
                self.ins(Instruction::LocalSet(*local));
            }
            for local in &args {
                self.ins(Instruction::LocalGet(*local));
            }
            if indirect {
                self.ins(Instruction::LocalGet(index));
            }
        }
        let call = self.call_instruction(site);
        self.ins(call);
        self.ins(Instruction::Br(self.depth(self.after_label[site as usize])));
        self.close();
        for ty in params {
            self.ins(zero(ty)?);
        }
        let rewind = self.rewind_call(site);
        self.ins(rewind);
        self.close();
        self.post_check(site)?;
        if beneath.is_empty() {
            return Ok(());
        }
        for local in results.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        for local in beneath.iter().chain(&results) {
            self.ins(Instruction::LocalGet(*local));
        }
        Ok(())
    }

    /// Spills a routed construct's operands and closes its route block (or, for an `if`, its
    /// trampolines), then reloads the values beneath it.
    fn before_target(&mut self, node: u32) {
        let data = &self.ir.nodes[node as usize];
        let temps = &self.plan.node_temps[node as usize];
        let (condition, params, outer) =
            (temps.condition, temps.params.clone(), temps.outer.clone());
        let kind = data.kind;
        if let Some(condition) = condition {
            self.ins(Instruction::LocalSet(condition));
        }
        for local in params.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        for local in outer.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        if kind == Kind::If {
            let condition = condition.unwrap_or(0);
            let join = self.join_label[node as usize];
            self.ins(Instruction::Br(self.depth(join)));
            let arms = self.ir.nodes[node as usize].arms.len() as u32;
            let routed: Vec<u32> = (0..arms)
                .filter(|arm| self.plan.range[node as usize][*arm as usize].1 > 0)
                .collect();
            for (position, arm) in routed.iter().enumerate() {
                self.close();
                self.ins(Instruction::I32Const(i32::from(*arm == 0)));
                self.ins(Instruction::LocalSet(condition));
                if position + 1 < routed.len() {
                    self.ins(Instruction::Br(self.depth(join)));
                }
            }
            self.close();
        } else {
            self.close();
        }
        for local in &outer {
            self.ins(Instruction::LocalGet(*local));
        }
        if let Some(condition) = condition {
            self.ins(Instruction::LocalGet(condition));
        }
    }

    fn open_node(
        &mut self,
        node: u32,
        stack: &[(u32, u32, usize, bool)],
    ) -> Result<(), RuntimeError> {
        let data = &self.ir.nodes[node as usize];
        let Some(open) = data.open else {
            return Ok(());
        };
        let results = data.results.clone();
        let spilled = self.copy && self.plan.spilled_params[node as usize];
        let original = &self.ir.ops[open as usize];
        let blockty = match original {
            Operator::Block { blockty } | Operator::Loop { blockty } | Operator::If { blockty } => {
                *blockty
            }
            Operator::TryTable { try_table } => try_table.ty,
            _ => wasmparser::BlockType::Empty,
        };
        let ty = if spilled {
            self.block_type(&[], &results)?
        } else {
            RoundtripReencoder
                .block_type(blockty)
                .unwrap_or(BlockType::Empty)
        };
        let instruction = match original {
            Operator::Block { .. } => Instruction::Block(ty),
            Operator::Loop { .. } => Instruction::Loop(ty),
            Operator::If { .. } => Instruction::If(ty),
            Operator::TryTable { try_table } => {
                let catches: Vec<wasm_encoder::Catch> = try_table
                    .catches
                    .iter()
                    .map(|catch| self.catch(*catch, stack))
                    .collect();
                Instruction::TryTable(ty, Cow::Owned(catches))
            }
            _ => Instruction::Block(ty),
        };
        self.put(&instruction);
        self.labels.push(Label::Node);
        self.node_label[node as usize] = self.labels.len() as u32 - 1;
        Ok(())
    }

    fn catch(
        &self,
        catch: wasmparser::Catch,
        stack: &[(u32, u32, usize, bool)],
    ) -> wasm_encoder::Catch {
        match catch {
            wasmparser::Catch::One { tag, label } => wasm_encoder::Catch::One {
                tag,
                label: self.branch_depth(label, stack),
            },
            wasmparser::Catch::OneRef { tag, label } => wasm_encoder::Catch::OneRef {
                tag,
                label: self.branch_depth(label, stack),
            },
            wasmparser::Catch::All { label } => wasm_encoder::Catch::All {
                label: self.branch_depth(label, stack),
            },
            wasmparser::Catch::AllRef { label } => wasm_encoder::Catch::AllRef {
                label: self.branch_depth(label, stack),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Budget, LARGER_ATTEMPTS, OUTLINE_ATTEMPTS, Score, compact_wins, search};
    use alloc::vec::Vec;

    const BUDGET: Budget = Budget {
        limit: 1000,
        entry: 10,
    };
    /// Outlining's scripted targets: four smaller ones from the budget past the entry, 990, then
    /// larger ones.
    const SMALLER: [usize; 4] = [990, 742, 556, 417];
    const LARGER: [usize; 3] = [1114, 1254, 1411];

    fn score(over: usize, largest: usize) -> Score {
        Score { over, largest }
    }

    /// [`search`] over scripted attempts: the uncut body scores `uncut` and the n-th attempt
    /// `attempts[n]`, or cuts nothing when that is `None` or past the script. Gives the attempt
    /// chosen (0 for the uncut body, n + 1 for the n-th) and the targets outlined at.
    fn scripted(uncut: Score, attempts: &[Option<Score>]) -> (usize, Vec<usize>) {
        let mut targets = Vec::new();
        let chosen = search((uncut, 0), BUDGET, |target| {
            let attempt = targets.len();
            targets.push(target);
            let scored = attempts.get(attempt).copied().flatten();
            Ok(scored.map(|score| (score, attempt + 1)))
        });
        (chosen.expect("a scripted attempt doesn't fail"), targets)
    }

    /// No attempt within the budget meets it, so larger targets follow, past one that cuts
    /// nothing, until one meets its own target with its entry: the second larger attempt's 1,264
    /// bytes are within 1,254 + 10. The search stops there, though a later one would be smaller.
    #[test]
    fn larger_targets_run_until_one_meets_its_own() {
        let over = Some(score(0, 2000));
        let attempts = [
            over,
            over,
            over,
            over,
            Some(score(0, 1500)),
            Some(score(0, 1264)),
            Some(score(0, 1100)),
        ];
        let (chosen, targets) = scripted(score(1, 5000), &attempts);
        assert_eq!(chosen, 6);
        assert_eq!(targets, [&SMALLER[..], &LARGER[..2]].concat());

        let skipped = [over, over, over, over, None, Some(score(0, 1264))];
        let (chosen, targets) = scripted(score(1, 5000), &skipped);
        assert_eq!(
            chosen, 6,
            "a target that cuts nothing doesn't end the search"
        );
        assert_eq!(targets.len(), SMALLER.len() + 2);
    }

    /// Larger targets run out after LARGER_ATTEMPTS, and the best attempt wins: here the
    /// first larger one, which met none.
    #[test]
    fn larger_targets_stop_after_their_attempts() {
        let mut attempts = Vec::from([Some(score(0, 2000)); OUTLINE_ATTEMPTS as usize]);
        attempts.push(Some(score(0, 1900)));
        attempts.extend([Some(score(0, 50_000)); LARGER_ATTEMPTS as usize]);
        let (chosen, targets) = scripted(score(1, 5000), &attempts);
        assert_eq!(chosen, OUTLINE_ATTEMPTS as usize + 1);
        assert_eq!(targets.len(), (OUTLINE_ATTEMPTS + LARGER_ATTEMPTS) as usize);
    }

    /// Fewer bodies over the optimizing tier's cutoff rank first: one uncut body over it beats
    /// attempts whose bodies are all smaller but more of them over it. On a tie the earlier
    /// attempt stays.
    #[test]
    fn attempts_rank_by_bodies_over_the_cutoff_then_size() {
        let split = Some(score(3, 120_000));
        let (chosen, _) = scripted(score(1, 600_000), &[split; 20]);
        assert_eq!(chosen, 0);

        let (chosen, targets) = scripted(score(1, 5000), &[Some(score(0, 2000)); 20]);
        assert_eq!(chosen, 1, "a tie keeps the earlier attempt");
        assert!(targets.len() > 1);
    }

    /// The compact form must fit the limit, which it may reach, and be strictly smaller: a tie
    /// keeps the per-site form, whose captures need no branch.
    #[test]
    fn the_compact_form_wins_within_the_limit_and_strictly_smaller() {
        assert!(compact_wins(499, 500, 500));
        assert!(compact_wins(500, 501, 500));
        assert!(!compact_wins(500, 500, 500));
        assert!(!compact_wins(501, 600, 500));
    }
}
