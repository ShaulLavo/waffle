//! What a threaded fork may rely on in a `wasm32-wasip1-threads` image: its two rewind roots,
//! the linker's guarded memory initializer and the TLS template.
//!
//! The analysis reads a module that LLVM linked with one imported shared memory and checks:
//! - every data segment is passive, so instantiation writes no shared memory;
//! - the start function is exactly the guarded initializer ([`initializer`]). It copies each
//!   segment once, sets the TLS base and copies the TLS template, zeroes bss, publishes the guard
//!   and drops every segment except the template. A copied memory with a complete guard therefore
//!   makes a new instance take only the drop path, and the template stays available to
//!   `pthread_create`;
//! - no other function drops a segment or copies one other than the template;
//! - `_start` takes no arguments, and `wasi_thread_start(i32, i32)` begins with the stack and TLS
//!   setup from libc's `wasi_thread_start.s`. Each root's sites are the calls that can reach the
//!   suspend leaf, found by the existing closure.
//!
//! Nothing here is admission yet. It runs only in tests, against hand-written modules and the
//! real SDK fixture that `tools/wafflify-threaded-fixture.ts` builds.

mod initializer;
mod tests;

use crate::abi;
use crate::admit::Side;
use crate::closure::{Closure, Refinement};
use crate::ir::func_type;
use crate::module::{self, Module, ScanError};
use alloc::string::String;
use alloc::vec::Vec;
use initializer::{Effect, Initializer, Op};
use wasmparser::{
    DataKind, ExternalKind, FunctionBody, Operator, Parser, Payload, TypeRef, ValType,
};

const PAGE_BYTES: u64 = 65_536;
/// The guard is one aligned i32.
const GUARD_BYTES: i64 = 4;
pub(crate) const THREAD_ROOT_EXPORT: &str = "wasi_thread_start";

