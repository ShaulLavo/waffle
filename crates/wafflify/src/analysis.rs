//! The report's analysis: admission and the closure, with no transform. Closure functions are
//! admitted by the same walk the transform builds its IR with, so the report and the transform
//! reject the same modules.

use crate::abi;
use crate::admit::{Rejection, Side};
use crate::closure::{Closure, Refinement, SiteCounts};
use crate::ir;
use crate::liveness::SolveBudget;
use crate::module::{self, Module, ScanError};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wasmparser::FuncValidatorAllocations;

pub struct AnalyzeOptions {
    /// The suspend leaf: `module.name` of an imported function, or a function's name from the
    /// name section. `None` means the `wafflify.suspend` import.
    pub leaf: Option<String>,
    pub side: Side,
    /// Word operations the liveness solver may perform over the whole module.
    pub solve_work: u64,
}

impl AnalyzeOptions {
    /// Options for an input module with the default solver budget.
    pub fn input(leaf: Option<String>) -> AnalyzeOptions {
        AnalyzeOptions {
            leaf,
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

/// The liveness solver over the closure.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Liveness {
    /// Closure functions over the solver's limits, so every local counts as live.
    pub all_live_functions: u32,
    /// Word operations the solver performed over the module.
    pub solve_work: u64,
    /// The largest `blocks × ⌈locals / 64⌉` one solve allocated.
    pub solve_peak_words: u64,
}

impl Analysis {
    /// Whether the leaf is the `wafflify.suspend` import, the only leaf the transform takes.
    pub fn leaf_is_suspend(&self) -> bool {
        let Some(leaf) = &self.leaf else {
            return false;
        };
        let suspend = format!("{}.{}", abi::INTRINSIC_MODULE, abi::SUSPEND_IMPORT);
        leaf.function < self.imported_functions && leaf.name == suspend
    }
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
    pub liveness: Liveness,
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
    let Some((&function, name)) = named else {
        return Err(AnalyzeError::UnknownLeaf(String::from(spec)));
    };
    // A debug name can alias an import; the leaf is still named by what it imports, so every
    // reader of `Leaf::name` sees the same import whichever way it was requested.
    let name = match module.imports.get(function as usize) {
        Some(import) => format!("{}.{}", import.module, import.name),
        None => String::from(*name),
    };
    Ok(Some(Leaf { function, name }))
}

fn row(module: &Module<'_>, leaf: u32, refinement: Refinement) -> ClosureRow {
    let closure = Closure::compute(module, leaf, refinement);
    ClosureRow {
        functions: closure.len(),
        sites: closure.site_counts(module),
    }
}

pub fn analyze(bytes: &[u8], options: &AnalyzeOptions) -> Result<Analysis, AnalyzeError> {
    let mut module = module::scan(bytes, options.side)?;
    let leaf = resolve_leaf(&module, options.leaf.as_deref())?;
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
    let mut admission = core::mem::take(&mut module.admission);
    let bodies = core::mem::take(&mut module.bodies);
    let imported = module.imported_functions();
    let mut allocations = FuncValidatorAllocations::default();
    let mut budget = SolveBudget::new(options.solve_work);
    let mut liveness = Liveness::default();
    for (defined, pending) in bodies.into_iter().enumerate() {
        let function = imported + defined as u32;
        if !closure.contains(function) {
            allocations = ir::validate(
                pending,
                allocations,
                &mut admission,
                function,
                &module.types,
            )?;
            continue;
        }
        let built = ir::build(
            &module,
            &closure,
            pending,
            allocations,
            &mut admission,
            &mut budget,
            function,
        )?;
        allocations = built.1;
        liveness.all_live_functions += u32::from(built.0.all_live);
    }
    liveness.solve_work = budget.spent;
    liveness.solve_peak_words = budget.peak_words;
    admission.name_functions(|function| module.name(function).map(String::from));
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
        liveness,
    })
}
