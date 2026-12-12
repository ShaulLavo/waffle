//! The fork continuation transform (S4 §4.4–4.6): one module in, the transformed module out.
//!
//! The pass scans and admits the input, computes the closure over `wafflify.suspend`, emits
//! every closure function with sites, then writes the module again with:
//! - the suspend import removed and its calls pointed at the generated leaf;
//! - each closure function's normal body in its place;
//! - the generated functions appended after the module's own, in this order: the rewind copies
//!   (a split copy's slot holds its restore prologue), the leaf, root wrapper, ABI exports,
//!   arena chunk management, record and layout helpers, the split copies' resume bodies, the
//!   functions outlined from restore prologues and resume bodies, and last the functions
//!   outlined from normal bodies;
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
use crate::interrupt::{Growth, InterruptOptions};
use crate::ir;
use crate::liveness::SolveBudget;
use crate::module::{self, Module, ScanError};
use crate::runtime::{self, Levers, PassFunctions, PassGlobals, RuntimeError, Shared, TypeTable};
use alloc::borrow::Cow;
use alloc::collections::BTreeMap;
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

/// The default outline threshold: a normal body or a split copy's resume body over this many
/// emitted bytes is outlined until it and every function outlined from it are at most this size,
/// and a restore prologue over it calls restore functions, all under
/// [`OPTIMIZING_TIER_MAX_BODY_BYTES`] with the same margin as [`SPLIT_COPIES_ABOVE`].
pub const OUTLINE_ABOVE: u32 = 96_000;

/// The largest function body, in encoded bytes, that V8 inlines into an optimized caller
/// (`--wasm-inlining-max-size`, checked against the callee's wire byte size by
/// `InliningTree::SmallEnoughToInline`, `src/wasm/inlining-tree.h:633-637`). That size is the
/// code section entry's length, as `DecodeFunctionBody` in `src/wasm/module-decoder-impl.h`
/// records it: the local declarations and the instructions, without the size prefix, which is
/// how the pass measures a body. The default limit for the compact capture form
/// ([`TransformOptions::compact_captures_up_to`]).
pub const INLINING_MAX_BODY_BYTES: u32 = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransformOptions {
    pub levers: Levers,
    /// Split every rewind copy whose emitted body is over this many bytes into a restore
    /// prologue, in the copy's slot, and a resume body that takes the frame's locals as
    /// parameters. Zero splits every copy. Under [`crate::process`], every limit here holds for
    /// the body once instrumented.
    pub split_copies_above: u32,
    /// Outline runs of a normal body or a split copy's resume body into functions of their own
    /// while it is over this many bytes, and split a restore prologue over it into restore
    /// functions. Zero outlines every run it can.
    pub outline_above: u32,
    /// Give a closure function's normal body the compact capture form (one save epilogue for
    /// every site, and a branch to it after each) when that body is strictly smaller than the
    /// per-site form's and at most this many bytes. Zero keeps the per-site form everywhere.
    pub compact_captures_up_to: u32,
}

