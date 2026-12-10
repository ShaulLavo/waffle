//! The W0 analysis: admission, closure and the per-function projection, with no transform.

use crate::abi;
use crate::admit::{Rejection, Side};
use crate::closure::{Closure, Refinement, SiteCounts};
use crate::liveness::SolveBudget;
use crate::module::{self, Callee, Module, ScanError};
use crate::project::{self, FunctionModel, Indices, ModuleModel, Projection};
use crate::shape::{LoopRows, Normalization};
use crate::walk::{self, FunctionFacts};
use alloc::collections::BTreeSet;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wasmparser::FuncValidatorAllocations;

pub struct AnalyzeOptions {
    /// The suspend leaf: `module.name` of an imported function, or a function's name from the
    /// name section. `None` means the `wafflify.suspend` import.
    pub leaf: Option<String>,
    /// The function whose hottest loop the report reads, by name. `None` means the largest
    /// closure function.
    pub hot: Option<String>,
    pub side: Side,
    /// Word operations the liveness solver may perform over the whole module.
    pub solve_work: u64,
}

impl AnalyzeOptions {
    /// Options for an input module with the default solver budget.
    pub fn input(leaf: Option<String>, hot: Option<String>) -> AnalyzeOptions {
        AnalyzeOptions {
            leaf,
            hot,
            side: Side::Input,
            solve_work: crate::liveness::MAX_MODULE_SOLVE_WORK,
        }
    }
}

#[derive(Debug)]
pub enum AnalyzeError {
    /// The input is not a valid module, or exceeds a limit.
    Invalid(ScanError),
    /// No import or function matches the requested leaf.
    UnknownLeaf(String),
    /// No function has the requested name.
    UnknownHot(String),
}

impl From<ScanError> for AnalyzeError {
    fn from(error: ScanError) -> Self {
        AnalyzeError::Invalid(error)
    }
}

impl core::fmt::Display for AnalyzeError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            AnalyzeError::Invalid(error) => write!(
                f,
                "invalid module at offset {:#x}: {}",
                error.offset, error.message
            ),
            AnalyzeError::UnknownLeaf(leaf) => write!(
                f,
                "no imported function or named function matches leaf `{leaf}`"
            ),
            AnalyzeError::UnknownHot(name) => write!(f, "no function is named `{name}`"),
        }
    }
}

