//! One walk per function body. Every body is validated here exactly once; closure functions are
//! analyzed in the same walk, reading the validator's operand and control stacks before each
//! operator.
//!
//! Code the validator marks unreachable is dead, and so is everything inside a construct opened
//! there. A call in dead code never runs, so it is not a site: it adds nothing to liveness, to
//! the shape or to the closure-only rules about sites. A tail call is not a site either: its
//! frame is gone before the callee runs, so nothing is live after it.

use crate::admit::{self, Admission, OperatorClass, Rule};
use crate::closure::Closure;
use crate::liveness::{self, CfgBuilder, SolveBudget};
use crate::module::{self, Callee, Module, PendingBody, ScanError};
use crate::project::{self, SiteModel};
use crate::shape::{Kind, LoopRows, Shape, ShapeBuilder, Site, Spills, Values};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wasmparser::types::{CoreTypeId, Types};
use wasmparser::{
    BlockType, Catch, CompositeInnerType, FuncType, FuncValidator, FuncValidatorAllocations,
    FunctionBody, Operator, ValType, ValidatorResources,
};

/// What one closure function contributes to the report.
pub struct FunctionFacts {
    pub shape: Shape,
    pub sites: Vec<SiteModel>,
    /// Index and type of each local in U(F): the function's own locals live across a site, then
    /// the pass's `$idx` and spill locals live across one.
    pub saved: Vec<(u32, ValType)>,
    pub spills: Spills,
    /// Liveness hit the solver's limits; every local counts as live.
    pub all_live: bool,
    pub locals: u32,
    pub local_groups: u32,
    pub results: Vec<ValType>,
    pub catch_landings: u32,
    pub body_bytes: u32,
}

impl FunctionFacts {
    pub fn saved_bytes(&self) -> u32 {
        self.saved
            .iter()
            .map(|(_, ty)| project::value_bytes(*ty))
            .sum()
    }

    pub fn hottest_loop(&self) -> Option<LoopRows> {
        self.shape.hottest_loop()
    }
}

pub fn func_type(types: &Types, id: CoreTypeId) -> Option<&FuncType> {
    match &types[id].composite_type.inner {
        CompositeInnerType::Func(func) => Some(func),
        _ => None,
    }
}

