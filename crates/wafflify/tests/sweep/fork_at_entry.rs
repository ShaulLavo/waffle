//! A stand-in pass that captures for real at the harness's `entry`: at its `suspend` calls
//! before and after the root's first run, which have no generated frame beneath them.
//! Generated code keeps its own calls, which the host answers. The captures go through the
//! runtime's generated leaf, root and helpers: `entry` saves its parameters and the site, and
//! the root saves the module's mutable globals. `entry` set all of them to values the module's
//! initial state lacks, and the root's first run may have changed the globals since, so a
//! fresh instance gets them back only from the arena. Over the smallest arena, those records
//! grow a chunk, so the oracle mirrors it in the reference.

use super::{ARENA, Applied, IMPORTS, Pass, SUSPEND, entry_prefix};
use crate::oracle::Suspends;
use wafflify::abi::{self, Mode};
use wafflify::runtime::{
    self, Levers, PassFunctions, PassGlobals, RuntimeError, Shared, TypeTable,
};
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasm_encoder::{
    BlockType, CodeSection, ConstExpr, ExportKind, ExportSection, Function, FunctionSection,
    GlobalSection, GlobalType, Instruction, RawSection, TypeSection,
};
use wasmparser::{CompositeInnerType, Operator, Parser, Payload, ValType};

/// The function ID `entry`'s record carries.
const ENTRY_ID: i32 = 1;
/// The site IDs of `entry`'s `suspend` calls: before the root's first run, and after it.
const BEFORE_THE_ROOT: i32 = 0;
const AFTER_THE_ROOT: i32 = 1;
/// The pass's mutable globals, before the ABI revision.
const MUTABLE_PASS_GLOBALS: usize = runtime::GLOBAL_NAMES.len() - 1;

pub struct ForkAtEntry;

impl Pass for ForkAtEntry {
    fn apply(&self, wasm: &[u8], _case: u64) -> Result<Applied, String> {
        let module = Prepared::read(wasm)?;
        let generated = Generated::new(&module)?;
        Ok(Applied::Output(generated.module(wasm, &module)))
    }

    fn suspends(&self) -> Suspends {
        Suspends::HostAnswered
    }
}

type Signature = (Vec<ValType>, Vec<ValType>);

/// What the pass reads from a prepared module.
#[derive(Default)]
struct Prepared {
    /// Each type's signature, by type index; empty for a type that is not a function's.
    types: Vec<Signature>,
    /// Each defined function's type index.
    functions: Vec<u32>,
    /// Each global's type, and whether it is mutable.
    globals: Vec<(ValType, bool)>,
    /// `entry`'s function index, the arena length it passes, and the root it calls.
    entry: u32,
    arena_length: i32,
    root: u32,
}

fn signatures(reader: wasmparser::TypeSectionReader<'_>) -> Result<Vec<Signature>, String> {
    let mut types = Vec::new();
    for group in reader {
        let group = group.map_err(|error| error.to_string())?;
        types.extend(
            group
                .into_types()
                .map(|sub| match &sub.composite_type.inner {
                    CompositeInnerType::Func(ty) => (ty.params().to_vec(), ty.results().to_vec()),
                    _ => (Vec::new(), Vec::new()),
                }),
        );
    }
    Ok(types)
}

impl Prepared {
    fn read(wasm: &[u8]) -> Result<Prepared, String> {
        let mut module = Prepared::default();
        let mut defined = IMPORTS;
        for payload in Parser::new(0).parse_all(wasm) {
            match payload.map_err(|error| error.to_string())? {
                Payload::TypeSection(reader) => module.types = signatures(reader)?,
                Payload::FunctionSection(reader) => {
                    let types: Result<Vec<u32>, _> = reader.into_iter().collect();
                    module.functions = types.map_err(|error| error.to_string())?;
                }
                Payload::GlobalSection(reader) => {
                    for global in reader {
                        let ty = global.map_err(|error| error.to_string())?.ty;
                        module.globals.push((ty.content_type, ty.mutable));
                    }
                }
                Payload::ExportSection(reader) => {
                    let mut exports = reader.into_iter().filter_map(Result::ok);
                    let start = exports.find(|export| export.name == abi::ROOT_EXPORT);
                    module.entry = start.ok_or("no `_start`")?.index;
                }
                Payload::CodeSectionEntry(body) if defined == module.entry => {
                    module.read_entry(body)?;
                    defined += 1;
                }
                Payload::CodeSectionEntry(_) => defined += 1,
                _ => {}
            }
        }
        Ok(module)
    }

    /// Reads `entry`'s arena length, the constant before its first `suspend` call, and its
    /// root, the other function it calls.
    fn read_entry(&mut self, body: wasmparser::FunctionBody<'_>) -> Result<(), String> {
        let mut last = None;
        let mut arena_length = None;
        for operator in body
            .get_operators_reader()
            .map_err(|error| error.to_string())?
        {
            match operator.map_err(|error| error.to_string())? {
                Operator::I32Const { value } => last = Some(value),
                Operator::Call { function_index } if function_index == SUSPEND => {
                    arena_length = arena_length.or(last);
                }
                Operator::Call { function_index } => self.root = function_index,
                _ => {}
            }
        }
        self.arena_length = arena_length.ok_or("`entry` passes no arena length")?;
        Ok(())
    }

