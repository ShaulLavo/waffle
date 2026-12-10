//! The fork continuation transform (S4 §4.4–4.6): one module in, the transformed module out.
//!
//! The pass scans and admits the input, computes the closure over `wafflify.suspend`, emits
//! every closure function with sites, then writes the module again with:
//! - the suspend import removed and its calls pointed at the generated leaf;
//! - the generated functions (leaf, root wrapper, ABI exports, arena chunk management, record
//!   and layout helpers) appended after the module's own;
//! - the pass's globals appended after the module's own;
//! - `_start` exported as the root wrapper, and the ABI exports added;
//! - the name section rebuilt with the new indices and the generated names.
//!
//! The output is validated in full and scanned as the pass's output before it is returned.

use crate::abi;
use crate::admit::{Admission, Rejection, Rule, Side};
use crate::closure::{Closure, Refinement};
use crate::emit::{self, Copies, Remap, Rewind};
use crate::functions::FunctionMap;
use crate::hints::{self, BRANCH_HINT_SECTION, FunctionHints};
use crate::ir;
use crate::liveness::SolveBudget;
use crate::module::{self, Module, ScanError};
use crate::runtime::{self, Levers, PassFunctions, PassGlobals, RuntimeError, Shared, TypeTable};
use alloc::borrow::Cow;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wasm_encoder::reencode::Reencode;
use wasm_encoder::{
    BranchHint, CodeSection, ConstExpr, CustomSection, DataCountSection, DataSection,
    ElementSection, EntityType, ExportKind, ExportSection, Function, FunctionSection,
    GlobalSection, GlobalType, ImportSection, IndirectNameMap, MemorySection, NameMap, NameSection,
    TableSection, TagSection, TypeSection,
};
use wasmparser::{
    CompositeInnerType, ExternalKind, FuncValidatorAllocations, Name, Parser, Payload, TypeRef,
    ValType, Validator, WasmFeatures,
};

/// The largest function body, in encoded bytes, that JavaScriptCore compiles with its optimizing
/// tier (`maximumOMGCandidateCost`). A larger body runs unoptimized in Safari for the life of the
/// page.
pub const OPTIMIZING_TIER_MAX_BODY_BYTES: u32 = 100_000;

/// The default split threshold: a rewind copy whose emitted body is over this many bytes is split
/// into a restore prologue and a resume body. It sits under
/// [`OPTIMIZING_TIER_MAX_BODY_BYTES`] with a margin for engines that measure a body a little
/// differently.
pub const SPLIT_COPIES_ABOVE: u32 = 96_000;

#[derive(Clone, Copy, Debug)]
pub struct TransformOptions {
    pub levers: Levers,
    /// Split every rewind copy whose emitted body is over this many bytes into a restore
    /// prologue, in the copy's slot, and a resume body that takes the frame's locals as
    /// parameters. Zero splits every copy.
    pub split_copies_above: u32,
}

impl Default for TransformOptions {
    fn default() -> Self {
        TransformOptions {
            levers: Levers::default(),
            split_copies_above: SPLIT_COPIES_ABOVE,
        }
    }
}

#[derive(Debug)]
pub enum TransformError {
    /// The input is not a valid module, or exceeds a limit.
    Invalid(ScanError),
    /// The input has no `wafflify.suspend` import, so there is nothing to transform.
    NoSuspend,
    /// Admission rejected the input.
    Rejected {
        rejections: Vec<Rejection>,
        dropped: usize,
    },
    /// The pass produced an invalid module. This is a bug in the pass.
    Output(String),
}

impl From<ScanError> for TransformError {
    fn from(error: ScanError) -> Self {
        TransformError::Invalid(error)
    }
}

impl From<wasmparser::BinaryReaderError> for TransformError {
    fn from(error: wasmparser::BinaryReaderError) -> Self {
        TransformError::Invalid(error.into())
    }
}

/// The pass asked its generated code for a value it can't record or encode. Admission keeps
/// such values from reaching a record, so this is a bug in the pass.
impl From<RuntimeError> for TransformError {
    fn from(error: RuntimeError) -> Self {
        TransformError::Output(format!("{error:?}"))
    }
}

impl<E: core::fmt::Debug> From<wasm_encoder::reencode::Error<E>> for TransformError {
    fn from(error: wasm_encoder::reencode::Error<E>) -> Self {
        TransformError::Invalid(ScanError {
            message: format!("{error:?}"),
            offset: 0,
        })
    }
}

impl core::fmt::Display for TransformError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            TransformError::Invalid(error) => write!(
                f,
                "invalid module at offset {:#x}: {}",
                error.offset, error.message
            ),
            TransformError::NoSuspend => write!(
                f,
                "no {}.{} import to transform",
                abi::INTRINSIC_MODULE,
                abi::SUSPEND_IMPORT
            ),
            TransformError::Rejected {
                rejections,
                dropped,
            } => {
                for rejection in rejections {
                    writeln!(f, "{rejection}")?;
                }
                if *dropped > 0 {
                    writeln!(f, "and {dropped} more rejections")?;
                }
                Ok(())
            }
            TransformError::Output(message) => {
                write!(f, "transform produced an invalid module: {message}")
            }
        }
    }
}