impl Default for TransformOptions {
    fn default() -> Self {
        TransformOptions {
            levers: Levers::default(),
            split_copies_above: SPLIT_COPIES_ABOVE,
            outline_above: OUTLINE_ABOVE,
            compact_captures_up_to: INLINING_MAX_BODY_BYTES,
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
    /// Transformed functions whose normal body has the compact capture form.
    pub compact_functions: u32,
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
    /// Functions outlined from prologues and resume bodies (they follow the resume bodies), and
    /// their encoded bytes.
    pub outlined_functions: u32,
    pub outlined_bytes: usize,
    /// Functions outlined from normal bodies (they follow those), and their encoded bytes.
    pub normal_outlined_functions: u32,
    pub normal_outlined_bytes: usize,
    /// The largest body on the rewind path (a copy, a restore prologue, a resume body or a
    /// function outlined from one), and how many such bodies are over
    /// [`OPTIMIZING_TIER_MAX_BODY_BYTES`].
    pub largest_rewind_body_bytes: usize,
    pub rewind_bodies_over_cutoff: u32,
    /// The same for the normal path: every defined function's body and the functions outlined
    /// from normal bodies; and how many input bodies were over the cutoff.
    pub largest_normal_body_bytes: usize,
    pub normal_bodies_over_cutoff: u32,
    pub input_bodies_over_cutoff: u32,
    /// Bodies over the cutoff that the rules allow none to be: one on the rewind path, a
    /// function outlined from a normal body, or a normal body whose input body was under it.
    pub cutoff_breaches: u32,
    /// Bodies over the cutoff in functions with more than 1,000 values (the most an engine
    /// accepts as a function's parameters), which are neither split nor outlined.
    pub wide_bodies_over_cutoff: u32,
}

impl TransformStats {
    fn copies(&self) -> core::ops::Range<u32> {
        self.copy_base..self.copy_base + self.copy_count
    }

    /// Whether a function index before interrupt instrumentation names a rewind copy,
    /// split prologue, resume body or outlined rewind region. Helpers and normal regions
    /// are outside these two ranges.
    pub fn is_rewind_function(&self, index: u32) -> bool {
        let end = self.resume_base + self.split_copies + self.outlined_functions;
        self.copies().contains(&index) || (self.resume_base..end).contains(&index)
    }
}

pub struct Transformed {
    /// The module, with its branch-hint section.
    pub bytes: Vec<u8>,
    /// The same hints as a list, for a pass that moves code after this one.
    pub hints: Vec<FunctionHints>,
    /// Where each defined function and rewind copy came from.
    pub functions: FunctionMap,
    pub stats: TransformStats,
    /// Every body the pass sized against a limit, with its size once instrumented.
    pub targets: Vec<Target>,
}

/// A body the pass sized, and the limit it meets once instrumented.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Target {
    /// The body's position among the output's defined functions, in code section order.
    pub body: u32,
    /// The input's defined function it was emitted for, by position.
    pub position: u32,
    /// Its limit: [`TransformOptions::compact_captures_up_to`] for a compact normal body,
    /// [`TransformOptions::split_copies_above`] for a whole rewind copy, and
    /// [`TransformOptions::outline_above`] for any other normal or rewind-path body.
    pub bytes: u32,
    /// The size the pass gave the body once instrumented, with its index operands that wait for
    /// their final indices at their widest. Over the limit only when the pass could not cut the
    /// body under it.
    pub sized: u32,
    /// Those index operands: instrumentation writes each in 1 to 5 bytes, so the instrumented
    /// body is at most `4 * widest` bytes under `sized`.
    pub widest: u32,
}

/// How the pass sized one input function's bodies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sizing {
    /// It was not rewritten: no live site, or not in the closure.
    Untouched,
    /// It has too many values to outline, so none of its bodies is held to a limit.
    Wide,
    /// Its bodies were held to the limits.
    Held { compact: bool, split: bool },
}

impl Sizing {
    /// How the limits held the bodies emitted for one function.
    fn of(emitted: &emit::Emitted) -> Sizing {
        if emitted.wide {
            return Sizing::Wide;
        }
        Sizing::Held {
            compact: emitted.compact,
            split: matches!(emitted.rewind, Rewind::Split(_)),
        }
    }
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
    /// Per input defined function, by position.
    sizing: Vec<Sizing>,
    sized: Sizes,
    /// Rewind copies, encoded, with their type indices, by ordinal.
    copies: Vec<Typed<Vec<u8>>>,
    placed: Placed,
    hints: Vec<FunctionHints>,
    stats: TransformStats,
}

/// Each emitted body's size once instrumented and its index operands sized at their widest
/// ([`emit::Patched::sized`]), by output function index.
type Sizes = BTreeMap<u32, (usize, u32)>;

/// A generated function's type index and body.
type Typed<B> = (u32, B);

/// Bodies whose calls wait for indices that follow every function the pass generates: split
/// copies' prologues and resume bodies, the functions outlined from a function's bodies, and so
/// every normal body, which may call them.
#[derive(Default)]
struct Pending {
    /// Every defined function's body, by position, its group of normal-path outlined functions,
    /// and whether the body may be over the optimizing tier's cutoff.
    normal: Vec<(emit::Patched, Option<usize>, Allowance)>,
    /// Each prologue's slot in the copies, the prologue, and its function's rewind-path group.
    prologues: Vec<(usize, emit::Prologue, Option<usize>)>,
    /// Each resume body's function, type and body, and its function's rewind-path group.
    resumes: Vec<(u32, Typed<emit::Patched>, Option<usize>)>,
    /// Per function with outlined functions on the rewind path, then per function with them on
    /// the normal path: the function, its first such function's number, and the functions.
    groups: [Vec<Group>; 2],
}