/// Why a module is not a threaded image a fork can copy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Reason {
    /// The module is not valid, or exceeds a limit.
    Invalid(String),
    /// Not exactly one imported shared 32-bit memory with a maximum.
    Memory,
    /// An active data segment, which writes shared memory at instantiation.
    ActiveData,
    /// No start function, or one with parameters or results.
    Start,
    /// The start function is not the guarded initializer.
    Initializer,
    /// An operand the initializer's shape needs constant is not.
    NonConstantOperand,
    /// The guard is not exchanged, published and waited on as the linker does, or overlaps a
    /// segment.
    Guard,
    /// A segment is not copied exactly once, whole, inside the initial memory.
    Segment(u32),
    /// Two initialized ranges overlap.
    Overlap,
    /// The TLS base is set other than immediately before copying the template to that address.
    Template,
    /// The drop path does not drop exactly the segments other than the template.
    Drops,
    /// A function other than the start function drops a segment.
    DropOutsideStart(u32),
    /// A function other than the start function copies a segment other than the template.
    InitOutsideStart(u32),
    /// The root export is missing, imported or not a function.
    MissingRoot(&'static str),
    /// The root export has another signature.
    RootSignature(&'static str),
    /// `wasi_thread_start` does not begin with the stack and TLS setup.
    ThreadPrefix,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ShapeError {
    pub reason: Reason,
    pub offset: u64,
}

impl From<ScanError> for ShapeError {
    fn from(error: ScanError) -> Self {
        ShapeError {
            reason: Reason::Invalid(error.message),
            offset: error.offset,
        }
    }
}

impl From<wasmparser::BinaryReaderError> for ShapeError {
    fn from(error: wasmparser::BinaryReaderError) -> Self {
        ShapeError::from(ScanError::from(error))
    }
}

/// Where the initializer copies one segment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Placement {
    pub segment: u32,
    pub address: u32,
    pub len: u32,
}

/// The TLS template: the segment the main thread's TLS block is copied from, and which
/// `pthread_create` copies again for every thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Template {
    pub placement: Placement,
    /// The mutable global holding the TLS base.
    pub base: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Root {
    pub function: u32,
    pub reaches_leaf: bool,
    /// Byte offsets of the calls in the root that can reach the leaf.
    pub sites: Vec<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ThreadRoot {
    pub root: Root,
    /// The globals the prefix sets from the start argument's first and second words.
    pub stack_pointer: u32,
    pub tls_base: u32,
    /// Byte offset of the first operator after the prefix.
    pub prefix_end: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Shape {
    pub initial_pages: u64,
    pub maximum_pages: u64,
    pub start: u32,
    /// Address of the initializer's guard word.
    pub guard: u32,
    /// Segments copied by the first instance, in order, the template included.
    pub placements: Vec<Placement>,
    /// Ranges the first instance zeroes, as (address, len).
    pub fills: Vec<(u32, u32)>,
    pub template: Option<Template>,
    /// Segments every instance drops: all but the template.
    pub dropped: Vec<u32>,
    /// Functions other than the start function that copy the template.
    pub template_copies: Vec<u32>,
    pub main: Root,
    pub thread: ThreadRoot,
}

struct Segment {
    passive: bool,
    len: u32,
    offset: u64,
}

struct Export<'a> {
    name: &'a str,
    kind: ExternalKind,
    index: u32,
}

/// The section facts [`Module`] does not keep.
#[derive(Default)]
struct Sections<'a> {
    memories: Vec<wasmparser::MemoryType>,
    defined_memories: u32,
    /// Per global index: the value of an immutable global with a constant initializer.
    constants: Vec<Option<i64>>,
    /// Per global index: whether it is a defined mutable i32.
    mutable_i32: Vec<bool>,
    exports: Vec<Export<'a>>,
    start: Option<(u32, u64)>,
    segments: Vec<Segment>,
    bodies: Vec<FunctionBody<'a>>,
}

fn constant(expr: &wasmparser::ConstExpr<'_>) -> Option<i64> {
    let mut reader = expr.get_operators_reader();
    let value = match reader.read().ok()? {
        Operator::I32Const { value } => i64::from(value as u32),
        Operator::I64Const { value } => value,
        _ => return None,
    };
    matches!(reader.read().ok()?, Operator::End).then_some(value)
}

impl<'a> Sections<'a> {
    fn read(bytes: &'a [u8]) -> Result<Sections<'a>, ShapeError> {
        let mut sections = Sections::default();
        for payload in Parser::new(0).parse_all(bytes) {
            sections.payload(payload?)?;
        }
        Ok(sections)
    }

    fn payload(&mut self, payload: Payload<'a>) -> Result<(), ShapeError> {
        match payload {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    self.import(import?.ty);
                }
            }
            Payload::MemorySection(reader) => {
                for memory in reader {
                    self.memories.push(memory?);
                    self.defined_memories += 1;
                }
            }
            Payload::GlobalSection(reader) => {
                for global in reader {
                    let global = global?;
                    let ty = global.ty;
                    let fixed = (!ty.mutable).then(|| constant(&global.init_expr));
                    self.constants.push(fixed.flatten());
                    self.mutable_i32
                        .push(ty.mutable && ty.content_type == ValType::I32);
                }
            }
            Payload::ExportSection(reader) => {
                for export in reader {
                    let export = export?;
                    let (name, kind, index) = (export.name, export.kind, export.index);
                    self.exports.push(Export { name, kind, index });
                }
            }
            Payload::StartSection { func, range } => self.start = Some((func, range.start)),
            Payload::DataSection(reader) => {
                for data in reader {
                    let data = data?;
                    let passive = matches!(data.kind, DataKind::Passive);
                    let len = data.data.len() as u32;
                    let offset = data.range.start;
                    self.segments.push(Segment {
                        passive,
                        len,
                        offset,
                    });
                }
            }
            Payload::CodeSectionEntry(body) => self.bodies.push(body),
            _ => {}
        }
        Ok(())
    }

    fn import(&mut self, ty: TypeRef) {
        match ty {
            TypeRef::Memory(memory) => self.memories.push(memory),
            TypeRef::Global(_) => {
                self.constants.push(None);
                self.mutable_i32.push(false);
            }
            _ => {}
        }
    }

    fn body(&self, module: &Module<'_>, function: u32) -> Option<&FunctionBody<'a>> {
        let defined = function.checked_sub(module.imported_functions())?;
        self.bodies.get(defined as usize)
    }

    fn export(&self, name: &str) -> Option<u32> {
        let export = self.exports.iter().find(|export| export.name == name)?;
        matches!(export.kind, ExternalKind::Func | ExternalKind::FuncExact).then_some(export.index)
    }
}

fn operators<'a>(body: &FunctionBody<'a>) -> Result<Vec<Op<'a>>, ShapeError> {
    let mut reader = body.get_operators_reader()?;
    let mut ops = Vec::new();
    while !reader.eof() {
        let (op, offset) = reader.read_with_offset()?;
        ops.push(Op { op, offset });
    }
    Ok(ops)
}