/// What the transform did, for the size report.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TransformStats {
    pub input_bytes: usize,
    pub output_bytes: usize,
    pub input_code_bytes: usize,
    pub output_code_bytes: usize,
    pub closure_functions: u32,
    /// Closure functions with a live site, which the pass rewrote.
    pub transformed_functions: u32,
    pub sites: u32,
    pub indirect_sites: u32,
    pub checks: u32,
    /// Distinct layouts of saved value types: with layout helpers, the number of save and restore
    /// pairs.
    pub layouts: u32,
    /// Encoded bytes of the rewritten closure function bodies.
    pub transformed_body_bytes: usize,
    /// The same bodies before the pass.
    pub original_body_bytes: usize,
    /// Encoded bytes of the layout helpers.
    pub layout_helper_bytes: usize,
    /// Encoded bytes of the shared push and pop helpers.
    pub record_helper_bytes: usize,
    /// Encoded bytes of the leaf, root wrapper, ABI exports and chunk management.
    pub runtime_bytes: usize,
    pub max_record_bytes: u32,
    /// Transformed functions whose liveness was over the solver's limits.
    pub all_live_functions: u32,
    pub globals_image_bytes: u32,
    /// Mode tests hinted not taken, and the encoded size of their custom section.
    pub branch_hints: u32,
    pub branch_hint_bytes: usize,
    /// Encoded bytes of the rewind copies, and of the copies of transformed functions only.
    pub copy_bytes: usize,
    pub copy_body_bytes: usize,
    /// Where the copies sit: the first copy's function index, how many there are, and the
    /// copies table, which exists only when the program has indirect sites.
    pub copy_base: u32,
    pub copy_count: u32,
    pub copy_table: Option<u32>,
    /// Split copies: how many there are, the first resume body's function index (resume bodies
    /// follow every other function) and the resume bodies' encoded bytes.
    pub split_copies: u32,
    pub resume_base: u32,
    pub resume_bytes: usize,
    /// The largest body on the rewind path (a copy, a restore prologue or a resume body), and how
    /// many such bodies are over [`OPTIMIZING_TIER_MAX_BODY_BYTES`].
    pub largest_rewind_body_bytes: usize,
    pub rewind_bodies_over_cutoff: u32,
}

pub struct Transformed {
    /// The module, with its branch-hint section.
    pub bytes: Vec<u8>,
    /// The same hints as a list, for a pass that moves code after this one.
    pub hints: Vec<FunctionHints>,
    /// Where each defined function and rewind copy came from.
    pub functions: FunctionMap,
    pub stats: TransformStats,
}

/// What the pass reads from the input besides [`Module`].
#[derive(Default)]
struct Facts<'a> {
    imported_globals: u32,
    /// Imported and defined tables: the copies table comes after them.
    tables: u32,
    /// Defined mutable numeric globals: the globals image, in index order.
    saved_globals: Vec<(u32, ValType)>,
    exports: Vec<(&'a str, ExternalKind, u32)>,
    /// Function types the pass may reuse: singleton, final, without a supertype.
    plain_types: Vec<(u32, Vec<ValType>, Vec<ValType>)>,
    module_name: Option<&'a str>,
    local_names: Vec<(u32, Vec<(u32, &'a str)>)>,
    global_names: Vec<(u32, &'a str)>,
}

fn facts(bytes: &[u8]) -> Result<Facts<'_>, TransformError> {
    let mut facts = Facts::default();
    for payload in Parser::new(0).parse_all(bytes) {
        match payload? {
            Payload::ImportSection(reader) => import_facts(reader, &mut facts)?,
            Payload::TypeSection(reader) => type_facts(reader, &mut facts)?,
            Payload::TableSection(reader) => facts.tables += reader.count(),
            Payload::GlobalSection(reader) => global_facts(reader, &mut facts)?,
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export?;
                    facts.exports.push((export.name, export.kind, export.index));
                }
            }
            Payload::CustomSection(reader) if reader.name() == "name" => {
                let names = wasmparser::NameSectionReader::new(wasmparser::BinaryReader::new(
                    reader.data(),
                    reader.data_offset(),
                ));
                name_facts(names, &mut facts);
            }
            _ => {}
        }
    }
    Ok(facts)
}

/// Counts imported globals and tables: defined ones are numbered after them.
fn import_facts(
    reader: wasmparser::ImportSectionReader<'_>,
    facts: &mut Facts<'_>,
) -> Result<(), TransformError> {
    for import in reader.into_imports() {
        match import?.ty {
            TypeRef::Global(_) => facts.imported_globals += 1,
            TypeRef::Table(_) => facts.tables += 1,
            _ => {}
        }
    }
    Ok(())
}

/// The globals image: defined mutable numeric globals, in index order.
fn global_facts(
    reader: wasmparser::GlobalSectionReader<'_>,
    facts: &mut Facts<'_>,
) -> Result<(), TransformError> {
    for (index, global) in (facts.imported_globals..).zip(reader) {
        let ty = global?.ty;
        if ty.mutable && !crate::admit::is_reference(ty.content_type) {
            facts.saved_globals.push((index, ty.content_type));
        }
    }
    Ok(())
}

