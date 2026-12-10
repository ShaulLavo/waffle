//! The site-focused IR of one closure function (S4 §4.4).
//!
//! One walk validates the body, records every operator, builds the tree of constructs and feeds
//! the liveness graph. The tree keeps what routing needs: for each construct its arms, and for
//! each arm its items in order (plain operators, sites and nested constructs), plus the operand
//! stack facts normalization needs (values beneath a site's arguments, values beneath a
//! construct, construct parameters).
//!
//! Code the validator marks unreachable is dead: a call there is not a site, and a construct
//! opened there is never routed into, so neither is instrumented.

use crate::admit::{self, Admission, OperatorClass, Rule};
use crate::closure::Closure;
use crate::liveness::{self, CfgBuilder, SolveBudget};
use crate::module::{self, Callee, Module, PendingBody, ScanError};
use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use wasmparser::types::{CoreTypeId, Types};
use wasmparser::{
    BlockType, Catch, CompositeInnerType, FuncType, FuncValidator, FuncValidatorAllocations,
    FunctionBody, Operator, ValType, ValidatorResources,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Function,
    Block,
    Loop,
    If,
    TryTable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Item {
    /// An operator that is neither a site nor a construct's `block`/`else`/`end`.
    Op(u32),
    Site(u32),
    Node(u32),
}

/// The operand stack at a boundary between an arm's items, in the arm's own frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cut {
    /// Reachable and empty: the items on either side share no operand.
    Empty,
    /// Unreachable: no operand is defined.
    Unreachable,
    /// Operands cross the boundary.
    Held,
}

#[derive(Default)]
pub struct Arm {
    pub items: Vec<Item>,
    /// The operand stack before each item and, last, at the arm's end.
    pub cuts: Vec<Cut>,
}

pub struct Node {
    pub kind: Kind,
    /// The opening operator (`block`, `loop`, `if`, `try_table`); `None` for the function.
    pub open: Option<u32>,
    /// Byte offset of the opening operator in the input.
    pub offset: u64,
    pub arms: Vec<Arm>,
    /// Parent node and arm.
    pub parent: Option<(u32, u32)>,
    /// Opened in unreachable code, or inside a dead construct.
    pub dead: bool,
    /// Whether a live site is inside.
    pub has_site: bool,
    /// Construct parameter types.
    pub params: Vec<ValType>,
    /// Result types.
    pub results: Vec<ValType>,
    /// Values in the enclosing frame beneath the construct (and its parameters and condition)
    /// when it is entered, bottom first.
    pub outer: Vec<ValType>,
    /// A `catch` clause of some `try_table` names this construct's label.
    pub catch_target: bool,
    /// Live sites in this subtree: the first ID and the count. IDs follow textual order.
    pub first_site: u32,
    pub sites: u32,
}

pub struct Site {
    pub callee: Callee,
    pub params: Vec<ValType>,
    pub results: Vec<ValType>,
    /// Values beneath the arguments in the current frame, bottom first.
    pub beneath: Vec<ValType>,
}

pub struct FunctionIr<'a> {
    pub ops: Vec<Operator<'a>>,
    pub nodes: Vec<Node>,
    pub sites: Vec<Site>,
    /// Parameters and declared locals, in index order.
    pub locals: Vec<ValType>,
    /// Declared locals, as the body declares them.
    pub declared: Vec<(u32, ValType)>,
    pub results: Vec<ValType>,
    /// Per site, in site order: the non-reference locals live after it.
    pub site_live: Vec<Vec<u32>>,
    /// Liveness was over the solver's limits, so every local counts as live.
    pub all_live: bool,
}

/// Parameter and result types of a block type.
pub fn block_signature(types: &Types, ty: BlockType) -> (Vec<ValType>, Vec<ValType>) {
    match ty {
        BlockType::Empty => (Vec::new(), Vec::new()),
        BlockType::Type(ty) => (Vec::new(), vec![ty]),
        BlockType::FuncType(index) => {
            if index >= types.as_ref().core_type_count_in_module() {
                return (Vec::new(), Vec::new());
            }
            func_type(types, types.as_ref().core_type_at_in_module(index)).map_or_else(
                || (Vec::new(), Vec::new()),
                |func| (Vec::from(func.params()), Vec::from(func.results())),
            )
        }
    }
}