fn error(reason: Reason, offset: u64) -> ShapeError {
    ShapeError { reason, offset }
}

fn signature<'m>(module: &'m Module<'_>, function: u32) -> Option<(&'m [ValType], &'m [ValType])> {
    let func = func_type(&module.types, module.function_type_id(function)?)?;
    Some((func.params(), func.results()))
}

/// The one imported shared 32-bit memory with a maximum: (initial, maximum) pages.
fn shared_memory(sections: &Sections<'_>) -> Result<(u64, u64), ShapeError> {
    let [memory] = sections.memories.as_slice() else {
        return Err(error(Reason::Memory, 0));
    };
    let shared = memory.shared && !memory.memory64 && memory.page_size_log2.is_none();
    match memory.maximum {
        Some(maximum) if shared && sections.defined_memories == 0 => Ok((memory.initial, maximum)),
        _ => Err(error(Reason::Memory, 0)),
    }
}

/// The layout the first instance's path writes, checked against the segments and memory.
struct Layout {
    placements: Vec<Placement>,
    fills: Vec<(u32, u32)>,
    template: Option<Template>,
}

struct LayoutCheck<'s> {
    segments: &'s [Segment],
    sections: &'s Sections<'s>,
    initial_bytes: i64,
    offset: u64,
    layout: Layout,
}

impl LayoutCheck<'_> {
    /// A range inside the initial memory, as (address, len).
    fn range(&self, address: i64, len: i64) -> Option<(u32, u32)> {
        let inside = address >= 0 && len >= 0 && address + len <= self.initial_bytes;
        inside.then_some((address as u32, len as u32))
    }

    fn place(&mut self, effect: Effect) -> Result<Placement, ShapeError> {
        let Effect::Init {
            segment,
            dest,
            source: 0,
            len,
        } = effect
        else {
            return Err(error(Reason::Initializer, self.offset));
        };
        let whole = self.segments.get(segment as usize).map(|data| data.len);
        let range = self.range(dest, len);
        let fresh = self
            .layout
            .placements
            .iter()
            .all(|placed| placed.segment != segment);
        match range {
            Some((address, len)) if whole == Some(len) && fresh => {
                let placement = Placement {
                    segment,
                    address,
                    len,
                };
                self.layout.placements.push(placement);
                Ok(placement)
            }
            _ => Err(error(Reason::Segment(segment), self.offset)),
        }
    }

    fn fill(&mut self, dest: i64, value: i64, len: i64) -> Result<(), ShapeError> {
        let range = self.range(dest, len).filter(|_| value == 0);
        let range = range.ok_or_else(|| error(Reason::Initializer, self.offset))?;
        self.layout.fills.push(range);
        Ok(())
    }

    /// The TLS base, then the template copied to exactly that address.
    fn template(
        &mut self,
        global: u32,
        value: i64,
        next: Option<&Effect>,
    ) -> Result<(), ShapeError> {
        let mutable = self.sections.mutable_i32.get(global as usize) == Some(&true);
        let copies = matches!(next, Some(Effect::Init { dest, .. }) if *dest == value);
        let (Some(next), true, true, None) = (next, mutable, copies, self.layout.template) else {
            return Err(error(Reason::Template, self.offset));
        };
        let placement = self.place(*next)?;
        self.layout.template = Some(Template {
            placement,
            base: global,
        });
        Ok(())
    }

    /// Checks the first instance's path up to its publication of the guard.
    fn check(mut self, initializer: &Initializer) -> Result<Layout, ShapeError> {
        let effects = &initializer.init;
        let mut at = 0;
        while let Some(effect) = effects.get(at) {
            match *effect {
                Effect::Init { .. } => drop(self.place(*effect)?),
                Effect::Fill { dest, value, len } => self.fill(dest, value, len)?,
                Effect::SetGlobal { global, value } => {
                    self.template(global, value, effects.get(at + 1))?;
                    at += 1;
                }
                _ => break,
            }
            at += 1;
        }
        let rest = effects.get(at..).unwrap_or_default();
        if !initializer::publishes(rest, initializer.guard) {
            return Err(error(Reason::Guard, self.offset));
        }
        Ok(self.layout)
    }
}