fn type_facts<'a>(
    reader: wasmparser::TypeSectionReader<'a>,
    facts: &mut Facts<'a>,
) -> Result<(), TransformError> {
    let mut index = 0;
    for group in reader {
        let group = group?;
        let explicit = group.is_explicit_rec_group();
        for sub in group.into_types() {
            let plain = !explicit && sub.is_final && sub.supertype_idxs.is_empty();
            if let (true, CompositeInnerType::Func(func)) = (plain, &sub.composite_type.inner) {
                facts.plain_types.push((
                    index,
                    Vec::from(func.params()),
                    Vec::from(func.results()),
                ));
            }
            index += 1;
        }
    }
    Ok(())
}

/// A malformed name section only costs names.
fn name_facts<'a>(reader: wasmparser::NameSectionReader<'a>, facts: &mut Facts<'a>) {
    for subsection in reader.into_iter().flatten() {
        match subsection {
            Name::Module { name, .. } => facts.module_name = Some(name),
            Name::Local(map) => {
                for function in map.into_iter().flatten() {
                    let names = function.names.flatten();
                    let names = names.map(|naming| (naming.index, naming.name)).collect();
                    facts.local_names.push((function.index, names));
                }
            }
            Name::Global(map) => {
                let names = map.into_iter().flatten();
                facts
                    .global_names
                    .extend(names.map(|naming| (naming.index, naming.name)));
            }
            _ => {}
        }
    }
}

/// The root: the defined function exported as `_start`. Admission rejects a module without one
/// (`missing-root`).
fn root_of(module: &Module<'_>, facts: &Facts<'_>) -> Option<u32> {
    facts
        .exports
        .iter()
        .find(|(name, kind, _)| *name == abi::ROOT_EXPORT && *kind == ExternalKind::Func)
        .map(|(_, _, index)| *index)
        .filter(|index| *index >= module.imported_functions())
}

/// The transformed code of every defined function.
struct Code {
    section: CodeSection,
    /// Rewind copies with their type indices, by ordinal.
    copies: Vec<(u32, Function)>,
    /// Resume bodies with their type indices, from `stats.resume_base`.
    resumes: Vec<(u32, Function)>,
    /// The input function of each resume body, in order.
    resumed: Vec<u32>,
    hints: Vec<FunctionHints>,
    stats: TransformStats,
}

/// Split copies while emission runs: each prologue waits for its resume body's index, which
/// follows every function the pass generates.
#[derive(Default)]
struct Splits {
    /// The prologue and its slot in the copies.
    prologues: Vec<(usize, emit::Prologue)>,
    /// The resume body's type, body and hints.
    resumes: Vec<(u32, Function, Vec<BranchHint>)>,
    resumed: Vec<u32>,
}

/// A pass bug while emitting one function's code, worded like admission's rejections.
fn emit_error(module: &Module<'_>, function: u32, error: RuntimeError) -> TransformError {
    let Some(name) = module.name(function) else {
        return TransformError::Output(format!("in function {function}: {error:?}"));
    };
    TransformError::Output(format!("in function {function} `{name}`: {error:?}"))
}