/// A function's outlined functions on one path: the function, the first one's number, and the
/// functions in number order.
type Group = (u32, u32, Vec<Typed<emit::Patched>>);

/// Which of a function's bodies may be over [`OPTIMIZING_TIER_MAX_BODY_BYTES`]. Any other body
/// over it breaks the cutoff rules: no body on the rewind path and no outlined function is over
/// it, and no normal body crosses it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Allowance {
    /// None of them.
    None,
    /// The normal body, whose input body was already over the cutoff.
    Input,
    /// All of them: the function has more values than
    /// [`outline::MAX_FUNCTION_VALUES`](crate::outline::MAX_FUNCTION_VALUES), too many to pass
    /// to a function the pass outlines, so it is neither split nor outlined.
    Wide,
}

impl Allowance {
    /// A normal body's allowance, from its input body's size and its function's width.
    fn normal(input_bytes: usize, wide: bool) -> Allowance {
        if wide {
            return Allowance::Wide;
        }
        if over_cutoff(input_bytes) {
            return Allowance::Input;
        }
        Allowance::None
    }

    /// A whole rewind copy's allowance, from its function's width.
    fn rewind(wide: bool) -> Allowance {
        if wide {
            return Allowance::Wide;
        }
        Allowance::None
    }

    /// Counts a body over the cutoff on `path` as exempt or as a breach.
    fn count(self, stats: &mut TransformStats, path: usize) {
        match (self, path) {
            (Allowance::Wide, _) => stats.wide_bodies_over_cutoff += 1,
            (Allowance::Input, NORMAL) => {}
            _ => stats.cutoff_breaches += 1,
        }
    }
}

/// [`Pending::groups`] by path.
const REWIND: usize = 0;
const NORMAL: usize = 1;