pub struct Leaf {
    pub function: u32,
    pub name: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ClosureRow {
    pub functions: u32,
    pub sites: SiteCounts,
}

/// The saved set U(F) over the closure, in bytes per record.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SavedSets {
    pub total_bytes: u64,
    pub total_locals: u64,
    pub max_bytes: u32,
    pub max_function: Option<u32>,
    pub median_bytes: u32,
    pub p90_bytes: u32,
    /// Functions whose liveness was over the solver's limits, so every local counts as live.
    pub all_live_functions: u32,
    /// Word operations the solver performed over the module.
    pub solve_work: u64,
    /// The largest `blocks × ⌈locals / 64⌉` one solve allocated.
    pub solve_peak_words: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Routing {
    /// Merged routing checks, one per program point with a route target.
    pub checks: u32,
    /// Checks without merging, one per arm with a target (V1b's model).
    pub unmerged_checks: u32,
    pub nested_targets: u32,
    pub routed_ifs: u32,
    /// Trampolines and the NORMAL `br` over them: one `br` per routed `if`.
    pub routed_if_arms: u32,
    pub catch_landings: u32,
}

pub struct HotFunction {
    pub function: u32,
    pub name: Option<String>,
    /// `name` when picked by `--hot`, `largest` when it is the largest closure function.
    pub selected_by_name: bool,
    pub body_bytes: u32,
    pub sites: u32,
    pub saved_bytes: u32,
    pub checks: u32,
    pub max_depth_before: u32,
    pub max_depth_after: u32,
    pub hottest_loop: Option<LoopRows>,
}

pub struct Analysis {
    pub module_bytes: usize,
    pub code_section_bytes: usize,
    pub imported_functions: u32,
    pub defined_functions: u32,
    pub leaf: Option<Leaf>,
    pub rejections: Vec<Rejection>,
    pub dropped_rejections: usize,
    pub asyncify: ClosureRow,
    pub type_index: ClosureRow,
    pub canonical: ClosureRow,
    pub normalization: Normalization,
    pub saved: SavedSets,
    pub routing: Routing,
    pub projection: Projection,
    pub max_depth_after: u32,
    pub max_depth_function: Option<u32>,
    pub hot: Option<HotFunction>,
}

fn resolve_leaf(module: &Module<'_>, spec: Option<&str>) -> Result<Option<Leaf>, AnalyzeError> {
    let (wanted_module, wanted_name) = match spec {
        None => (abi::INTRINSIC_MODULE, abi::SUSPEND_IMPORT),
        Some(spec) => spec.split_once('.').unwrap_or(("", spec)),
    };
    let import = module
        .imports
        .iter()
        .position(|import| import.module == wanted_module && import.name == wanted_name);
    if let Some(index) = import {
        let name = format!("{wanted_module}.{wanted_name}");
        return Ok(Some(Leaf {
            function: index as u32,
            name,
        }));
    }
    let Some(spec) = spec else { return Ok(None) };
    let named = module.names.iter().find(|(_, name)| **name == spec);
    match named {
        Some((&function, name)) => Ok(Some(Leaf {
            function,
            name: String::from(*name),
        })),
        None => Err(AnalyzeError::UnknownLeaf(String::from(spec))),
    }
}

fn row(module: &Module<'_>, leaf: u32, refinement: Refinement) -> ClosureRow {
    let closure = Closure::compute(module, leaf, refinement);
    ClosureRow {
        functions: closure.len(),
        sites: closure.site_counts(module),
    }
}

fn percentile(sorted: &[u32], numerator: usize, denominator: usize) -> u32 {
    if sorted.is_empty() {
        return 0;
    }
    sorted[(sorted.len() - 1) * numerator / denominator]
}

pub fn analyze(bytes: &[u8], options: &AnalyzeOptions) -> Result<Analysis, AnalyzeError> {
    let mut module = module::scan(bytes, options.side)?;
    let leaf = resolve_leaf(&module, options.leaf.as_deref())?;
    let hot_by_name = match &options.hot {
        Some(name) => {
            let found = module
                .names
                .iter()
                .find(|(_, candidate)| **candidate == name.as_str());
            Some(
                *found
                    .ok_or_else(|| AnalyzeError::UnknownHot(name.clone()))?
                    .0,
            )
        }
        None => None,
    };
    let leaf_function = leaf.as_ref().map_or(u32::MAX, |leaf| leaf.function);
    let closure = Closure::compute(&module, leaf_function, Refinement::Canonical);
    let (asyncify, type_index) = match &leaf {
        Some(leaf) => (
            row(&module, leaf.function, Refinement::Asyncify),
            row(&module, leaf.function, Refinement::TypeIndex),
        ),
        None => (ClosureRow::default(), ClosureRow::default()),
    };
    let canonical = ClosureRow {
        functions: closure.len(),
        sites: closure.site_counts(&module),
    };

    let indices = Indices {
        globals: module.globals,
        functions: module.function_count(),
        types: module.type_count,
    };
    let mut admission = core::mem::take(&mut module.admission);
    let bodies = core::mem::take(&mut module.bodies);
    let imported = module.imported_functions();
    let mut allocations = FuncValidatorAllocations::default();
    let mut collector = Collector::default();
    let mut budget = SolveBudget::new(options.solve_work);
    for (defined, pending) in bodies.into_iter().enumerate() {
        let function = imported + defined as u32;
        if !closure.contains(function) {
            allocations = walk::validate(
                pending,
                allocations,
                &mut admission,
                function,
                &module.types,
            )?;
            continue;
        }
        let (facts, reused) = walk::analyze(
            &module,
            &closure,
            pending,
            allocations,
            &mut admission,
            &mut budget,
            function,
        )?;
        allocations = reused;
        collector.add(function, &facts, &indices, hot_by_name);
    }
    let hot = collector.hot.take().map(|mut hot| {
        hot.selected_by_name = hot_by_name.is_some();
        hot.name = module.name(hot.function).map(String::from);
        hot
    });

    let indirect_types = indirect_call_types(&module, &closure);
    let table_slots = module.table_sizes.first().copied().unwrap_or(0);
    collector.projection.module = project::module(
        &ModuleModel {
            saved_globals: &module.saved_globals,
            largest_frame_record: collector.max_saved.0 + abi::record::TRAILER_BYTES,
            indirect_types,
            table_slots,
        },
        &indices,
    );
    admission.name_functions(|function| module.name(function).map(String::from));
    let mut saved = collector.saved_sets();
    saved.solve_work = budget.spent;
    saved.solve_peak_words = budget.peak_words;
    Ok(Analysis {
        module_bytes: module.module_bytes,
        code_section_bytes: (module.code_section.end - module.code_section.start) as usize,
        imported_functions: imported,
        defined_functions: module.defined,
        leaf,
        rejections: Vec::from(admission.rejections()),
        dropped_rejections: admission.dropped(),
        asyncify,
        type_index,
        canonical,
        normalization: collector.normalization,
        saved,
        routing: collector.routing,
        projection: collector.projection,
        max_depth_after: collector.max_depth.0,
        max_depth_function: collector.max_depth.1,
        hot,
    })
}

fn hot_function(function: u32, facts: &FunctionFacts) -> HotFunction {
    HotFunction {
        function,
        name: None,
        selected_by_name: false,
        body_bytes: facts.body_bytes,
        sites: facts.sites.len() as u32,
        saved_bytes: facts.saved_bytes(),
        checks: facts.shape.checks().len() as u32,
        max_depth_before: facts.shape.max_depth_before(),
        max_depth_after: facts.shape.max_depth_after(),
        hottest_loop: facts.hottest_loop(),
    }
}

/// Distinct canonical types of indirect sites, one validator each.
fn indirect_call_types(module: &Module<'_>, closure: &Closure) -> u32 {
    let imported = module.imported_functions();
    let mut types = BTreeSet::new();
    for function in closure.functions() {
        let calls = module.calls.get((function - imported) as usize);
        for call in calls.into_iter().flatten() {
            let Callee::Indirect { type_index, .. } = call.callee else {
                continue;
            };
            if closure.is_site(module, call.callee) {
                types.insert(module.type_id(type_index));
            }
        }
    }
    types.len() as u32
}

#[derive(Default)]
struct Collector {
    function_ids: u32,
    normalization: Normalization,
    routing: Routing,
    projection: Projection,
    saved_bytes: Vec<u32>,
    saved_locals: u64,
    max_saved: (u32, Option<u32>),
    all_live: u32,
    max_depth: (u32, Option<u32>),
    largest: Option<(u32, u32)>,
    hot: Option<HotFunction>,
}

impl Collector {
    /// Adds one closure function. The hot function is the named one, or else the largest so far.
    fn add(
        &mut self,
        function: u32,
        facts: &FunctionFacts,
        indices: &Indices,
        hot_by_name: Option<u32>,
    ) {
        let shape = &facts.shape;
        let checks = shape.checks();
        let (routed_ifs, routed_if_arms) = shape.routed_ifs();
        let normalization = shape.normalization();
        let nested_targets = shape.nested_targets();
        let saved_bytes = facts.saved_bytes();
        let model = FunctionModel {
            function_id: self.function_ids,
            locals: facts.locals,
            local_groups: facts.local_groups,
            body_bytes: facts.body_bytes,
            results: &facts.results,
            saved: &facts.saved,
            spills: facts.spills,
            sites: &facts.sites,
            first_site: 0,
            checks: &checks,
            nested_targets,
            routed_ifs,
            routed_if_arms,
            normalization,
            catch_landings: facts.catch_landings,
        };
        self.projection += project::function(&model, indices);
        self.function_ids += 1;
        self.normalization += normalization;
        self.routing.checks += checks.len() as u32;
        self.routing.unmerged_checks += shape.unmerged_checks();
        self.routing.nested_targets += nested_targets;
        self.routing.routed_ifs += routed_ifs;
        self.routing.routed_if_arms += routed_if_arms;
        self.routing.catch_landings += facts.catch_landings;
        self.saved_bytes.push(saved_bytes);
        self.saved_locals += facts.saved.len() as u64;
        if saved_bytes > self.max_saved.0 || self.max_saved.1.is_none() {
            self.max_saved = (saved_bytes, Some(function));
        }
        self.all_live += u32::from(facts.all_live);
        let depth = shape.max_depth_after();
        if depth > self.max_depth.0 {
            self.max_depth = (depth, Some(function));
        }
        let larger = self
            .largest
            .is_none_or(|(_, bytes)| facts.body_bytes > bytes);
        if larger {
            self.largest = Some((function, facts.body_bytes));
        }
        let hot = match hot_by_name {
            Some(named) => named == function,
            None => larger,
        };
        if hot {
            self.hot = Some(hot_function(function, facts));
        }
    }

    fn saved_sets(&mut self) -> SavedSets {
        self.saved_bytes.sort_unstable();
        SavedSets {
            total_bytes: self.saved_bytes.iter().map(|bytes| u64::from(*bytes)).sum(),
            total_locals: self.saved_locals,
            max_bytes: self.max_saved.0,
            max_function: self.max_saved.1,
            median_bytes: percentile(&self.saved_bytes, 1, 2),
            p90_bytes: percentile(&self.saved_bytes, 9, 10),
            all_live_functions: self.all_live,
            solve_work: 0,
            solve_peak_words: 0,
        }
    }
}