fn emit_code(
    module: &mut Module<'_>,
    closure: &Closure,
    shared: &mut Shared,
    remap: &mut Remap,
    copies: &Copies,
    admission: &mut Admission,
    split_above: u32,
) -> Result<Code, TransformError> {
    let budget = &mut SolveBudget::default();
    let mut section = CodeSection::new();
    let mut hints = Vec::new();
    let mut copy_bodies: Vec<(u32, Function)> = Vec::new();
    let mut copy_hints: Vec<(u32, Vec<BranchHint>)> = Vec::new();
    let mut splits = Splits::default();
    let mut stats = TransformStats {
        closure_functions: closure.len(),
        ..TransformStats::default()
    };
    let mut allocations = FuncValidatorAllocations::default();
    let imported = module.imported_functions();
    let bodies = core::mem::take(&mut module.bodies);
    for (position, pending) in bodies.into_iter().enumerate() {
        let function = imported + position as u32;
        let body = pending.body.clone();
        if !closure.contains(function) {
            allocations = ir::validate(pending, allocations, admission, function, &module.types)?;
            remap.parse_function_body(&mut section, body)?;
            continue;
        }
        let (ir, returned) = ir::build(
            module,
            closure,
            pending,
            allocations,
            admission,
            budget,
            function,
        )?;
        allocations = returned;
        let emitted = if admission.is_admitted() {
            let ordinal = copies.ordinal[&function];
            emit::function(&ir, shared, remap, copies, ordinal, split_above)
                .map_err(|error| emit_error(module, function, error))?
        } else {
            None
        };
        let ty = module.function_types[function as usize];
        let Some(emitted) = emitted else {
            remap.parse_function_body(&mut section, body)?;
            copy_bodies.push((ty, unreachable_body()));
            continue;
        };
        match emitted.rewind {
            Rewind::Whole(copy, hints) => {
                stats.copy_body_bytes += copy.byte_len();
                stats.branch_hints += hints.len() as u32;
                copy_hints.push((copies.base + copies.ordinal[&function], hints));
                copy_bodies.push((ty, copy));
            }
            Rewind::Split(split) => {
                let resume_type = shared.types.index(&split.params, &ir.results)?;
                splits.prologues.push((copy_bodies.len(), split.prologue));
                splits
                    .resumes
                    .push((resume_type, split.resume, split.hints));
                splits.resumed.push(function);
                copy_bodies.push((ty, unreachable_body()));
            }
        }
        let record = runtime::record_bytes(&emitted.layout)?;
        if record > runtime::MAX_RECORD_BYTES {
            let detail = format!("a {record}-byte record");
            admission.reject(Rule::RecordTooLarge, detail, Some(function), 0);
        }
        stats.transformed_functions += 1;
        stats.all_live_functions += u32::from(ir.all_live);
        stats.sites += emitted.sites;
        stats.indirect_sites += ir
            .sites
            .iter()
            .filter(|site| matches!(site.callee, module::Callee::Indirect { .. }))
            .count() as u32;
        stats.checks += emitted.checks;
        stats.max_record_bytes = stats.max_record_bytes.max(record);
        let range = body.range();
        stats.original_body_bytes += (range.end - range.start) as usize;
        stats.transformed_body_bytes += emitted.function.byte_len();
        stats.branch_hints += emitted.hints.len() as u32;
        section.function(&emitted.function);
        push_hints(&mut hints, remap.function(function), emitted.hints);
    }
    // Every layout exists by now, so the resume bodies' indices are known.
    let resume_base = shared.functions.layouts + 2 * shared.layouts.len() as u32;
    let resumed = core::mem::take(&mut splits.resumed);
    let resumes = place_resumes(
        splits,
        resume_base,
        &mut copy_bodies,
        &mut copy_hints,
        &mut stats,
    );
    for (index, function_hints) in copy_hints {
        push_hints(&mut hints, index, function_hints);
    }
    Ok(Code {
        section,
        copies: copy_bodies,
        resumes,
        resumed,
        hints,
        stats,
    })
}

/// Records one function's hints: functions come in increasing index order.
fn push_hints(list: &mut Vec<FunctionHints>, function: u32, hints: Vec<BranchHint>) {
    list.push(FunctionHints { function, hints });
}

/// Places the resume bodies from `resume_base`, after every other function: finishes each
/// prologue's call into its copy slot and returns the resume bodies with their type indices.
fn place_resumes(
    splits: Splits,
    resume_base: u32,
    copy_bodies: &mut [(u32, Function)],
    copy_hints: &mut Vec<(u32, Vec<BranchHint>)>,
    stats: &mut TransformStats,
) -> Vec<(u32, Function)> {
    for (index, (slot, prologue)) in (resume_base..).zip(splits.prologues) {
        let prologue = prologue.finish(index);
        stats.copy_body_bytes += prologue.byte_len();
        copy_bodies[slot].1 = prologue;
    }
    let mut resumes = Vec::new();
    for (index, (ty, body, hints)) in (resume_base..).zip(splits.resumes) {
        stats.resume_bytes += body.byte_len();
        stats.branch_hints += hints.len() as u32;
        copy_hints.push((index, hints));
        resumes.push((ty, body));
    }
    stats.split_copies = resumes.len() as u32;
    stats.resume_base = resume_base;
    resumes
}

/// Records one rewind-path body's size against the optimizing tier's cutoff.
fn measure_rewind_body(stats: &mut TransformStats, bytes: usize) {
    stats.largest_rewind_body_bytes = stats.largest_rewind_body_bytes.max(bytes);
    if bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize {
        stats.rewind_bodies_over_cutoff += 1;
    }
}

/// The copy of a closure function that has no live site: it is never on a captured stack.
fn unreachable_body() -> Function {
    let mut body = Function::new([]);
    body.instruction(&wasm_encoder::Instruction::Unreachable);
    body.instruction(&wasm_encoder::Instruction::End);
    body
}

/// Rewind copies, by ordinal: every defined closure function, in index order.
fn copies_of(module: &Module<'_>, closure: &Closure, base: u32, table: u32) -> Copies {
    let imported = module.imported_functions();
    let ordinal = (imported..module.function_count())
        .filter(|function| closure.contains(*function))
        .enumerate()
        .map(|(ordinal, function)| (function, ordinal as u32))
        .collect();
    Copies {
        base,
        ordinal,
        table,
    }
}

/// The generated functions, in index order, with their type indices.
struct Generated {
    types: Vec<u32>,
    bodies: Vec<Function>,
}

impl Generated {
    fn push(&mut self, ty: u32, body: Function) -> usize {
        let bytes = body.byte_len();
        self.types.push(ty);
        self.bodies.push(body);
        bytes
    }
}