/// Parameter types of a block type. The walk reads an operator before the validator does, so
/// a type index out of range counts as no parameters; validation then fails.
fn block_params(module: &Module<'_>, ty: BlockType) -> Vec<ValType> {
    let BlockType::FuncType(index) = ty else {
        return Vec::new();
    };
    module
        .type_id(index)
        .and_then(|id| func_type(&module.types, id))
        .map(|func| Vec::from(func.params()))
        .unwrap_or_default()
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

struct Walker<'m, 'a> {
    module: &'m Module<'a>,
    closure: &'m Closure,
    function: u32,
    cfg: CfgBuilder,
    shape: ShapeBuilder,
    sites: Vec<SiteModel>,
    site_offsets: Vec<u64>,
    /// Constructs entered with a reference value beneath them, by node and offset.
    reference_outer: Vec<(u32, u64)>,
    landings: Vec<u32>,
    /// Per open construct, the function first: whether it was opened in dead code.
    dead: Vec<bool>,
    /// Loops a `catch` clause names, by node and the clause's offset.
    loop_catches: Vec<(u32, u64)>,
}

/// Validates and analyzes a closure function.
pub fn analyze(
    module: &Module<'_>,
    closure: &Closure,
    pending: PendingBody<'_>,
    allocations: FuncValidatorAllocations,
    admission: &mut Admission,
    budget: &mut SolveBudget,
    function: u32,
) -> Result<(FunctionFacts, FuncValidatorAllocations), ScanError> {
    let types = &module.types;
    let signature = func_type(types, types.as_ref().core_function_at(function));
    let params = signature
        .map(|func| Vec::from(func.params()))
        .unwrap_or_default();
    let results = signature
        .map(|func| Vec::from(func.results()))
        .unwrap_or_default();
    let mut validator = pending.validate.into_validator(allocations);
    let locals = define_locals(&mut validator, &pending.body, &params, admission, function)?;
    let mut walker = Walker {
        module,
        closure,
        function,
        cfg: CfgBuilder::new(locals.types.len() as u32),
        shape: ShapeBuilder::default(),
        sites: Vec::new(),
        site_offsets: Vec::new(),
        reference_outer: Vec::new(),
        landings: Vec::new(),
        dead: alloc::vec![false],
        loop_catches: Vec::new(),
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
        walker.operator(&op, offset, &validator, admission);
        validator.op(offset, &op)?;
    }
    reader.finish()?;
    let facts = walker.finish(locals, results, &pending.body, admission, budget);
    Ok((facts, validator.into_allocations()))
}

impl Walker<'_, '_> {
    fn reject(&self, admission: &mut Admission, rule: Rule, detail: String, offset: u64) {
        admission.reject(rule, detail, Some(self.function), offset);
    }

    /// Whether code at the current position is dead: the validator's frame is unreachable, or a
    /// construct around it was opened in dead code.
    fn is_dead(&self, validator: &FuncValidator<ValidatorResources>) -> bool {
        let unreachable = validator
            .get_control_frame(0)
            .is_none_or(|frame| frame.unreachable);
        unreachable || self.dead.last().copied().unwrap_or(false)
    }

    /// Operand values in the current frame beneath the top `skip`, by type, and whether any of
    /// them is a reference. A value of unknown type counts as an `i32`.
    fn beneath(validator: &FuncValidator<ValidatorResources>, skip: u32) -> (Values, bool) {
        let Some(frame) = validator.get_control_frame(0) else {
            return (Values::default(), false);
        };
        if frame.unreachable {
            return (Values::default(), false);
        }
        let above = (validator.operand_stack_height() as usize).saturating_sub(frame.height);
        let skip = skip as usize;
        if above <= skip {
            return (Values::default(), false);
        }
        let types: Vec<ValType> = (skip..above)
            .map(|depth| match validator.get_operand_type(depth) {
                Some(Some(ty)) => ty,
                _ => ValType::I32,
            })
            .collect();
        let reference = types.iter().any(|ty| admit::is_reference(*ty));
        (Values::of(types), reference)
    }

    fn open(
        &mut self,
        kind: Kind,
        ty: BlockType,
        condition: u32,
        offset: u64,
        validator: &FuncValidator<ValidatorResources>,
    ) -> u32 {
        let params = block_params(self.module, ty);
        let (outer, reference) = Self::beneath(validator, params.len() as u32 + condition);
        self.dead.push(self.is_dead(validator));
        let node = self.shape.open(kind, Values::of(params), outer, offset);
        if reference {
            self.reference_outer.push((node, offset));
        }
        node
    }

    fn operator(
        &mut self,
        op: &Operator<'_>,
        offset: u64,
        validator: &FuncValidator<ValidatorResources>,
        admission: &mut Admission,
    ) {
        if let Some(callee) = module::callee(op) {
            self.call(op, callee, offset, validator, admission);
            return;
        }
        match op {
            Operator::LocalGet { local_index } => self.cfg.local_get(*local_index),
            Operator::LocalSet { local_index } | Operator::LocalTee { local_index } => {
                self.cfg.local_set(*local_index)
            }
            Operator::Block { blockty } => {
                self.open(Kind::Block, *blockty, 0, offset, validator);
                self.cfg.block();
                return;
            }
            Operator::Loop { blockty } => {
                self.open(Kind::Loop, *blockty, 0, offset, validator);
                self.cfg.loop_();
                return;
            }
            Operator::If { blockty } => {
                self.open(Kind::If, *blockty, 1, offset, validator);
                self.cfg.if_();
                return;
            }
            Operator::TryTable { try_table } => {
                self.try_table(try_table, offset, validator);
                return;
            }
            Operator::Else => {
                self.shape.else_();
                self.cfg.else_();
                return;
            }
            Operator::End => {
                self.end(admission);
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
        self.shape.instruction();
    }

    fn try_table(
        &mut self,
        try_table: &wasmparser::TryTable,
        offset: u64,
        validator: &FuncValidator<ValidatorResources>,
    ) {
        let labels: Vec<u32> = try_table
            .catches
            .iter()
            .map(|catch| catch_label(*catch))
            .collect();
        // Catch labels name frames outside the try_table, so resolve them before opening it.
        let targets: Vec<Option<u32>> = labels
            .iter()
            .map(|label| self.shape.label(*label))
            .collect();
        self.cfg.try_table(&labels);
        let node = self.open(Kind::TryTable, try_table.ty, 0, offset, validator);
        for (catch, target) in try_table.catches.iter().zip(targets) {
            let Some(target) = target else { continue };
            self.landings.push(target);
            if self.shape.nodes[target as usize].kind == Kind::Loop {
                self.loop_catches.push((target, offset));
            }
            let values = self.payload_values(*catch);
            if !values.is_empty() && self.shape.nodes[target as usize].kind != Kind::Loop {
                self.shape.payload_catch(node, target, values);
            }
        }
    }

    fn payload_values(&self, catch: Catch) -> Values {
        let tag_params = |tag: u32| {
            let module = self.module;
            module
                .tag_type_id(tag)
                .and_then(|id| func_type(&module.types, id))
                .map(|func| Vec::from(func.params()))
                .unwrap_or_default()
        };
        let exnref = ValType::EXNREF;
        let types = match catch {
            Catch::One { tag, .. } => tag_params(tag),
            Catch::OneRef { tag, .. } => {
                let mut types = tag_params(tag);
                types.push(exnref);
                types
            }
            Catch::All { .. } => Vec::new(),
            Catch::AllRef { .. } => Vec::from([exnref]),
        };
        Values::of(types)
    }

    fn end(&mut self, admission: &mut Admission) {
        self.cfg.end();
        self.dead.pop();
        let Some(node) = self.shape.close() else {
            return;
        };
        if !self.shape.nodes[node as usize].has_site {
            return;
        }
        let Some(&(_, offset)) = self
            .reference_outer
            .iter()
            .find(|(outer, _)| *outer == node)
        else {
            return;
        };
        let detail = String::from("reference value beneath a construct that holds a site");
        self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, offset);
    }

    fn call(
        &mut self,
        op: &Operator<'_>,
        callee: Callee,
        offset: u64,
        validator: &FuncValidator<ValidatorResources>,
        admission: &mut Admission,
    ) {
        let tail = matches!(
            op,
            Operator::ReturnCall { .. }
                | Operator::ReturnCallIndirect { .. }
                | Operator::ReturnCallRef { .. }
        );
        let dead = self.is_dead(validator);
        let site = !dead && !tail && self.closure.is_site(self.module, callee);
        if site {
            self.site(callee, offset, validator, admission);
        } else {
            self.shape.instruction();
        }
        self.cfg.call(site);
        if tail {
            self.cfg.return_();
        }
    }

    fn site(
        &mut self,
        callee: Callee,
        offset: u64,
        validator: &FuncValidator<ValidatorResources>,
        admission: &mut Admission,
    ) {
        let module = self.module;
        let (id, indirect) = match callee {
            Callee::Direct(function) => (module.function_type_id(function), false),
            Callee::Indirect { type_index, .. } => (module.type_id(type_index), true),
        };
        let (params, results) = id
            .and_then(|id| func_type(&module.types, id))
            .map(|func| (Vec::from(func.params()), Vec::from(func.results())))
            .unwrap_or_default();
        let operands = params.len() as u32 + u32::from(indirect);
        let (beneath, reference) = Self::beneath(validator, operands);
        if reference {
            let detail = String::from("reference value beneath a site's arguments");
            self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, offset);
        }
        let result_count = results.len() as u32;
        self.shape.site(Site {
            beneath,
            results: Values::of(results),
        });
        self.sites.push(SiteModel {
            indirect,
            call_bytes: project::call_bytes(callee),
            zero_bytes: project::zero_bytes(&params),
            multi_value: result_count > 1,
            results: result_count,
            post_check_depth: 0,
        });
        self.site_offsets.push(offset);
    }

    /// The routing rule: routes enter loops only at the top and never through a catch landing,
    /// so a loop that holds a site can't be a catch target or take parameters.
    fn check_routes(&self, admission: &mut Admission) {
        let nodes = &self.shape.nodes;
        for &(node, offset) in &self.loop_catches {
            if nodes[node as usize].has_site {
                let detail = String::from("a catch clause names a loop that holds a site");
                self.reject(admission, Rule::Unroutable, detail, offset);
            }
        }
        for node in nodes {
            if node.kind == Kind::Loop && node.has_site && !node.params.is_empty() {
                let detail = String::from("loop parameters on a route");
                self.reject(admission, Rule::Unroutable, detail, node.offset);
            }
        }
    }

    fn finish(
        mut self,
        locals: Locals,
        results: Vec<ValType>,
        body: &FunctionBody<'_>,
        admission: &mut Admission,
        budget: &mut SolveBudget,
    ) -> FunctionFacts {
        self.check_routes(admission);
        let live = core::mem::replace(&mut self.cfg, CfgBuilder::new(0)).solve(budget);
        let all_live = live.is_none();
        let mut union = alloc::vec![0u64; locals.types.len().div_ceil(64)];
        match &live {
            Some(sets) => {
                for (set, offset) in sets.iter().zip(&self.site_offsets) {
                    self.check_references(set, *offset, &locals, admission);
                    for (word, live) in union.iter_mut().zip(set) {
                        *word |= live;
                    }
                }
            }
            None => union.fill(u64::MAX),
        }
        if all_live && locals.types.iter().any(|ty| admit::is_reference(*ty)) {
            let detail =
                String::from("reference local in a function too large to solve liveness for");
            let offset = self.site_offsets.first().copied().unwrap_or(0);
            self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, offset);
        }
        let mut saved: Vec<(u32, ValType)> = locals
            .types
            .iter()
            .enumerate()
            .filter(|(index, ty)| {
                liveness::contains(&union, *index as u32) && !admit::is_reference(**ty)
            })
            .map(|(index, ty)| (index as u32, *ty))
            .collect();
        let shape = self.shape.finish();
        let spills = shape.spills();
        let indirect = self.sites.iter().any(|site| site.indirect);
        let temporaries = project::Temporaries::after(locals.types.len() as u32);
        saved.extend(temporaries.saved(indirect, &spills));
        for (site, depth) in self.sites.iter_mut().zip(shape.post_check_depths()) {
            site.post_check_depth = depth;
        }
        let catch_landings = shape.catch_landings(&self.landings);
        FunctionFacts {
            shape,
            sites: self.sites,
            saved,
            spills,
            all_live,
            locals: locals.types.len() as u32,
            local_groups: locals.declared.len() as u32,
            results,
            catch_landings,
            body_bytes: (body.range().end - body.range().start) as u32,
        }
    }

    fn check_references(
        &self,
        set: &[u64],
        offset: u64,
        locals: &Locals,
        admission: &mut Admission,
    ) {
        let live_reference = locals.types.iter().enumerate().find(|(index, ty)| {
            admit::is_reference(**ty) && liveness::contains(set, *index as u32)
        });
        if let Some((index, ty)) = live_reference {
            let detail = format!("{ty} local {index} live across a site");
            self.reject(admission, Rule::ReferenceLiveAcrossSite, detail, offset);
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