/// Initialized ranges never overlap, and the guard lies outside all of them.
fn check_ranges(layout: &Layout, guard: i64, offset: u64) -> Result<u32, ShapeError> {
    let placed = layout
        .placements
        .iter()
        .map(|placed| (placed.address, placed.len));
    let mut ranges: Vec<(u32, u32)> = placed.chain(layout.fills.iter().copied()).collect();
    ranges.sort_unstable();
    let ordered = ranges
        .windows(2)
        .all(|pair| u64::from(pair[0].0) + u64::from(pair[0].1) <= u64::from(pair[1].0));
    if !ordered {
        return Err(error(Reason::Overlap, offset));
    }
    let clear = ranges.iter().all(|&(address, len)| {
        guard + GUARD_BYTES <= i64::from(address) || i64::from(address) + i64::from(len) <= guard
    });
    if !clear || guard % GUARD_BYTES != 0 || guard < 0 || guard > i64::from(u32::MAX) {
        return Err(error(Reason::Guard, offset));
    }
    Ok(guard as u32)
}

/// The drop path drops every segment except the template, each once.
fn check_drops(
    drops: &[u32],
    segments: usize,
    template: Option<Template>,
    offset: u64,
) -> Result<Vec<u32>, ShapeError> {
    let kept = template.map(|template| template.placement.segment);
    let expected: Vec<u32> = (0..segments as u32).filter(|&s| Some(s) != kept).collect();
    let mut actual = Vec::from(drops);
    actual.sort_unstable();
    if actual != expected {
        return Err(error(Reason::Drops, offset));
    }
    Ok(Vec::from(drops))
}

/// Every function but the start function may copy only the template and drops nothing.
fn template_copies(
    module: &Module<'_>,
    sections: &Sections<'_>,
    start: u32,
    template: Option<u32>,
) -> Result<Vec<u32>, ShapeError> {
    let imported = module.imported_functions();
    let mut copies = Vec::new();
    for (defined, body) in sections.bodies.iter().enumerate() {
        let function = imported + defined as u32;
        if function == start {
            continue;
        }
        let mut reader = body.get_operators_reader()?;
        let mut copied = false;
        while !reader.eof() {
            let (op, offset) = reader.read_with_offset()?;
            copied |= segment_use(&op, function, template, offset)?;
        }
        if copied {
            copies.push(function);
        }
    }
    Ok(copies)
}

/// Whether an operator copies the template; an error for any other segment use.
fn segment_use(
    op: &Operator<'_>,
    function: u32,
    template: Option<u32>,
    offset: u64,
) -> Result<bool, ShapeError> {
    match op {
        Operator::DataDrop { .. } => Err(error(Reason::DropOutsideStart(function), offset)),
        Operator::MemoryInit { data_index, .. } if Some(*data_index) == template => Ok(true),
        Operator::MemoryInit { .. } => Err(error(Reason::InitOutsideStart(function), offset)),
        _ => Ok(false),
    }
}

fn root(
    module: &Module<'_>,
    sections: &Sections<'_>,
    closure: &Closure,
    name: &'static str,
    params: &[ValType],
) -> Result<Root, ShapeError> {
    let function = sections.export(name);
    let defined = function.filter(|&function| function >= module.imported_functions());
    let function = defined.ok_or_else(|| error(Reason::MissingRoot(name), 0))?;
    if signature(module, function) != Some((params, &[])) {
        return Err(error(Reason::RootSignature(name), 0));
    }
    let calls = module
        .calls
        .get((function - module.imported_functions()) as usize);
    let sites = calls.into_iter().flatten();
    let sites = sites.filter(|call| closure.is_site(module, call.callee));
    Ok(Root {
        function,
        reaches_leaf: closure.contains(function),
        sites: sites.map(|call| call.offset).collect(),
    })
}