/// The resume bodies and outlined functions, placed after every other function.
struct Placed {
    /// Resume bodies, then outlined functions, encoded, from `stats.resume_base`.
    bodies: Vec<Typed<Vec<u8>>>,
    /// The input function of each resume body.
    resumed: Vec<u32>,
    /// The input function and number of each outlined function, the rewind path's first.
    outlined: Vec<(u32, u32)>,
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
    limits: Limits,
) -> Result<Code, TransformError> {
    let budget = &mut SolveBudget::default();
    let mut hints = Vec::new();
    let mut copy_bodies: Vec<Typed<Vec<u8>>> = Vec::new();
    let mut copy_hints: Vec<(u32, Vec<BranchHint>)> = Vec::new();
    let mut pending = Pending::default();
    let mut sizing = Vec::new();
    let mut sized = BTreeMap::new();
    let mut stats = TransformStats {
        closure_functions: closure.len(),
        ..TransformStats::default()
    };
    let mut allocations = FuncValidatorAllocations::default();
    let imported = module.imported_functions();
    let bodies = core::mem::take(&mut module.bodies);
    for (position, pending_body) in bodies.into_iter().enumerate() {
        let function = imported + position as u32;
        let body = pending_body.body.clone();
        let range = body.range();
        let input_bytes = (range.end - range.start) as usize;
        stats.input_bodies_over_cutoff += u32::from(over_cutoff(input_bytes));
        if !closure.contains(function) {
            allocations = ir::validate(
                pending_body,
                allocations,
                admission,
                function,
                &module.types,
            )?;
            let allowance = Allowance::normal(input_bytes, false);
            pending
                .normal
                .push((reencoded(remap, &body)?, None, allowance));
            sizing.push(Sizing::Untouched);
            continue;
        }
        let (ir, returned) = ir::build(
            module,
            closure,
            pending_body,
            allocations,
            admission,
            budget,
            function,
        )?;
        allocations = returned;
        let emitted = if admission.is_admitted() {
            let ordinal = copies.ordinal[&function];
            let thresholds = limits.of(input_bytes);
            emit::function(&ir, shared, remap, copies, ordinal, thresholds)
                .map_err(|error| emit_error(module, function, error))?
        } else {
            None
        };
        let ty = module.function_types[function as usize];
        let Some(mut emitted) = emitted else {
            let allowance = Allowance::normal(input_bytes, false);
            pending
                .normal
                .push((reencoded(remap, &body)?, None, allowance));
            let copy = unreachable_body();
            measure_rewind_body(&mut stats, copy.len(), Allowance::None);
            copy_bodies.push((ty, copy));
            sizing.push(Sizing::Untouched);
            continue;
        };
        sizing.push(Sizing::of(&emitted));
        let mut outlined = Vec::new();
        for function in core::mem::take(&mut emitted.outlined) {
            let ty = shared.types.index(&function.params, &function.results)?;
            outlined.push((ty, function.body));
        }
        let normal_outlined = outlined.split_off(emitted.rewind_outlined as usize);
        let rewind_group = pending.group(REWIND, (function, 0), outlined);
        let normal_group =
            pending.group(NORMAL, (function, emitted.rewind_outlined), normal_outlined);
        let copy_index = copies.base + copies.ordinal[&function];
        match emitted.rewind {
            Rewind::Whole(copy) => {
                sized.insert(copy_index, (copy.sized(), copy.widest));
                let copy_bytes = copy.body.byte_len();
                stats.copy_body_bytes += copy_bytes;
                stats.branch_hints += copy.hints.len() as u32;
                copy_hints.push((copy_index, copy.hints));
                let allowance = Allowance::rewind(emitted.wide);
                measure_rewind_body(&mut stats, copy_bytes, allowance);
                copy_bodies.push((ty, copy.body.into_raw_body()));
            }
            Rewind::Split(split) => {
                sized.insert(
                    copy_index,
                    (split.prologue.sized(), split.prologue.widest()),
                );
                let resume_type = shared.types.index(&split.params, &ir.results)?;
                pending
                    .prologues
                    .push((copy_bodies.len(), split.prologue, rewind_group));
                pending
                    .resumes
                    .push((function, (resume_type, split.resume), rewind_group));
                copy_bodies.push((ty, unreachable_body()));
            }
        }
        let record = runtime::record_bytes(&emitted.layout)?;
        if record > runtime::MAX_RECORD_BYTES {
            let detail = format!("a {record}-byte record");
            admission.reject(Rule::RecordTooLarge, detail, Some(function), 0);
        }
        stats.transformed_functions += 1;
        stats.compact_functions += u32::from(emitted.compact);
        stats.all_live_functions += u32::from(ir.all_live);
        stats.sites += emitted.sites;
        stats.indirect_sites += ir
            .sites
            .iter()
            .filter(|site| matches!(site.callee, module::Callee::Indirect { .. }))
            .count() as u32;
        stats.checks += emitted.checks;
        stats.max_record_bytes = stats.max_record_bytes.max(record);
        stats.original_body_bytes += input_bytes;
        let normal = &emitted.function;
        sized.insert(remap.function(function), (normal.sized(), normal.widest));
        let normal_hints = core::mem::take(&mut emitted.function.hints);
        stats.branch_hints += normal_hints.len() as u32;
        push_hints(&mut hints, remap.function(function), normal_hints);
        let allowance = Allowance::normal(input_bytes, emitted.wide);
        pending
            .normal
            .push((emitted.function, normal_group, allowance));
    }
    // Every layout exists by now, so the resume bodies' indices are known.
    let resume_base = shared.after_layouts();
    let mut section = CodeSection::new();
    let placed = place(
        pending,
        resume_base,
        (&mut section, &mut copy_bodies),
        (&mut copy_hints, &mut sized),
        &mut stats,
    );
    copy_hints.sort_by_key(|(index, _)| *index);
    for (index, function_hints) in copy_hints {
        push_hints(&mut hints, index, function_hints);
    }
    Ok(Code {
        section,
        sizing,
        sized,
        copies: copy_bodies,
        placed,
        hints,
        stats,
    })
}

/// Records one function's hints: functions come in increasing index order.
fn push_hints(list: &mut Vec<FunctionHints>, function: u32, hints: Vec<BranchHint>) {
    list.push(FunctionHints { function, hints });
}

impl Pending {
    /// Adds a function's outlined functions on one path, numbered from `first`, and returns
    /// their group.
    fn group(
        &mut self,
        path: usize,
        (function, first): (u32, u32),
        outlined: Vec<Typed<emit::Patched>>,
    ) -> Option<usize> {
        if outlined.is_empty() {
            return None;
        }
        self.groups[path].push((function, first, outlined));
        Some(self.groups[path].len() - 1)
    }
}