/// Parameter and result types of a callee.
pub fn callee_signature(module: &Module<'_>, callee: Callee) -> (Vec<ValType>, Vec<ValType>) {
    let types = &module.types;
    let id = match callee {
        Callee::Direct(function) => {
            if function >= module.function_count() {
                return (Vec::new(), Vec::new());
            }
            types.as_ref().core_function_at(function)
        }
        Callee::Indirect { type_index, .. } => {
            if type_index >= types.as_ref().core_type_count_in_module() {
                return (Vec::new(), Vec::new());
            }
            types.as_ref().core_type_at_in_module(type_index)
        }
    };
    func_type(types, id).map_or_else(
        || (Vec::new(), Vec::new()),
        |func| (Vec::from(func.params()), Vec::from(func.results())),
    )
}

pub fn func_type(types: &Types, id: CoreTypeId) -> Option<&FuncType> {
    match &types[id].composite_type.inner {
        CompositeInnerType::Func(func) => Some(func),
        _ => None,
    }
}

/// A function's locals: parameters, then declared locals, in index order.
pub struct Locals {
    pub types: Vec<ValType>,
    /// Declaration groups, as the body declares them: (count, type).
    pub declared: Vec<(u32, ValType)>,
}

/// Defines the body's declared locals in the validator, rejecting the types admission refuses.
pub fn define_locals(
    validator: &mut FuncValidator<ValidatorResources>,
    body: &FunctionBody<'_>,
    params: &[ValType],
    admission: &mut Admission,
    function: u32,
) -> Result<Locals, ScanError> {
    let mut types = Vec::from(params);
    let mut declared = Vec::new();
    let mut reader = body.get_locals_reader()?;
    for _ in 0..reader.get_count() {
        let offset = reader.original_position();
        let (count, ty) = reader.read()?;
        validator.define_locals(offset, count, ty)?;
        if !admit::value_type_admitted(ty) {
            admission.reject(Rule::Gc, format!("{ty} local"), Some(function), offset);
        }
        types.extend(core::iter::repeat_n(ty, count as usize));
        declared.push((count, ty));
    }
    Ok(Locals { types, declared })
}

/// Validates a function outside the closure.
pub fn validate(
    pending: PendingBody<'_>,
    allocations: FuncValidatorAllocations,
    admission: &mut Admission,
    function: u32,
    types: &Types,
) -> Result<FuncValidatorAllocations, ScanError> {
    let mut validator = pending.validate.into_validator(allocations);
    let params = func_type(types, types.as_ref().core_function_at(function))
        .map(|func| Vec::from(func.params()));
    define_locals(
        &mut validator,
        &pending.body,
        &params.unwrap_or_default(),
        admission,
        function,
    )?;
    let mut reader = pending.body.get_operators_reader()?;
    while !reader.eof() {
        let (op, offset) = reader.read_with_offset()?;
        validator.op(offset, &op)?;
    }
    reader.finish()?;
    Ok(validator.into_allocations())
}

struct Builder<'m, 'a> {
    module: &'m Module<'a>,
    closure: &'m Closure,
    function: u32,
    ops: Vec<Operator<'a>>,
    nodes: Vec<Node>,
    sites: Vec<Site>,
    site_offsets: Vec<u64>,
    frames: Vec<u32>,
    cfg: CfgBuilder,
    /// Constructs with a reference value beneath them, by node and offset.
    reference_outer: Vec<(u32, u64)>,
    /// Loops a `catch` clause names, by node and offset.
    loop_catches: Vec<(u32, u64)>,
    /// The operand stack before the operator being built.
    cut: Cut,
}

/// Validates and builds the IR of a closure function. Closure-only rules are reported to
/// `admission`.
pub fn build<'a>(
    module: &Module<'a>,
    closure: &Closure,
    pending: PendingBody<'a>,
    allocations: FuncValidatorAllocations,
    admission: &mut Admission,
    budget: &mut SolveBudget,
    function: u32,
) -> Result<(FunctionIr<'a>, FuncValidatorAllocations), ScanError> {
    let types = &module.types;
    let (params, results) = callee_signature(module, Callee::Direct(function));
    let mut validator = pending.validate.into_validator(allocations);
    let Locals {
        types: locals,
        declared,
    } = define_locals(&mut validator, &pending.body, &params, admission, function)?;
    let mut builder = Builder {
        module,
        closure,
        function,
        ops: Vec::new(),
        nodes: vec![Node {
            kind: Kind::Function,
            open: None,
            offset: 0,
            arms: vec![Arm::default()],
            parent: None,
            dead: false,
            has_site: false,
            params: Vec::new(),
            results: results.clone(),
            outer: Vec::new(),
            catch_target: false,
            first_site: 0,
            sites: 0,
        }],
        sites: Vec::new(),
        site_offsets: Vec::new(),
        frames: vec![0],
        cfg: CfgBuilder::new(locals.len() as u32),
        reference_outer: Vec::new(),
        loop_catches: Vec::new(),
        cut: Cut::Empty,
    };
    let mut reader = pending.body.get_operators_reader()?;
    while !reader.eof() {
        let (op, offset) = reader.read_with_offset()?;
        if let OperatorClass::ClosureOnly(rule) = admit::classify(&op) {
            admission.reject(
                rule,
                String::from("in a closure function"),
                Some(function),
                offset,
            );
        }
        builder.operator(op, offset, &validator, types);
        validator.op(offset, &builder.ops[builder.ops.len() - 1])?;
    }
    reader.finish()?;
    let ir = builder.finish(locals, declared, results, admission, budget);
    Ok((ir, validator.into_allocations()))
}