/// The stack and TLS setup at the head of `wasi_thread_start`:
/// `local.get 1; i32.load; global.set SP; local.get 1; i32.load offset=4; global.set TLS`.
fn thread_prefix(ops: &[Op<'_>], sections: &Sections<'_>) -> Option<(u32, u32, u64)> {
    let [
        first,
        load_stack,
        set_stack,
        second,
        load_tls,
        set_tls,
        next,
        ..,
    ] = ops
    else {
        return None;
    };
    let argument = |op: &Op<'_>| matches!(op.op, Operator::LocalGet { local_index: 1 });
    let word =
        |op: &Op<'_>, at: u64| matches!(op.op, Operator::I32Load { memarg } if memarg.offset == at);
    let set = |op: &Op<'_>| match op.op {
        Operator::GlobalSet { global_index } => sections
            .mutable_i32
            .get(global_index as usize)
            .is_some_and(|mutable| *mutable)
            .then_some(global_index),
        _ => None,
    };
    let loads = argument(first) && argument(second) && word(load_stack, 0) && word(load_tls, 4);
    let (stack, tls) = (set(set_stack)?, set(set_tls)?);
    (loads && stack != tls).then_some((stack, tls, next.offset))
}

fn thread_root(
    module: &Module<'_>,
    sections: &Sections<'_>,
    closure: &Closure,
    template: Option<Template>,
) -> Result<ThreadRoot, ShapeError> {
    let root = root(
        module,
        sections,
        closure,
        THREAD_ROOT_EXPORT,
        &[ValType::I32; 2],
    )?;
    let body = sections.body(module, root.function);
    let ops = body.map(operators).transpose()?.unwrap_or_default();
    let prefix = thread_prefix(&ops, sections);
    let base_matches = |tls: u32| template.is_none_or(|template| template.base == tls);
    let Some((stack_pointer, tls_base, prefix_end)) = prefix.filter(|p| base_matches(p.1)) else {
        let offset = ops.first().map_or(0, |op| op.offset);
        return Err(error(Reason::ThreadPrefix, offset));
    };
    Ok(ThreadRoot {
        root,
        stack_pointer,
        tls_base,
        prefix_end,
    })
}

fn leaf(module: &Module<'_>) -> u32 {
    let suspend = module.imports.iter().position(|import| {
        import.module == abi::INTRINSIC_MODULE && import.name == abi::SUSPEND_IMPORT
    });
    suspend.map_or(u32::MAX, |index| index as u32)
}

/// Reads a threaded image's shape, or names the first rule it breaks.
pub(crate) fn analyze(bytes: &[u8]) -> Result<Shape, ShapeError> {
    let module = module::scan(bytes, Side::Input)?;
    let sections = Sections::read(bytes)?;
    let (initial_pages, maximum_pages) = shared_memory(&sections)?;
    if let Some(active) = sections.segments.iter().find(|segment| !segment.passive) {
        return Err(error(Reason::ActiveData, active.offset));
    }
    let (start, start_offset) = sections.start.ok_or_else(|| error(Reason::Start, 0))?;
    let body = sections.body(&module, start);
    let body = body.filter(|_| signature(&module, start) == Some((&[], &[])));
    let body = body.ok_or_else(|| error(Reason::Start, start_offset))?;
    let initializer = initializer::match_initializer(&operators(body)?, &sections.constants)?;
    let check = LayoutCheck {
        segments: &sections.segments,
        sections: &sections,
        initial_bytes: (initial_pages * PAGE_BYTES) as i64,
        offset: body.range().start,
        layout: Layout {
            placements: Vec::new(),
            fills: Vec::new(),
            template: None,
        },
    };
    let offset = check.offset;
    let layout = check.check(&initializer)?;
    let unplaced = (0..sections.segments.len() as u32)
        .find(|&segment| layout.placements.iter().all(|p| p.segment != segment));
    if let Some(segment) = unplaced {
        return Err(error(Reason::Segment(segment), offset));
    }
    let guard = check_ranges(&layout, initializer.guard, offset)?;
    let dropped = check_drops(
        &initializer.drops,
        sections.segments.len(),
        layout.template,
        offset,
    )?;
    let kept = layout.template.map(|template| template.placement.segment);
    let template_copies = template_copies(&module, &sections, start, kept)?;
    let closure = Closure::compute(&module, leaf(&module), Refinement::Canonical);
    let main = root(&module, &sections, &closure, abi::ROOT_EXPORT, &[])?;
    let thread = thread_root(&module, &sections, &closure, layout.template)?;
    Ok(Shape {
        initial_pages,
        maximum_pages,
        start,
        guard,
        placements: layout.placements,
        fills: layout.fills,
        template: layout.template,
        dropped,
        template_copies,
        main,
        thread,
    })
}
