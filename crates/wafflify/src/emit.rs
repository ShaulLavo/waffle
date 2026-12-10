//! Emission of one closure function (S4 §4.4 steps 1–7) as two bodies.
//!
//! The **normal body** is the input body with a capture after each site:
//! `global.get $mode; if; <save the site's live locals>; return; end`, hinted not taken. It has
//! no routing, so fork-free code pays only for those tests. Values beneath a site and beneath a
//! construct that holds one are copied to temporaries (they stay on the stack too), so the
//! capture can save them.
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

use crate::ir::{FunctionIr, Item, Kind};
use crate::module::Callee;
use crate::runtime::{self, Levers, Shared};
use alloc::borrow::Cow;
use alloc::collections::BTreeMap;
use alloc::vec;
use alloc::vec::Vec;
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasm_encoder::{BlockType, BranchHint, Function, Instruction};
use wasmparser::{Operator, ValType};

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

pub fn encode_type(ty: ValType) -> wasm_encoder::ValType {
    RoundtripReencoder
        .val_type(ty)
        .unwrap_or(wasm_encoder::ValType::I32)
}

pub fn zero(ty: ValType) -> Instruction<'static> {
    match ty {
        ValType::I32 => Instruction::I32Const(0),
        ValType::I64 => Instruction::I64Const(0),
        ValType::F32 => Instruction::F32Const(0.0f32.into()),
        ValType::F64 => Instruction::F64Const(0.0f64.into()),
        ValType::V128 => Instruction::V128Const(0),
        ValType::Ref(reference) => {
            let heap = RoundtripReencoder
                .heap_type(reference.heap_type())
                .unwrap_or(wasm_encoder::HeapType::FUNC);
            Instruction::RefNull(heap)
        }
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
    /// Record pointer for inline push and pop code.
    pointer_local: Option<u32>,
    /// Per site: the locals its capture saves (live after it, its spilled values beneath and
    /// the spilled outer values of the constructs around it), in layout order.
    site_saved: Vec<Vec<(u32, ValType)>>,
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

/// What emission measured for one function.
pub struct Emitted {
    pub function: Function,
    pub copy: Function,
    /// The largest site layout.
    pub layout: Vec<ValType>,
    pub sites: u32,
    pub checks: u32,
    /// Every mode test, hinted not taken: fork-free runs never take one.
    pub hints: Vec<BranchHint>,
    pub copy_hints: Vec<BranchHint>,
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
}

struct Emitter<'e, 'a> {
    ir: &'e FunctionIr<'a>,
    plan: &'e Plan,
    shared: &'e mut Shared,
    remap: &'e mut Remap,
    copies: &'e Copies,
    /// Emitting the rewind copy rather than the normal body.
    copy: bool,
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
}

const NONE: u32 = u32::MAX;
/// The copy's outermost label: the routing default.
const TRAP: u32 = 0;
/// A record's function ID is its last word.
const FUNCTION_ID_FROM_TOP: i32 = 4;
/// The branch-hint value for a branch that is not taken.
const NOT_TAKEN: u32 = 0;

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

fn plan(ir: &FunctionIr<'_>, levers: &Levers) -> Plan {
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
    let next = locals + 1 + u32::from(has_indirect);
    let pointer_local = (!levers.layout_helpers).then_some(next);
    let mut temps = Temps {
        base: next + u32::from(pointer_local.is_some()),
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
    let site_saved = if levers.site_saves {
        site_saved
    } else {
        let mut union: Vec<(u32, ValType)> = site_saved.into_iter().flatten().collect();
        union.sort_by_key(|(local, ty)| (type_rank(*ty), *local));
        union.dedup();
        vec![union; ir.sites.len()]
    };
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
        pointer_local,
        site_saved,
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
            // A route writes the condition in a trampoline, so it is held for the whole `if`:
            // no temporary restored inside the `if` may share its local.
            let held = &node_temps[node as usize];
            let mut release: Vec<u32> = held.condition.into_iter().collect();
            release.extend_from_slice(&held.params);
            release.extend_from_slice(&held.outer);
            temps.release(&release);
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
                let info = &ir.sites[site as usize];
                if info.beneath.is_empty() {
                    continue;
                }
                let assigned = &mut site_temps[site as usize];
                assigned.args = temps.alloc_all(&info.params);
                assigned.beneath = temps.alloc_all(&info.beneath);
                temps.release(&assigned.args);
                assigned.results = temps.alloc_all(&info.results);
                temps.release(&assigned.results);
                temps.release(&assigned.beneath);
            }
            Item::Node(child) => {
                let child_data = &ir.nodes[child as usize];
                if is_target(ir, merged, current) {
                    let assigned = &mut node_temps[child as usize];
                    if child_data.kind == Kind::If {
                        assigned.condition = Some(temps.alloc(ValType::I32));
                    }
                    if spilled_params[child as usize] {
                        assigned.params = temps.alloc_all(&child_data.params);
                    }
                    assigned.outer = temps.alloc_all(&child_data.outer);
                }
                stack.push((child, 0, 0));
            }
        }
    }
}