fn generate(
    module: &Module<'_>,
    shared: &mut Shared,
    root: (u32, u32, Option<u32>),
    copies: Vec<(u32, Function)>,
    resumes: Vec<(u32, Function)>,
    saved_globals: &[(u32, ValType)],
    stats: &mut TransformStats,
) -> Result<Generated, RuntimeError> {
    use ValType::I32;
    let mut generated = Generated {
        types: Vec::new(),
        bodies: Vec::new(),
    };
    let (root_input, root_output, root_copy) = root;
    for (ty, body) in copies {
        let bytes = generated.push(ty, body);
        stats.copy_bytes += bytes;
        measure_rewind_body(stats, bytes);
    }
    let (params, results) = ir::callee_signature(module, module::Callee::Direct(root_input));
    let root_type = module.function_types[root_input as usize];
    let image: Vec<ValType> = saved_globals.iter().map(|(_, ty)| *ty).collect();
    // Every layout exists by now, so the chunk class covers every record.
    let largest = shared.largest_record(&image)?;
    let fixed = [
        (
            shared.types.index(&[I32, I32], &[I32])?,
            runtime::leaf(shared),
        ),
        (
            root_type,
            runtime::root(
                shared,
                root_output,
                root_copy.map(|copy| (copy, root_type)),
                &params,
                &results,
                saved_globals,
            )?,
        ),
        (shared.types.index(&[I32], &[])?, runtime::rewind(shared)),
        (
            shared.types.index(&[], &[I32])?,
            runtime::getter(shared.globals.mode),
        ),
        (
            shared.types.index(&[], &[I32])?,
            runtime::getter(shared.globals.arena),
        ),
        (
            shared.types.index(&[I32], &[])?,
            runtime::grow(shared, largest),
        ),
        (shared.types.index(&[], &[])?, runtime::pop_chunk(shared)),
    ];
    for (ty, body) in fixed {
        stats.runtime_bytes += generated.push(ty, body);
    }
    if shared.levers.record_helpers {
        let push = (
            shared.types.index(&[I32, I32, I32], &[I32])?,
            runtime::push(shared),
        );
        let pop = (
            shared.types.index(&[I32, I32], &[I32])?,
            runtime::pop(shared),
        );
        for (ty, body) in [push, pop] {
            stats.record_helper_bytes += generated.push(ty, body);
        }
    }
    let layouts = shared.layouts.clone();
    for layout in &layouts {
        let save = shared.types.index(&runtime::save_signature(layout), &[])?;
        let restore = shared
            .types
            .index(&[I32], &runtime::restore_results(layout))?;
        let save_body = runtime::save_helper(shared, layout)?;
        let restore_body = runtime::restore_helper(shared, layout)?;
        stats.layout_helper_bytes += generated.push(save, save_body);
        stats.layout_helper_bytes += generated.push(restore, restore_body);
    }
    stats.layouts = layouts.len() as u32;
    for (ty, body) in resumes {
        let bytes = generated.push(ty, body);
        measure_rewind_body(stats, bytes);
    }
    Ok(generated)
}

/// Transforms one module.
pub fn transform(bytes: &[u8], options: &TransformOptions) -> Result<Transformed, TransformError> {
    let mut module = module::scan(bytes, Side::Input)?;
    let suspend = module
        .imports
        .iter()
        .position(|import| {
            import.module == abi::INTRINSIC_MODULE && import.name == abi::SUSPEND_IMPORT
        })
        .ok_or(TransformError::NoSuspend)? as u32;
    let facts = facts(bytes)?;
    let mut admission = core::mem::take(&mut module.admission);
    let root = root_of(&module, &facts);
    let closure = Closure::compute(&module, suspend, Refinement::Canonical);
    let levers = options.levers;
    let originals = module.function_count() - 1;
    let copies = copies_of(&module, &closure, originals, facts.tables);
    let functions = PassFunctions::after(originals + copies.ordinal.len() as u32, &levers);
    let globals = PassGlobals::after(module.globals);
    let types = TypeTable::new(module.type_count, facts.plain_types.iter().cloned())?;
    let mut shared = Shared::new(levers, globals, functions, types);
    let mut remap = Remap {
        suspend,
        leaf: functions.leaf,
    };
    let mut code = emit_code(
        &mut module,
        &closure,
        &mut shared,
        &mut remap,
        &copies,
        &mut admission,
        options.split_copies_above,
    )?;
    let globals_image: Vec<ValType> = facts.saved_globals.iter().map(|(_, ty)| *ty).collect();
    let image_bytes = runtime::record_bytes(&globals_image)?;
    let (Some(root), true) = (root, admission.is_admitted()) else {
        admission.name_functions(|function| module.name(function).map(String::from));
        return Err(TransformError::Rejected {
            rejections: Vec::from(admission.rejections()),
            dropped: admission.dropped(),
        });
    };
    code.stats.globals_image_bytes = image_bytes;
    let generated = generate(
        &module,
        &mut shared,
        (
            root,
            remap.function(root),
            copies
                .ordinal
                .get(&root)
                .map(|ordinal| copies.base + ordinal),
        ),
        core::mem::take(&mut code.copies),
        core::mem::take(&mut code.resumes),
        &facts.saved_globals,
        &mut code.stats,
    )?;
    for body in &generated.bodies {
        code.section.function(body);
    }
    let sources = function_map(
        &module,
        &remap,
        &copies,
        (code.stats.resume_base, &code.resumed),
    );
    let writer = Writer {
        module: &module,
        facts: &facts,
        shared: &shared,
        remap,
        generated: &generated,
        copies: &copies,
        resumed: (code.stats.resume_base, &code.resumed),
        copies_table: code.stats.indirect_sites > 0,
        root: functions.root,
        out: wasm_encoder::Module::new(),
        written: 0,
    };
    code.stats.copy_base = copies.base;
    code.stats.copy_count = copies.ordinal.len() as u32;
    code.stats.copy_table = (code.stats.indirect_sites > 0).then_some(copies.table);
    let output = writer.write(bytes, code.section, &code.hints)?;
    verify(&output)?;
    let mut stats = code.stats;
    stats.branch_hint_bytes = hints::encoded_len(&code.hints);
    stats.input_bytes = bytes.len();
    stats.output_bytes = output.len();
    stats.input_code_bytes = module.code_section.end as usize - module.code_section.start as usize;
    stats.output_code_bytes = code_section_bytes(&output);
    Ok(Transformed {
        bytes: output,
        hints: code.hints,
        functions: sources,
        stats,
    })
}