    fn entry_signature(&self) -> (&[ValType], &[ValType]) {
        let ty = self.functions[(self.entry - IMPORTS) as usize];
        let (params, results) = &self.types[ty as usize];
        (params, results)
    }

    /// The module's mutable globals: the root's globals image.
    fn saved_globals(&self) -> Vec<(u32, ValType)> {
        let mutable = self
            .globals
            .iter()
            .enumerate()
            .filter(|(_, global)| global.1);
        mutable
            .map(|(index, global)| (index as u32, global.0))
            .collect()
    }
}

/// The functions the pass adds, in [`PassFunctions`] order, with their type indices, the types
/// it adds for them, and `entry` instrumented.
struct Generated {
    pass: PassFunctions,
    globals: PassGlobals,
    /// The first type the pass adds.
    type_base: u32,
    functions: Vec<(u32, Function)>,
    types: Vec<Signature>,
    entry: Function,
}

fn describe(error: RuntimeError) -> String {
    format!("{error:?}")
}

impl Generated {
    fn new(module: &Prepared) -> Result<Generated, String> {
        use ValType::I32;
        let levers = Levers {
            record_helpers: false,
        };
        let type_base = module.types.len() as u32;
        let mut shared = Shared::new(
            levers,
            PassGlobals::after(module.globals.len() as u32),
            PassFunctions::after(IMPORTS + module.functions.len() as u32, &levers),
            TypeTable::empty(type_base),
        );
        let (params, results) = module.entry_signature();
        let helpers = shared.layout_helpers(params).map_err(describe)?;
        let saved = module.saved_globals();
        let image: Vec<ValType> = saved.iter().map(|(_, ty)| *ty).collect();
        let largest = shared.largest_record(&image).map_err(describe)?;
        let g = shared.globals;
        let mut generated = Generated {
            pass: shared.functions,
            globals: g,
            type_base,
            functions: Vec::new(),
            types: Vec::new(),
            entry: entry(&shared, module, helpers)?,
        };
        generated.add((vec![I32, I32], vec![I32]), runtime::leaf(&shared));
        let root = runtime::root(&shared, module.entry, None, params, results, &saved);
        let entry_type = module.functions[(module.entry - IMPORTS) as usize];
        generated
            .functions
            .push((entry_type, root.map_err(describe)?));
        generated.add((vec![I32], vec![]), runtime::rewind(&shared));
        generated.add((vec![], vec![I32]), runtime::getter(g.mode));
        generated.add((vec![], vec![I32]), runtime::getter(g.arena));
        generated.add((vec![I32], vec![]), runtime::grow(&shared, largest));
        generated.add((vec![], vec![]), runtime::pop_chunk(&shared));
        let save = runtime::save_helper(&shared, params).map_err(describe)?;
        generated.add((runtime::save_signature(params), vec![]), save);
        let restore = runtime::restore_helper(&shared, params).map_err(describe)?;
        generated.add((vec![I32], runtime::restore_results(params)), restore);
        Ok(generated)
    }

    /// Adds a function with a new type of `signature`, after the module's types.
    fn add(&mut self, signature: Signature, function: Function) {
        let ty = self.type_base + self.types.len() as u32;
        self.types.push(signature);
        self.functions.push((ty, function));
    }

    fn globals(&self, section: &mut GlobalSection) {
        let mutable = GlobalType {
            val_type: wasm_encoder::ValType::I32,
            mutable: true,
            shared: false,
        };
        for _ in 0..MUTABLE_PASS_GLOBALS {
            section.global(mutable, &ConstExpr::i32_const(0));
        }
        let revision = GlobalType {
            mutable: false,
            ..mutable
        };
        section.global(revision, &ConstExpr::i32_const(abi::ABI_REVISION as i32));
    }

    fn exports(&self, reader: wasmparser::ExportSectionReader<'_>) -> ExportSection {
        let mut section = ExportSection::new();
        let exports = reader.into_iter().map(|export| export.expect("export"));
        for export in exports.filter(|export| export.name != abi::ROOT_EXPORT) {
            let kind = RoundtripReencoder.export_kind(export.kind).expect("kind");
            section.export(export.name, kind, export.index);
        }
        let f = &self.pass;
        section.export(abi::ROOT_EXPORT, ExportKind::Func, f.root);
        section.export(abi::STATE_EXPORT, ExportKind::Func, f.state);
        section.export(abi::ARENA_EXPORT, ExportKind::Func, f.arena);
        section.export(abi::REWIND_EXPORT, ExportKind::Func, f.rewind);
        let abi_global = self.globals.abi;
        section.export(abi::ABI_GLOBAL_EXPORT, ExportKind::Global, abi_global);
        section
    }

    /// The code section with the pass's functions appended.
    fn code(&self, mut section: CodeSection) -> CodeSection {
        for (_, function) in &self.functions {
            section.function(function);
        }
        section
    }