impl<'a> Builder<'_, 'a> {
    fn current_node(&self) -> u32 {
        self.frames.last().copied().unwrap_or(0)
    }

    fn push_item(&mut self, item: Item, cut: Cut) {
        let node = self.current_node() as usize;
        if let Some(arm) = self.nodes[node].arms.last_mut() {
            arm.items.push(item);
            arm.cuts.push(cut);
        }
    }

    /// Ends the current arm with the operand stack at its end.
    fn end_arm(&mut self, cut: Cut) {
        let node = self.current_node() as usize;
        if let Some(arm) = self.nodes[node].arms.last_mut() {
            arm.cuts.push(cut);
        }
    }

    /// The operand stack at the current position, before the next operator.
    fn cut(&self, validator: &FuncValidator<ValidatorResources>) -> Cut {
        let Some(frame) = validator.get_control_frame(0) else {
            return Cut::Unreachable;
        };
        if frame.unreachable || self.nodes[self.current_node() as usize].dead {
            return Cut::Unreachable;
        }
        if validator.operand_stack_height() as usize == frame.height {
            return Cut::Empty;
        }
        Cut::Held
    }

    /// Whether code at the current position is dead: the validator's frame is unreachable, or
    /// the construct holding it is dead.
    fn dead(&self, validator: &FuncValidator<ValidatorResources>) -> bool {
        let frame_dead = validator
            .get_control_frame(0)
            .is_none_or(|frame| frame.unreachable);
        frame_dead || self.nodes[self.current_node() as usize].dead
    }

    /// Operand types in the current frame beneath the top `skip` values, bottom first.
    fn beneath(validator: &FuncValidator<ValidatorResources>, skip: usize) -> Vec<ValType> {
        let Some(frame) = validator.get_control_frame(0) else {
            return Vec::new();
        };
        let above = (validator.operand_stack_height() as usize).saturating_sub(frame.height);
        (skip..above)
            .rev()
            .filter_map(|depth| validator.get_operand_type(depth).flatten())
            .collect()
    }

    fn operator(
        &mut self,
        op: Operator<'a>,
        offset: u64,
        validator: &FuncValidator<ValidatorResources>,
        types: &Types,
    ) {
        let index = self.ops.len() as u32;
        let dead = self.dead(validator);
        self.cut = self.cut(validator);
        if let Some(callee) = module::callee(&op) {
            self.call(&op, index, callee, offset, dead, validator);
            self.ops.push(op);
            return;
        }
        match &op {
            Operator::LocalGet { local_index } => self.cfg.local_get(*local_index),
            Operator::LocalSet { local_index } | Operator::LocalTee { local_index } => {
                self.cfg.local_set(*local_index)
            }
            Operator::Block { blockty } => {
                self.open(
                    Kind::Block,
                    index,
                    *blockty,
                    0,
                    offset,
                    dead,
                    validator,
                    types,
                );
                self.cfg.block();
                self.ops.push(op);
                return;
            }
            Operator::Loop { blockty } => {
                self.open(
                    Kind::Loop,
                    index,
                    *blockty,
                    0,
                    offset,
                    dead,
                    validator,
                    types,
                );
                self.cfg.loop_();
                self.ops.push(op);
                return;
            }
            Operator::If { blockty } => {
                self.open(Kind::If, index, *blockty, 1, offset, dead, validator, types);
                self.cfg.if_();
                self.ops.push(op);
                return;
            }
            Operator::TryTable { try_table } => {
                let labels: Vec<u32> = try_table.catches.iter().map(|c| catch_label(*c)).collect();
                for label in &labels {
                    self.mark_catch_target(*label, offset);
                }
                self.cfg.try_table(&labels);
                let blockty = try_table.ty;
                self.open(
                    Kind::TryTable,
                    index,
                    blockty,
                    0,
                    offset,
                    dead,
                    validator,
                    types,
                );
                self.ops.push(op);
                return;
            }
            Operator::Else => {
                self.end_arm(self.cut);
                let node = self.current_node() as usize;
                self.nodes[node].arms.push(Arm::default());
                self.cfg.else_();
                self.ops.push(op);
                return;
            }
            Operator::End => {
                self.end_arm(self.cut);
                self.cfg.end();
                self.close();
                self.ops.push(op);
                return;
            }
            Operator::Br { relative_depth } => self.cfg.br(*relative_depth),
            Operator::BrIf { relative_depth } => self.cfg.br_if(*relative_depth),
            Operator::BrTable { targets } => {
                let depths = targets
                    .targets()
                    .filter_map(Result::ok)
                    .chain([targets.default()]);
                self.cfg.br_table(depths);
            }
            Operator::Return => self.cfg.return_(),
            Operator::Unreachable => self.cfg.unreachable(),
            Operator::Throw { .. } | Operator::ThrowRef => self.cfg.throw(),
            _ => {}
        }
        self.push_item(Item::Op(index), self.cut);
        self.ops.push(op);
    }

    fn mark_catch_target(&mut self, label: u32, offset: u64) {
        let Some(position) = self.frames.len().checked_sub(1 + label as usize) else {
            return;
        };
        let node = self.frames[position];
        let data = &mut self.nodes[node as usize];
        data.catch_target = true;
        if data.kind == Kind::Loop {
            self.loop_catches.push((node, offset));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn open(
        &mut self,
        kind: Kind,
        index: u32,
        blockty: BlockType,
        condition: usize,
        offset: u64,
        dead: bool,
        validator: &FuncValidator<ValidatorResources>,
        types: &Types,
    ) {
        let (params, results) = block_signature(types, blockty);
        let outer = if dead {
            Vec::new()
        } else {
            Self::beneath(validator, params.len() + condition)
        };
        let id = self.nodes.len() as u32;
        let parent = self.current_node();
        let arm = self.nodes[parent as usize].arms.len() as u32 - 1;
        if outer.iter().any(|ty| admit::is_reference(*ty)) {
            self.reference_outer.push((id, offset));
        }
        self.push_item(Item::Node(id), self.cut);
        self.nodes.push(Node {
            kind,
            open: Some(index),
            offset,
            arms: vec![Arm::default()],
            parent: Some((parent, arm)),
            dead,
            has_site: false,
            params,
            results,
            outer,
            catch_target: false,
            first_site: 0,
            sites: 0,
        });
        self.frames.push(id);
    }

    fn close(&mut self) {
        let Some(node) = self.frames.pop() else {
            return;
        };
        let has_site = self.nodes[node as usize]
            .arms
            .iter()
            .flat_map(|arm| &arm.items)
            .any(|item| match item {
                Item::Site(_) => true,
                Item::Node(child) => self.nodes[*child as usize].has_site,
                Item::Op(_) => false,
            });
        self.nodes[node as usize].has_site = has_site;
    }

    fn call(
        &mut self,
        op: &Operator<'a>,
        index: u32,
        callee: Callee,
        offset: u64,
        dead: bool,
        validator: &FuncValidator<ValidatorResources>,
    ) {
        let tail = matches!(
            op,
            Operator::ReturnCall { .. }
                | Operator::ReturnCallIndirect { .. }
                | Operator::ReturnCallRef { .. }
        );
        let site = !dead && !tail && self.closure.is_site(self.module, callee);
        self.cfg.call(site);
        if tail {
            self.cfg.return_();
        }
        if !site {
            self.push_item(Item::Op(index), self.cut);
            return;
        }
        let (params, results) = callee_signature(self.module, callee);
        let operands = params.len() + usize::from(matches!(callee, Callee::Indirect { .. }));
        let beneath = Self::beneath(validator, operands);
        let id = self.sites.len() as u32;
        self.sites.push(Site {
            callee,
            params,
            results,
            beneath,
        });
        self.site_offsets.push(offset);
        self.push_item(Item::Site(id), self.cut);
    }

    fn reject(&self, admission: &mut Admission, rule: Rule, detail: String, offset: u64) {
        admission.reject(rule, detail, Some(self.function), offset);
    }

    /// Rejects constructs that hold a site but cannot be routed or would carry a reference
    /// across it.
    fn reject_unroutable(&self, admission: &mut Admission) {
        for (site, offset) in self.sites.iter().zip(&self.site_offsets) {
            if site.beneath.iter().any(|ty| admit::is_reference(*ty)) {
                let detail = String::from("reference value beneath a site's arguments");
                self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, *offset);
            }
        }
        for &(node, offset) in &self.reference_outer {
            if self.nodes[node as usize].has_site && !self.nodes[node as usize].dead {
                let detail = String::from("reference value beneath a construct that holds a site");
                self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, offset);
            }
        }
        for &(node, offset) in &self.loop_catches {
            if self.nodes[node as usize].has_site {
                let detail = String::from("a catch clause names a loop that holds a site");
                self.reject(admission, Rule::Unroutable, detail, offset);
            }
        }
        for node in &self.nodes {
            if node.kind == Kind::Loop && node.has_site && !node.dead && !node.params.is_empty() {
                let detail = String::from("loop parameters on a route");
                self.reject(admission, Rule::Unroutable, detail, node.offset);
            }
        }
    }

    /// Rejects a reference local live across a site, or any reference local when liveness was
    /// not solved.
    fn reject_live_references(
        &self,
        live: Option<&[Vec<u64>]>,
        locals: &[ValType],
        admission: &mut Admission,
    ) {
        let Some(sets) = live else {
            if locals.iter().any(|ty| admit::is_reference(*ty)) {
                let detail =
                    String::from("reference local in a function too large to solve liveness for");
                let offset = self.site_offsets.first().copied().unwrap_or(0);
                self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, offset);
            }
            return;
        };
        for (set, offset) in sets.iter().zip(&self.site_offsets) {
            let reference = locals.iter().enumerate().find(|(index, ty)| {
                admit::is_reference(**ty) && liveness::contains(set, *index as u32)
            });
            if let Some((index, ty)) = reference {
                let detail = format!("{ty} local {index} live across a site");
                self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, *offset);
            }
        }
    }

    fn finish(
        mut self,
        locals: Vec<ValType>,
        declared: Vec<(u32, ValType)>,
        results: Vec<ValType>,
        admission: &mut Admission,
        budget: &mut SolveBudget,
    ) -> FunctionIr<'a> {
        self.reject_unroutable(admission);
        self.number_sites();
        let live = core::mem::replace(&mut self.cfg, CfgBuilder::new(0)).solve(budget);
        self.reject_live_references(live.as_deref(), &locals, admission);
        let all_live = live.is_none();
        // A site saves its live non-reference locals; without liveness, every one of them.
        let kept = |set: Option<&[u64]>| -> Vec<u32> {
            (0..locals.len() as u32)
                .filter(|index| set.is_none_or(|set| liveness::contains(set, *index)))
                .filter(|index| !admit::is_reference(locals[*index as usize]))
                .collect()
        };
        let site_live = match &live {
            Some(sets) => sets.iter().map(|set| kept(Some(set))).collect(),
            None => vec![kept(None); self.sites.len()],
        };
        FunctionIr {
            ops: self.ops,
            nodes: self.nodes,
            sites: self.sites,
            locals,
            declared,
            results,
            site_live,
            all_live,
        }
    }

    /// Site IDs are already textual order; record each node's range. Children follow their
    /// parents in node order, so a backward pass sums every subtree.
    fn number_sites(&mut self) {
        let mut first = vec![u32::MAX; self.nodes.len()];
        let mut count = vec![0u32; self.nodes.len()];
        for node in (0..self.nodes.len()).rev() {
            for item in self.nodes[node].arms.iter().flat_map(|arm| &arm.items) {
                if let Item::Site(site) = item {
                    first[node] = first[node].min(*site);
                    count[node] += 1;
                }
            }
            if let Some((parent, _)) = self.nodes[node].parent {
                let parent = parent as usize;
                first[parent] = first[parent].min(first[node]);
                count[parent] += count[node];
            }
        }
        for (node, data) in self.nodes.iter_mut().enumerate() {
            data.first_site = if count[node] == 0 { 0 } else { first[node] };
            data.sites = count[node];
        }
    }
}

pub fn catch_label(catch: Catch) -> u32 {
    match catch {
        Catch::One { label, .. }
        | Catch::OneRef { label, .. }
        | Catch::All { label }
        | Catch::AllRef { label } => label,
    }
}