/// Each defined function at its new index, then each rewind copy, then each resume body, mapped
/// to its source.
fn function_map(
    module: &Module<'_>,
    remap: &Remap,
    copies: &Copies,
    (resume_base, resumed): (u32, &[u32]),
) -> FunctionMap {
    let mut map = FunctionMap::default();
    for function in module.imported_functions()..module.function_count() {
        map.push(remap.function(function), function);
    }
    let mut copied: Vec<(u32, u32)> = copies
        .ordinal
        .iter()
        .map(|(function, ordinal)| (copies.base + ordinal, *function))
        .collect();
    copied.sort_unstable();
    for (copy, function) in copied {
        map.push(copy, function);
    }
    for (resume, function) in (resume_base..).zip(resumed) {
        map.push(resume, *function);
    }
    map
}

fn code_section_bytes(bytes: &[u8]) -> usize {
    Parser::new(0)
        .parse_all(bytes)
        .find_map(|payload| match payload {
            Ok(Payload::CodeSectionStart {
                unchecked_range, ..
            }) => Some((unchecked_range.end - unchecked_range.start) as usize),
            _ => None,
        })
        .unwrap_or(0)
}

fn verify(output: &[u8]) -> Result<(), TransformError> {
    let scanned = module::scan(output, Side::Output)
        .map_err(|error| TransformError::Output(error.message))?;
    if let Some(rejection) = scanned.admission.rejections().first() {
        return Err(TransformError::Output(format!("{rejection}")));
    }
    Validator::new_with_features(WasmFeatures::all())
        .validate_all(output)
        .map_err(|error| TransformError::Output(format!("{error}")))?;
    Ok(())
}

fn encoded(types: &[ValType]) -> Result<Vec<wasm_encoder::ValType>, RuntimeError> {
    types.iter().map(|ty| runtime::encode_type(*ty)).collect()
}

/// Section order, so sections the input lacks are written in place.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Order {
    Type,
    Import,
    Function,
    Table,
    Memory,
    Tag,
    Global,
    Export,
    Element,
    DataCount,
    Code,
    Data,
}