/// Emits one closure function. Returns `None` when the function holds no live site and is
/// left as it is.
pub fn function(
    ir: &FunctionIr<'_>,
    shared: &mut Shared,
    remap: &mut Remap,
    copies: &Copies,
    function_id: u32,
) -> Option<Emitted> {
    if ir.sites.is_empty() {
        return None;
    }
    let plan = plan(ir, &shared.levers);
    let mut locals: Vec<wasm_encoder::ValType> = ir
        .declared
        .iter()
        .flat_map(|(count, ty)| core::iter::repeat_n(encode_type(*ty), *count as usize))
        .collect();
    locals.push(wasm_encoder::ValType::I32);
    if plan.index_local.is_some() {
        locals.push(wasm_encoder::ValType::I32);
    }
    if plan.pointer_local.is_some() {
        locals.push(wasm_encoder::ValType::I32);
    }
    locals.extend(plan.temps.types.iter().map(|ty| encode_type(*ty)));
    let layout: Vec<ValType> = plan
        .site_saved
        .iter()
        .max_by_key(|saved| runtime::record_bytes(&types_of(saved)))
        .map(|saved| types_of(saved))
        .unwrap_or_default();
    let bodies = [true, false].map(|copy| {
        let mut emitter = Emitter {
            ir,
            plan: &plan,
            shared: &mut *shared,
            remap: &mut *remap,
            copies,
            copy,
            function_id,
            out: Function::new_with_locals_types(locals.iter().copied()),
            labels: Vec::new(),
            node_label: vec![NONE; ir.nodes.len()],
            after_label: vec![NONE; ir.sites.len()],
            rewind_label: vec![NONE; ir.sites.len()],
            route_label: vec![NONE; ir.nodes.len()],
            join_label: vec![NONE; ir.nodes.len()],
            trampoline_label: BTreeMap::new(),
            checks: 0,
            hints: Vec::new(),
        };
        emitter.body();
        (emitter.out, emitter.checks, emitter.hints)
    });
    let [(copy, checks, copy_hints), (function, _, hints)] = bodies;
    Some(Emitted {
        function,
        copy,
        layout,
        sites: ir.sites.len() as u32,
        checks,
        hints,
        copy_hints,
    })
}

fn types_of(saved: &[(u32, ValType)]) -> Vec<ValType> {
    saved.iter().map(|(_, ty)| *ty).collect()
}

impl Emitter<'_, '_> {
    fn ins(&mut self, instruction: Instruction<'_>) {
        self.out.instruction(&instruction);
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

    fn block_type(&mut self, params: &[ValType], results: &[ValType]) -> BlockType {
        match (params, results) {
            ([], []) => BlockType::Empty,
            ([], [ty]) => BlockType::Result(encode_type(*ty)),
            _ => BlockType::FunctionType(self.shared.types.index(params, results)),
        }
    }

    fn mode(&self) -> Instruction<'static> {
        Instruction::GlobalGet(self.shared.globals.mode)
    }

    fn body(&mut self) {
        if !self.copy {
            self.walk();
            self.ins(Instruction::End);
            return;
        }
        self.open(BlockType::Empty, Label::Trap);
        let results = self.ir.results.clone();
        let body_type = self.block_type(&[], &results);
        self.open(body_type, Label::Body);
        self.walk();
        self.close();
        self.ins(Instruction::Return);
        self.close();
        self.ins(Instruction::Unreachable);
        self.ins(Instruction::End);
    }