    /// The prepared module with the pass's types, globals, functions and exports added, and
    /// `entry` instrumented.
    fn module(&self, wasm: &[u8], module: &Prepared) -> Vec<u8> {
        let mut out = wasm_encoder::Module::new();
        let mut code: Option<CodeSection> = None;
        let mut globals_written = false;
        let mut defined = IMPORTS;
        for payload in Parser::new(0).parse_all(wasm) {
            match payload.expect("prepared module parses") {
                Payload::TypeSection(reader) => {
                    let mut section = TypeSection::new();
                    RoundtripReencoder
                        .parse_type_section(&mut section, reader)
                        .expect("types");
                    for (params, results) in &self.types {
                        let encode = |ty: &ValType| runtime::encode_type(*ty).expect("numeric");
                        section
                            .ty()
                            .function(params.iter().map(encode), results.iter().map(encode));
                    }
                    out.section(&section);
                }
                Payload::FunctionSection(reader) => {
                    let mut section = FunctionSection::new();
                    RoundtripReencoder
                        .parse_function_section(&mut section, reader)
                        .expect("functions");
                    for (ty, _) in &self.functions {
                        section.function(*ty);
                    }
                    out.section(&section);
                }
                Payload::GlobalSection(reader) => {
                    let mut section = GlobalSection::new();
                    RoundtripReencoder
                        .parse_global_section(&mut section, reader)
                        .expect("globals");
                    self.globals(&mut section);
                    out.section(&section);
                    globals_written = true;
                }
                Payload::ExportSection(reader) => {
                    if !globals_written {
                        let mut section = GlobalSection::new();
                        self.globals(&mut section);
                        out.section(&section);
                    }
                    out.section(&self.exports(reader));
                }
                Payload::CodeSectionStart { .. } => code = Some(CodeSection::new()),
                Payload::CodeSectionEntry(body) => {
                    let section = code.as_mut().expect("code section");
                    if defined == module.entry {
                        section.function(&self.entry);
                    } else {
                        RoundtripReencoder
                            .parse_function_body(section, body)
                            .expect("body");
                    }
                    defined += 1;
                }
                other => {
                    if let Some(section) = code.take() {
                        out.section(&self.code(section));
                    }
                    if let Some((id, range)) = other.as_section() {
                        let data = &wasm[range.start as usize..range.end as usize];
                        out.section(&RawSection { id, data });
                    }
                }
            }
        }
        out.finish()
    }
}

/// `entry`'s code around one `suspend` call, `site`: the leaf where `entry` called `suspend`,
/// and when the leaf captures, a save of the parameters and a return.
fn site(
    shared: &Shared,
    module: &Prepared,
    save: u32,
    site: i32,
) -> Result<Vec<Instruction<'static>>, String> {
    let (params, results) = module.entry_signature();
    let mut code = vec![
        Instruction::I32Const(ARENA),
        Instruction::I32Const(module.arena_length),
        Instruction::Call(shared.functions.leaf),
        Instruction::Drop,
        Instruction::GlobalGet(shared.globals.mode),
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(site),
    ];
    code.extend((0..params.len() as u32).map(Instruction::LocalGet));
    code.extend([Instruction::I32Const(ENTRY_ID), Instruction::Call(save)]);
    for ty in results {
        code.push(runtime::zero(*ty).map_err(describe)?);
    }
    code.extend([Instruction::Return, Instruction::End]);
    Ok(code)
}

/// `entry` against the §4.6 ABI. On REWIND it restores its parameters and the site from its
/// record and skips the prefix that set them; otherwise it runs the prefix. A rewind to the
/// second site skips the root's first run.
fn entry(
    shared: &Shared,
    module: &Prepared,
    (save, restore): (u32, u32),
) -> Result<Function, String> {
    let (params, results) = module.entry_signature();
    let locals = 0..params.len() as u32;
    let site_local = params.len() as u32;
    let call_root = locals
        .clone()
        .map(Instruction::LocalGet)
        .chain([Instruction::Call(module.root)]);
    let mut code = vec![
        Instruction::GlobalGet(shared.globals.mode),
        Instruction::I32Const(Mode::Rewind.value() as i32),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(ENTRY_ID),
        Instruction::Call(restore),
        Instruction::LocalSet(site_local),
    ];
    code.extend(locals.clone().rev().map(Instruction::LocalSet));
    code.push(Instruction::Else);
    code.extend(entry_prefix(params, &module.saved_globals()));
    code.extend([
        Instruction::End,
        Instruction::LocalGet(site_local),
        Instruction::I32Eqz,
        Instruction::If(BlockType::Empty),
    ]);
    code.extend(site(shared, module, save, BEFORE_THE_ROOT)?);
    code.extend(call_root.clone());
    code.extend(results.iter().map(|_| Instruction::Drop));
    code.push(Instruction::End);
    code.extend(site(shared, module, save, AFTER_THE_ROOT)?);
    code.extend(call_root);
    code.push(Instruction::End);
    let mut function = Function::new([(1, wasm_encoder::ValType::I32)]);
    for instruction in &code {
        function.instruction(instruction);
    }
    Ok(function)
}