struct Writer<'w, 'a> {
    module: &'w Module<'a>,
    facts: &'w Facts<'a>,
    shared: &'w Shared,
    remap: Remap,
    generated: &'w Generated,
    copies: &'w Copies,
    /// The first resume body's index, and the input function of each resume body.
    resumed: (u32, &'w [u32]),
    /// Whether any copy rewinds through an indirect site, so the copies table is written.
    copies_table: bool,
    root: u32,
    out: wasm_encoder::Module,
    /// Sections the writer has passed: globals and exports are written once each.
    written: u8,
}

const WROTE_GLOBALS: u8 = 1;
const WROTE_EXPORTS: u8 = 2;
const WROTE_TABLES: u8 = 4;
const WROTE_ELEMENTS: u8 = 8;

impl Writer<'_, '_> {
    fn write(
        mut self,
        bytes: &[u8],
        code: CodeSection,
        hints: &[FunctionHints],
    ) -> Result<Vec<u8>, TransformError> {
        let mut code = Some(code);
        for payload in Parser::new(0).parse_all(bytes) {
            match payload? {
                Payload::TypeSection(reader) => {
                    self.before(Order::Type)?;
                    let mut section = TypeSection::new();
                    self.remap.parse_type_section(&mut section, reader)?;
                    for (params, results) in &self.shared.types.added {
                        let params = encoded(params)?;
                        let results = encoded(results)?;
                        section.ty().function(params, results);
                    }
                    self.out.section(&section);
                }
                Payload::ImportSection(reader) => {
                    self.before(Order::Import)?;
                    self.imports(reader)?;
                }
                Payload::FunctionSection(reader) => {
                    self.before(Order::Function)?;
                    let mut section = FunctionSection::new();
                    self.remap.parse_function_section(&mut section, reader)?;
                    for ty in &self.generated.types {
                        section.function(*ty);
                    }
                    self.out.section(&section);
                }
                Payload::TableSection(reader) => {
                    self.before(Order::Table)?;
                    self.tables(Some(reader))?;
                }
                Payload::MemorySection(reader) => {
                    self.before(Order::Memory)?;
                    let mut section = MemorySection::new();
                    self.remap.parse_memory_section(&mut section, reader)?;
                    self.out.section(&section);
                }
                Payload::TagSection(reader) => {
                    self.before(Order::Tag)?;
                    let mut section = TagSection::new();
                    self.remap.parse_tag_section(&mut section, reader)?;
                    self.out.section(&section);
                }
                Payload::GlobalSection(reader) => {
                    self.before(Order::Global)?;
                    self.globals(Some(reader))?;
                }
                Payload::ExportSection(reader) => {
                    self.before(Order::Export)?;
                    self.exports(Some(reader))?;
                }
                Payload::ElementSection(reader) => {
                    self.before(Order::Element)?;
                    self.elements(Some(reader))?;
                }
                Payload::DataCountSection { count, .. } => {
                    self.before(Order::DataCount)?;
                    self.out.section(&DataCountSection { count });
                }
                Payload::CodeSectionStart { .. } => {
                    self.before(Order::Code)?;
                    if let Some(code) = code.take() {
                        if !hints.is_empty() {
                            self.out.section(&hints::section(hints));
                        }
                        self.out.section(&code);
                    }
                }
                Payload::DataSection(reader) => {
                    self.before(Order::Data)?;
                    let mut section = DataSection::new();
                    self.remap.parse_data_section(&mut section, reader)?;
                    self.out.section(&section);
                }
                Payload::CustomSection(reader) => self.custom(&reader),
                _ => {}
            }
        }
        self.before(Order::Data)?;
        Ok(self.out.finish())
    }

    /// Writes the pass's sections that the input lacks and that come before `next`.
    fn before(&mut self, next: Order) -> Result<(), TransformError> {
        if next > Order::Table && self.written & WROTE_TABLES == 0 {
            self.tables(None)?;
        }
        if next > Order::Element && self.written & WROTE_ELEMENTS == 0 {
            self.elements(None)?;
        }
        if next > Order::Global && self.written & WROTE_GLOBALS == 0 {
            self.globals(None)?;
        }
        if next > Order::Export && self.written & WROTE_EXPORTS == 0 {
            self.exports(None)?;
        }
        Ok(())
    }

    /// The input's tables, then the copies table, which holds each copy at its ordinal.
    fn tables(
        &mut self,
        reader: Option<wasmparser::TableSectionReader<'_>>,
    ) -> Result<(), TransformError> {
        self.written |= WROTE_TABLES;
        let mut section = TableSection::new();
        if let Some(reader) = reader {
            self.remap.parse_table_section(&mut section, reader)?;
        }
        let count = self.copies.ordinal.len() as u64;
        if self.copies_table {
            section.table(wasm_encoder::TableType {
                element_type: wasm_encoder::RefType::FUNCREF,
                table64: false,
                minimum: count,
                maximum: Some(count),
                shared: false,
            });
        }
        if !section.is_empty() {
            self.out.section(&section);
        }
        Ok(())
    }

    fn elements(
        &mut self,
        reader: Option<wasmparser::ElementSectionReader<'_>>,
    ) -> Result<(), TransformError> {
        self.written |= WROTE_ELEMENTS;
        let mut section = ElementSection::new();
        if let Some(reader) = reader {
            self.remap.parse_element_section(&mut section, reader)?;
        }
        if self.copies_table {
            let base = self.copies.base;
            let functions: Vec<u32> = (0..self.copies.ordinal.len() as u32)
                .map(|ordinal| base + ordinal)
                .collect();
            section.active(
                Some(self.copies.table),
                &ConstExpr::i32_const(0),
                wasm_encoder::Elements::Functions(Cow::Owned(functions)),
            );
        }
        if !section.is_empty() {
            self.out.section(&section);
        }
        Ok(())
    }

    fn imports(
        &mut self,
        reader: wasmparser::ImportSectionReader<'_>,
    ) -> Result<(), TransformError> {
        let mut section = ImportSection::new();
        for import in reader.into_imports() {
            let import = import?;
            let suspend =
                import.module == abi::INTRINSIC_MODULE && import.name == abi::SUSPEND_IMPORT;
            if suspend {
                continue;
            }
            let ty: EntityType = self.remap.entity_type(import.ty)?;
            section.import(import.module, import.name, ty);
        }
        self.out.section(&section);
        Ok(())
    }