    /// The function's nodes, arms and items, in order, with an explicit stack of
    /// (node, arm, next item, prologue emitted).
    fn walk(&mut self) {
        let mut stack: Vec<(u32, u32, usize, bool)> = vec![(0, 0, 0, false)];
        while let Some(&(node, arm, item, opened)) = stack.last() {
            if !opened {
                self.arm_prologue(node, arm, &stack);
                if let Some(top) = stack.last_mut() {
                    top.3 = true;
                }
                continue;
            }
            let data = &self.ir.nodes[node as usize];
            let Some(&current) = data.arms[arm as usize].items.get(item) else {
                stack.pop();
                if (arm as usize) + 1 < data.arms.len() {
                    self.ins(Instruction::Else);
                    stack.push((node, arm + 1, 0, false));
                    continue;
                }
                if self.copy {
                    self.implicit_else(node);
                }
                if node != 0 {
                    self.close();
                    if self.copy {
                        self.catch_guard(node);
                    }
                }
                continue;
            };
            if let Some(top) = stack.last_mut() {
                top.2 += 1;
            }
            match current {
                Item::Op(op) => self.operator(op, &stack),
                Item::Site(site) => self.site(site, &stack),
                Item::Node(child) => {
                    if is_target(self.ir, &self.plan.merged, current) {
                        if self.copy {
                            self.before_target(child);
                        } else {
                            self.copy_outer(child);
                        }
                    }
                    self.open_node(child, &stack);
                    stack.push((child, 0, 0, false));
                }
            }
        }
    }