/// An input body as it is, through the index remap.
fn reencoded(
    remap: &mut Remap,
    body: &wasmparser::FunctionBody<'_>,
) -> Result<emit::Patched, TransformError> {
    let mut function = remap.new_function_with_parsed_locals(body)?;
    let mut reader = body.get_operators_reader()?;
    while !reader.eof() {
        function.instruction(&remap.parse_instruction(&mut reader)?);
    }
    Ok(emit::Patched::plain(function))
}

/// Places the resume bodies from `resume_base`, after every other function, then each
/// function's outlined functions, and finishes every body that calls them: the normal bodies
/// into the code section, the prologues into their copy slots.
fn place(
    pending: Pending,
    resume_base: u32,
    (section, copy_bodies): (&mut CodeSection, &mut [Typed<Vec<u8>>]),
    (copy_hints, sized): (&mut Vec<(u32, Vec<BranchHint>)>, &mut Sizes),
    stats: &mut TransformStats,
) -> Placed {
    // Per path and group: what a call of number `n` adds `n` to.
    let mut first: [Vec<u32>; 2] = [Vec::new(), Vec::new()];
    let mut next = resume_base + pending.resumes.len() as u32;
    for path in [REWIND, NORMAL] {
        for (_, number, outlined) in &pending.groups[path] {
            first[path].push(next - number);
            next += outlined.len() as u32;
        }
    }
    let first_of = |path: usize, group: Option<usize>| group.map_or(0, |group| first[path][group]);
    for (normal, group, allowance) in pending.normal {
        let bytes = normal.finish(first_of(NORMAL, group));
        stats.transformed_body_bytes += bytes.len();
        measure_normal_body(stats, bytes.len(), allowance);
        section.raw(&bytes);
    }
    for (resume, (slot, prologue, group)) in (resume_base..).zip(pending.prologues) {
        let bytes = prologue.finish(resume, first_of(REWIND, group));
        stats.copy_body_bytes += bytes.len();
        measure_rewind_body(stats, bytes.len(), Allowance::None);
        copy_bodies[slot].1 = bytes;
    }
    let mut placed = Placed {
        bodies: Vec::new(),
        resumed: Vec::new(),
        outlined: Vec::new(),
    };
    for (index, (function, (ty, body), group)) in (resume_base..).zip(pending.resumes) {
        stats.resume_bytes += body.body.byte_len();
        sized.insert(index, (body.sized(), body.widest));
        let bytes = finish(body, (index, first_of(REWIND, group)), copy_hints, stats);
        measure_rewind_body(stats, bytes.len(), Allowance::None);
        placed.bodies.push((ty, bytes));
        placed.resumed.push(function);
    }
    for (path, groups) in pending.groups.into_iter().enumerate() {
        for ((function, number, outlined), first) in groups.into_iter().zip(&first[path]) {
            for (number, (ty, body)) in (number..).zip(outlined) {
                let index = first + number;
                sized.insert(index, (body.sized(), body.widest));
                let bytes = finish(body, (index, *first), copy_hints, stats);
                place_outlined(stats, path, bytes.len());
                placed.bodies.push((ty, bytes));
                placed.outlined.push((function, number));
            }
        }
    }
    stats.split_copies = placed.resumed.len() as u32;
    stats.resume_base = resume_base;
    placed
}

/// Counts an outlined function on its path.
fn place_outlined(stats: &mut TransformStats, path: usize, bytes: usize) {
    if path == REWIND {
        stats.outlined_functions += 1;
        stats.outlined_bytes += bytes;
        measure_rewind_body(stats, bytes, Allowance::None);
        return;
    }
    stats.normal_outlined_functions += 1;
    stats.normal_outlined_bytes += bytes;
    measure_normal_body(stats, bytes, Allowance::None);
}

/// A resume body or outlined function at `index`, with its calls of its function's outlined
/// functions naming them from `first`.
fn finish(
    mut body: emit::Patched,
    (index, first): (u32, u32),
    copy_hints: &mut Vec<(u32, Vec<BranchHint>)>,
    stats: &mut TransformStats,
) -> Vec<u8> {
    let hints = core::mem::take(&mut body.hints);
    stats.branch_hints += hints.len() as u32;
    copy_hints.push((index, hints));
    body.finish(first)
}