    fn globals(
        &mut self,
        reader: Option<wasmparser::GlobalSectionReader<'_>>,
    ) -> Result<(), TransformError> {
        self.written |= WROTE_GLOBALS;
        let mut section = GlobalSection::new();
        if let Some(reader) = reader {
            self.remap.parse_global_section(&mut section, reader)?;
        }
        let mutable = GlobalType {
            val_type: wasm_encoder::ValType::I32,
            mutable: true,
            shared: false,
        };
        let pass = self.shared.globals;
        for _ in [
            pass.mode,
            pass.top,
            pass.chunk,
            pass.limit,
            pass.started,
            pass.arena,
        ] {
            section.global(mutable, &ConstExpr::i32_const(0));
        }
        let immutable = GlobalType {
            mutable: false,
            ..mutable
        };
        section.global(immutable, &ConstExpr::i32_const(abi::ABI_REVISION as i32));
        self.out.section(&section);
        Ok(())
    }

    fn exports(
        &mut self,
        reader: Option<wasmparser::ExportSectionReader<'_>>,
    ) -> Result<(), TransformError> {
        self.written |= WROTE_EXPORTS;
        let mut section = ExportSection::new();
        for export in reader.into_iter().flatten() {
            let export = export?;
            let kind = self.remap.export_kind(export.kind)?;
            let index = match export.kind {
                ExternalKind::Func if export.name == abi::ROOT_EXPORT => self.root,
                ExternalKind::Func | ExternalKind::FuncExact => self.remap.function(export.index),
                _ => export.index,
            };
            section.export(export.name, kind, index);
        }
        let functions = self.shared.functions;
        section.export(abi::STATE_EXPORT, ExportKind::Func, functions.state);
        section.export(abi::ARENA_EXPORT, ExportKind::Func, functions.arena);
        section.export(abi::REWIND_EXPORT, ExportKind::Func, functions.rewind);
        section.export(
            abi::ABI_GLOBAL_EXPORT,
            ExportKind::Global,
            self.shared.globals.abi,
        );
        self.out.section(&section);
        Ok(())
    }

    /// Debug sections, source maps and branch hints describe the input's code offsets, so they
    /// are dropped (the pass writes its own hints); the name section is rebuilt; anything else is
    /// kept.
    fn custom(&mut self, reader: &wasmparser::CustomSectionReader<'_>) {
        let name = reader.name();
        let offsets = name.starts_with(".debug_") || name == "sourceMappingURL";
        if offsets || name == BRANCH_HINT_SECTION {
            return;
        }
        if name == "name" {
            let section = self.names();
            self.out.section(&section);
            return;
        }
        self.out.section(&CustomSection {
            name: Cow::Borrowed(name),
            data: Cow::Borrowed(reader.data()),
        });
    }

    fn names(&self) -> NameSection {
        let mut section = NameSection::new();
        if let Some(name) = self.facts.module_name {
            section.module(name);
        }
        let suspend = self.remap.suspend;
        let mut functions: Vec<(u32, String)> = self
            .module
            .names
            .iter()
            .filter(|(index, _)| **index != suspend)
            .map(|(index, name)| (self.remap.function(*index), String::from(*name)))
            .collect();
        let fixed = self.shared.functions;
        let named = fixed.names(&self.shared.levers);
        functions.extend(named.map(|(index, name)| (index, String::from(name))));
        for (function, ordinal) in &self.copies.ordinal {
            if let Some(name) = self.module.names.get(function) {
                let copy = format!("{name}{}", runtime::REWIND_COPY_SUFFIX);
                functions.push((self.copies.base + ordinal, copy));
            }
        }
        let (resume_base, resumed) = self.resumed;
        for (index, function) in (resume_base..).zip(resumed) {
            if let Some(name) = self.module.names.get(function) {
                functions.push((index, format!("{name}{}", runtime::RESUME_BODY_SUFFIX)));
            }
        }
        for layout in 0..self.shared.layouts.len() as u32 {
            let save = fixed.layouts + 2 * layout;
            functions.push((save, format!("{}{layout}", runtime::SAVE_HELPER_PREFIX)));
            functions.push((
                save + 1,
                format!("{}{layout}", runtime::RESTORE_HELPER_PREFIX),
            ));
        }
        functions.sort_by_key(|(index, _)| *index);
        let mut map = NameMap::new();
        for (index, name) in &functions {
            map.append(*index, name);
        }
        section.functions(&map);
        let mut locals: Vec<(u32, &Vec<(u32, &str)>)> = self
            .facts
            .local_names
            .iter()
            .filter(|(index, _)| *index != suspend)
            .map(|(index, names)| (self.remap.function(*index), names))
            .collect();
        locals.sort_by_key(|(index, _)| *index);
        let mut indirect = IndirectNameMap::new();
        for (index, names) in locals {
            let mut map = NameMap::new();
            for (local, name) in names {
                map.append(*local, name);
            }
            indirect.append(index, &map);
        }
        section.locals(&indirect);
        let mut globals: Vec<(u32, &str)> = self.facts.global_names.clone();
        let first = self.shared.globals.mode;
        for (offset, name) in runtime::GLOBAL_NAMES.iter().enumerate() {
            globals.push((first + offset as u32, name));
        }
        globals.sort_by_key(|(index, _)| *index);
        let mut map = NameMap::new();
        for (index, name) in globals {
            map.append(index, name);
        }
        section.globals(&map);
        section
    }
}