    /// Route blocks for an arm's targets, last target outermost, then the arm's check and the
    /// parameter reload.
    fn arm_prologue(&mut self, node: u32, arm: u32, stack: &[(u32, u32, usize, bool)]) {
        if !self.copy {
            return;
        }
        let data = &self.ir.nodes[node as usize];
        if data.kind == Kind::Loop && data.catch_target && !data.has_site {
            self.guard();
        }
        let targets: Vec<Item> = data.arms[arm as usize]
            .items
            .iter()
            .copied()
            .filter(|item| is_target(self.ir, &self.plan.merged, *item))
            .collect();
        for target in targets.iter().rev() {
            match *target {
                Item::Site(site) => {
                    let results = self.ir.sites[site as usize].results.clone();
                    let ty = self.block_type(&[], &results);
                    self.after_label[site as usize] = self.open(ty, Label::After);
                    self.rewind_label[site as usize] = self.open(BlockType::Empty, Label::Rewind);
                }
                Item::Node(child) if self.ir.nodes[child as usize].kind == Kind::If => {
                    self.join_label[child as usize] = self.open(BlockType::Empty, Label::Join);
                    let arms = self.ir.nodes[child as usize].arms.len() as u32;
                    for routed in (0..arms).rev() {
                        if self.plan.range[child as usize][routed as usize].1 == 0 {
                            continue;
                        }
                        let label = self.open(BlockType::Empty, Label::Trampoline);
                        self.trampoline_label.insert((child, routed), label);
                    }
                }
                Item::Node(child) => {
                    self.route_label[child as usize] = self.open(BlockType::Empty, Label::Route);
                }
                Item::Op(_) => {}
            }
        }
        if self.plan.host[node as usize][arm as usize] {
            self.check(node, arm, stack);
        }
        if self.plan.spilled_params[node as usize] {
            let params = self.plan.node_temps[node as usize].params.clone();
            for local in params {
                self.ins(Instruction::LocalGet(local));
            }
        }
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
            for item in &self.ir.nodes[node as usize].arms[arm as usize].items {
                match *item {
                    Item::Site(site) => assign(site, 1, self.rewind_label[site as usize]),
                    Item::Node(child) if is_target(self.ir, &self.plan.merged, *item) => {
                        let data = &self.ir.nodes[child as usize];
                        if data.kind != Kind::If {
                            assign(
                                data.first_site,
                                data.sites,
                                self.route_label[child as usize],
                            );
                            continue;
                        }
                        for (routed, &(first_site, sites)) in
                            self.plan.range[child as usize].iter().enumerate()
                        {
                            if sites == 0 {
                                continue;
                            }
                            let label = self
                                .trampoline_label
                                .get(&(child, routed as u32))
                                .copied()
                                .unwrap_or(NONE);
                            assign(first_site, sites, label);
                        }
                    }
                    _ => {}
                }
            }
        }
        targets
    }

    /// One routing check: `global.get $mode; if; [entry restore]; br_table; end`.
    fn check(&mut self, node: u32, arm: u32, _stack: &[(u32, u32, usize, bool)]) {
        let head = self.plan.head[node as usize][arm as usize];
        let (first, count) = self.plan.range[head.0 as usize][head.1 as usize];
        let chain = self.chain(head);
        let targets = self.route_targets(&chain, first, count);
        self.checks += 1;
        self.if_mode();
        self.labels.push(Label::Check);
        if head == (0, 0) {
            self.entry_restore();
        }
        let default = TRAP;
        let depths: Vec<u32> = targets
            .iter()
            .map(|label| self.depth(if *label == NONE { default } else { *label }))
            .collect();
        let default = self.depth(default);
        self.ins(Instruction::LocalGet(self.plan.site_local));
        if first != 0 {
            self.ins(Instruction::I32Const(first as i32));
            self.ins(Instruction::I32Sub);
        }
        self.ins(Instruction::BrTable(Cow::Owned(depths), default));
        self.close();
    }

    /// Pops the frame's record: the site in its trailer picks which site layout to restore.
    /// Sites with the same saved locals share one restore.
    fn entry_restore(&mut self) {
        let mut groups: Vec<Vec<(u32, ValType)>> = Vec::new();
        let mut group_of = Vec::new();
        for saved in &self.plan.site_saved {
            let group = groups
                .iter()
                .position(|group| group == saved)
                .unwrap_or_else(|| {
                    groups.push(saved.clone());
                    groups.len() - 1
                });
            group_of.push(group);
        }
        let done = self.open(BlockType::Empty, Label::Check);
        let labels: Vec<u32> = (0..groups.len())
            .rev()
            .map(|_| self.open(BlockType::Empty, Label::Check))
            .collect();
        let depths: Vec<u32> = group_of
            .iter()
            .map(|group| self.depth(labels[groups.len() - 1 - group]))
            .collect();
        let trap = self.depth(TRAP);
        self.ins(Instruction::GlobalGet(self.shared.globals.top));
        self.ins(Instruction::I32Const(
            crate::abi::record::TRAILER_BYTES as i32,
        ));
        self.ins(Instruction::I32Sub);
        self.ins(runtime::load(ValType::I32, 0));
        self.ins(Instruction::BrTable(Cow::Owned(depths), trap));
        for saved in &groups {
            self.close();
            self.restore(saved);
            self.ins(Instruction::Br(self.depth(done)));
        }
        self.close();
    }

    /// Pops a record with `saved`'s layout into those locals and the site local.
    fn restore(&mut self, saved: &[(u32, ValType)]) {
        let layout = types_of(saved);
        if self.shared.levers.layout_helpers {
            let (_, restore) = self.shared.layout_helpers(&layout);
            self.ins(Instruction::I32Const(self.function_id as i32));
            self.ins(Instruction::Call(restore));
            self.ins(Instruction::LocalSet(self.plan.site_local));
            for (local, _) in saved.iter().rev() {
                self.ins(Instruction::LocalSet(*local));
            }
            return;
        }
        let pointer = self.plan.pointer_local.unwrap_or(0);
        let mut code = Vec::new();
        runtime::pop_record(
            &mut code,
            self.shared,
            &layout,
            pointer,
            runtime::Value::Const(self.function_id),
        );
        for instruction in code {
            self.ins(instruction);
        }
        let payload = runtime::payload_bytes(&layout);
        self.ins(Instruction::LocalGet(pointer));
        self.ins(runtime::load(ValType::I32, payload));
        self.ins(Instruction::LocalSet(self.plan.site_local));
        let mut offset = 0;
        for &(local, ty) in saved {
            self.ins(Instruction::LocalGet(pointer));
            self.ins(runtime::load(ty, offset));
            self.ins(Instruction::LocalSet(local));
            offset += runtime::value_bytes(ty);
        }
    }

    /// The capture after a site: push the site's record and return, hinted not taken.
    fn post_check(&mut self, site: u32) {
        self.if_mode();
        self.labels.push(Label::Check);
        let saved = self.plan.site_saved[site as usize].clone();
        let layout = types_of(&saved);
        if self.shared.levers.layout_helpers {
            let (save, _) = self.shared.layout_helpers(&layout);
            self.ins(Instruction::I32Const(site as i32));
            for (local, _) in &saved {
                self.ins(Instruction::LocalGet(*local));
            }
            self.ins(Instruction::I32Const(self.function_id as i32));
            self.ins(Instruction::Call(save));
        } else {
            let pointer = self.plan.pointer_local.unwrap_or(0);
            let mut code = vec![Instruction::Block(BlockType::Empty)];
            runtime::push_record(
                &mut code,
                self.shared,
                &layout,
                pointer,
                runtime::Value::Const(site),
                runtime::Value::Const(self.function_id),
                0,
            );
            let mut offset = 0;
            for &(local, ty) in &saved {
                code.push(Instruction::LocalGet(pointer));
                code.push(Instruction::LocalGet(local));
                code.push(runtime::store(ty, offset));
                offset += runtime::value_bytes(ty);
            }
            code.push(Instruction::End);
            for instruction in code {
                self.ins(instruction);
            }
        }
        let results = self.ir.results.clone();
        for ty in results {
            self.ins(zero(ty));
        }
        self.ins(Instruction::Return);
        self.close();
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
        let Some(position) = stack.len().checked_sub(1 + relative as usize) else {
            return self.labels.len() as u32;
        };
        let target = stack[position].0;
        if target == 0 {
            return self.labels.len() as u32;
        }
        self.depth(self.node_label[target as usize])
    }

    fn operator(&mut self, op: u32, stack: &[(u32, u32, usize, bool)]) {
        let operator = &self.ir.ops[op as usize];
        let instruction = match operator {
            Operator::Br { relative_depth } => {
                Instruction::Br(self.branch_depth(*relative_depth, stack))
            }
            Operator::BrIf { relative_depth } => {
                Instruction::BrIf(self.branch_depth(*relative_depth, stack))
            }
            Operator::BrTable { targets } => {
                let depths: Vec<u32> = targets
                    .targets()
                    .filter_map(Result::ok)
                    .map(|depth| self.branch_depth(depth, stack))
                    .collect();
                let default = self.branch_depth(targets.default(), stack);
                Instruction::BrTable(Cow::Owned(depths), default)
            }
            other => match self.remap.instruction(other.clone()) {
                Ok(instruction) => instruction,
                Err(_) => Instruction::Unreachable,
            },
        };
        self.out.instruction(&instruction);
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
    fn normal_site(&mut self, site: u32) {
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
        self.post_check(site);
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
                self.ins(runtime::load(ValType::I32, 0));
                Instruction::CallIndirect {
                    type_index,
                    table_index: self.copies.table,
                }
            }
        }
    }

    /// A split site in the copy: normal call and `br $after`, the end of `$rw`, the rewind
    /// call, the end of `$after`, the capture and the beneath reload.
    fn site(&mut self, site: u32, _stack: &[(u32, u32, usize, bool)]) {
        if !self.copy {
            self.normal_site(site);
            return;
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
            self.ins(zero(ty));
        }
        let rewind = self.rewind_call(site);
        self.ins(rewind);
        self.close();
        self.post_check(site);
        if beneath.is_empty() {
            return;
        }
        for local in results.iter().rev() {
            self.ins(Instruction::LocalSet(*local));
        }
        for local in beneath.iter().chain(&results) {
            self.ins(Instruction::LocalGet(*local));
        }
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

    fn open_node(&mut self, node: u32, stack: &[(u32, u32, usize, bool)]) {
        let data = &self.ir.nodes[node as usize];
        let Some(open) = data.open else { return };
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
            self.block_type(&[], &results)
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
        self.out.instruction(&instruction);
        self.labels.push(Label::Node);
        self.node_label[node as usize] = self.labels.len() as u32 - 1;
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