/// Whether the encoded body exceeds the optimizing tier limit, before any exemptions.
pub fn over_cutoff(bytes: usize) -> bool {
    bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize
}

/// Records one normal-path body's size against the optimizing tier's cutoff.
fn measure_normal_body(stats: &mut TransformStats, bytes: usize, allowance: Allowance) {
    stats.largest_normal_body_bytes = stats.largest_normal_body_bytes.max(bytes);
    if over_cutoff(bytes) {
        stats.normal_bodies_over_cutoff += 1;
        allowance.count(stats, NORMAL);
    }
}

/// Records one rewind-path body's size against the optimizing tier's cutoff.
fn measure_rewind_body(stats: &mut TransformStats, bytes: usize, allowance: Allowance) {
    stats.largest_rewind_body_bytes = stats.largest_rewind_body_bytes.max(bytes);
    if over_cutoff(bytes) {
        stats.rewind_bodies_over_cutoff += 1;
        allowance.count(stats, REWIND);
    }
}

/// The copy of a closure function that has no live site: it is never on a captured stack.
fn unreachable_body() -> Vec<u8> {
    let mut body = Function::new([]);
    body.instruction(&wasm_encoder::Instruction::Unreachable);
    body.instruction(&wasm_encoder::Instruction::End);
    body.into_raw_body()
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
    /// Encoded bodies.
    bodies: Vec<Vec<u8>>,
}

impl Generated {
    fn push(&mut self, ty: u32, body: Function) -> usize {
        self.push_encoded(ty, body.into_raw_body())
    }

    fn push_encoded(&mut self, ty: u32, body: Vec<u8>) -> usize {
        let bytes = body.len();
        self.types.push(ty);
        self.bodies.push(body);
        bytes
    }
}

fn generate(
    module: &Module<'_>,
    shared: &mut Shared,
    root: (u32, u32, Option<u32>),
    copies: Vec<Typed<Vec<u8>>>,
    resumes: Vec<Typed<Vec<u8>>>,
    saved_globals: &[(u32, ValType)],
    stats: &mut TransformStats,
) -> Result<Generated, RuntimeError> {
    use ValType::I32;
    let mut generated = Generated {
        types: Vec::new(),
        bodies: Vec::new(),
    };
    let (root_input, root_output, root_copy) = root;
    let copy_count = copies.len();
    for (ty, body) in copies {
        stats.copy_bytes += generated.push_encoded(ty, body);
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
    // The generated functions start with the copies, then the leaf.
    let placed = shared.functions.leaf + (generated.bodies.len() - copy_count) as u32;
    if placed != stats.resume_base {
        let called = stats.resume_base;
        return Err(RuntimeError::ResumeIndex { called, placed });
    }
    for (ty, body) in resumes {
        generated.push_encoded(ty, body);
    }
    Ok(generated)
}

/// Imports the output drops: the suspend import, whose calls go to the leaf.
const DROPPED_IMPORTS: u32 = 1;

/// The size limits every function is emitted under.
#[derive(Clone, Copy)]
struct Limits {
    split_copies_above: u32,
    outline_above: u32,
    compact_captures_up_to: u32,
    /// What instrumentation adds to each body.
    growth: Growth,
}

impl Limits {
    /// The thresholds of a defined function whose input body is `input_bytes` long. Its compact
    /// limit is `None` when the input body is already over it, since a normal body is never
    /// smaller than its input body.
    fn of(&self, input_bytes: usize) -> emit::Thresholds {
        let compact = self.compact_captures_up_to;
        emit::Thresholds {
            input_over_cutoff: over_cutoff(input_bytes),
            split_above: self.split_copies_above,
            outline_above: self.outline_above,
            compact_up_to: (input_bytes <= compact as usize).then_some(compact),
            growth: self.growth,
        }
    }
}

/// Transforms one module.
pub fn transform(bytes: &[u8], options: &TransformOptions) -> Result<Transformed, TransformError> {
    transform_before(bytes, options, None)
}

/// Transforms one module that `instrumentation` will instrument, when given, so the split,
/// outline and compact limits hold for the bodies the engine finally sees: every candidate is
/// sized with what instrumentation adds to it ([`Growth`]).
pub(crate) fn transform_before(
    bytes: &[u8],
    options: &TransformOptions,
    instrumentation: Option<&InterruptOptions>,
) -> Result<Transformed, TransformError> {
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
    // The output's last global is the pass's ABI revision.
    let growth = instrumentation.map_or(Growth::default(), |options| {
        let imported = module.imported_functions() - DROPPED_IMPORTS;
        Growth::of(options, globals.abi + 1, imported)
    });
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
        Limits {
            split_copies_above: options.split_copies_above,
            outline_above: options.outline_above,
            compact_captures_up_to: options.compact_captures_up_to,
            growth,
        },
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
        core::mem::take(&mut code.placed.bodies),
        &facts.saved_globals,
        &mut code.stats,
    )?;
    for body in &generated.bodies {
        code.section.raw(body);
    }
    let resumed = (
        code.stats.resume_base,
        &code.placed.resumed[..],
        &code.placed.outlined[..],
    );
    let sources = function_map(&module, &remap, &copies, resumed);
    let writer = Writer {
        module: &module,
        facts: &facts,
        shared: &shared,
        remap,
        generated: &generated,
        copies: &copies,
        resumed,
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
    let targets = targets(
        &sources,
        (&code.sizing, &code.sized),
        module.imported_functions(),
        &stats,
        options,
    );
    Ok(Transformed {
        bytes: output,
        hints: code.hints,
        functions: sources,
        stats,
        targets,
    })
}

/// The bodies emitted for functions the pass [held](Sizing::Held) to its limits, found through
/// the index map, with their sizes once instrumented. `imported` counts the input's imported
/// functions; the output drops [`DROPPED_IMPORTS`].
fn targets(
    sources: &FunctionMap,
    (sizing, sized): (&[Sizing], &Sizes),
    imported: u32,
    stats: &TransformStats,
    options: &TransformOptions,
) -> Vec<Target> {
    let mut targets = Vec::new();
    for run in sources.runs() {
        for offset in 0..run.count {
            let (output, position) = (run.output + offset, run.source + offset - imported);
            let Sizing::Held { compact, split } = sizing[position as usize] else {
                continue;
            };
            let (bytes, widest) = sized[&output];
            targets.push(Target {
                body: output - (imported - DROPPED_IMPORTS),
                position,
                bytes: target_bytes(output, (compact, split), stats, options),
                sized: bytes as u32,
                widest,
            });
        }
    }
    targets
}

/// The limit of output function `output`: a normal body keeps its slot before the copies, a
/// rewind copy (or a split copy's restore prologue) is in the copies' slots, and resume bodies
/// and outlined functions follow them.
fn target_bytes(
    output: u32,
    (compact, split): (bool, bool),
    stats: &TransformStats,
    options: &TransformOptions,
) -> u32 {
    let copies = stats.copies();
    if output < copies.start && compact {
        return options.compact_captures_up_to;
    }
    if copies.contains(&output) && !split {
        return options.split_copies_above;
    }
    options.outline_above
}

/// Each defined function at its new index, then each rewind copy, each resume body and each
/// outlined function, mapped to its source.
fn function_map(
    module: &Module<'_>,
    remap: &Remap,
    copies: &Copies,
    (resume_base, resumed, outlined): (u32, &[u32], &[(u32, u32)]),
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
    let outlined_base = resume_base + resumed.len() as u32;
    for (index, (function, _)) in (outlined_base..).zip(outlined) {
        map.push(index, *function);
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
    /// The first resume body's index, the input function of each resume body, and the input
    /// function and region of each outlined function after them.
    resumed: (u32, &'w [u32], &'w [(u32, u32)]),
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
        let (resume_base, resumed, outlined) = self.resumed;
        for (index, function) in (resume_base..).zip(resumed) {
            if let Some(name) = self.module.names.get(function) {
                functions.push((index, format!("{name}{}", runtime::RESUME_BODY_SUFFIX)));
            }
        }
        let outlined_base = resume_base + resumed.len() as u32;
        for (index, (function, region)) in (outlined_base..).zip(outlined) {
            if let Some(name) = self.module.names.get(function) {
                let suffix = runtime::OUTLINED_SUFFIX;
                functions.push((index, format!("{name}{suffix}{region}")));
            }
        }
        for layout in 0..self.shared.layouts.len() as u32 {
            let save = fixed.layout_helper(layout);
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
