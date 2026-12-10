//! A seeded fuzz sweep (S4 §7 G3): wasm-smith programs through a pass and the round-trip
//! oracle.
//!
//! wasm-smith generates a module with at least one function, every function and global
//! exported, and no imports or memory. The harness then:
//! - imports `wafflify.suspend`, `env.log` and `env.log64` as functions 0 to 2, shifting the
//!   rest;
//! - adds a memory that only the arena uses, so generated code can't clobber records;
//! - inserts `(call $log (call $suspend arena len))` at seeded points of every body, so sites
//!   land under operands, inside every kind of construct and in dead code, and after each one
//!   logs a seeded numeric local of the function (`$log64`, as its bits). Reading the local
//!   keeps it live across the site, so a value the pass fails to carry through the fork shows
//!   up in the log;
//! - exports the first exported function as `_start`, and drops table exports and the start
//!   section.
//!
//! wasm-smith may still emit an empty import or memory section; the harness drops those. A
//! module it can't use is counted as skipped, by reason.
//!
//! Each prepared module goes through a [`Pass`]. A module the pass rejects is counted by rule.
//! Otherwise the oracle runs the input as the reference and the pass's output on both resume
//! paths, and a difference is recorded as a mismatch. Cases whose reference run runs out of fuel,
//! overflows the stack or traps at instantiation, and cases that fork past the oracle's limit,
//! are counted as incomparable. `WAFFLIFY_FUZZ_CASES` and `WAFFLIFY_FUZZ_SEED` widen a local run.

#![allow(dead_code)]

use crate::oracle::{MEMORY_EXPORT, Mismatch, compare, reference};
use arbitrary::Unstructured;
use std::collections::BTreeMap;
use wafflify::abi;
use wasm_encoder::reencode::{Error, Reencode};
use wasm_encoder::{
    CodeSection, ElementSection, EntityType, ExportKind, ExportSection, GlobalSection,
    ImportSection, Instruction, MemorySection, MemoryType, Module, TableSection, TagSection,
    TypeSection, ValType,
};
use wasmparser::{CompositeInnerType, ExternalKind, Operator, Parser, Payload};

const DEFAULT_SEED: u64 = 0x5eed_f00d;
const CASE_BYTES: usize = 4096;
/// The arena sits at address 0 of the injected memory.
pub const ARENA: i32 = 0;
/// Arena sizes: the static arena, and one so small that every capture grows.
const ARENA_LENGTHS: [i32; 2] = [64 * 1024, 64];
const MEMORY_PAGES: u64 = 2;
/// The harness's imports, before every generated function.
pub const SUSPEND: u32 = 0;
pub const LOG: u32 = 1;
pub const LOG64: u32 = 2;
const IMPORTS: u32 = 3;
/// One operator boundary in this many gets a fork.
const FORK_ONE_IN: u64 = 10;

/// What a pass made of one prepared module.
pub enum Applied {
    Output(Vec<u8>),
    /// Admission rejected the module, by rule name.
    Rejected(Vec<&'static str>),
}

/// The pass under test. `case` lets a pass vary its options across the sweep. An `Err` is a
/// bug in the pass, and fails the sweep.
pub trait Pass {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String>;
}

/// The sweep's size and seed.
#[derive(Clone, Copy, Debug)]
pub struct Sweep {
    pub cases: u64,
    pub seed: u64,
}

impl Sweep {
    /// `default_cases` from the default seed, unless `WAFFLIFY_FUZZ_CASES` or
    /// `WAFFLIFY_FUZZ_SEED` says otherwise.
    pub fn from_env(default_cases: u64) -> Sweep {
        Sweep {
            cases: env_u64("WAFFLIFY_FUZZ_CASES", default_cases),
            seed: env_u64("WAFFLIFY_FUZZ_SEED", DEFAULT_SEED),
        }
    }
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

#[derive(Default, Debug)]
pub struct Tally {
    /// Prepared modules: generated, with a function to export as `_start`.
    pub prepared: u64,
    pub compared: u64,
    /// Locals the reference runs logged after a site.
    pub local_logs: u64,
    /// Compared cases with at least one capture, and the captures they took.
    pub forked: u64,
    pub forks: u64,
    pub rejected: u64,
    /// wasm-smith produced nothing usable, by reason.
    pub skipped: u64,
    pub skips: BTreeMap<&'static str, u64>,
    pub incomparable: u64,
    pub rules: BTreeMap<&'static str, u64>,
    pub mismatches: Vec<(u64, Mismatch)>,
}

/// Runs `sweep.cases` generated programs through `pass`.
pub fn run(pass: &impl Pass, sweep: Sweep) -> Tally {
    let engine = crate::oracle::engine();
    let mut tally = Tally::default();
    let mut random = Random(sweep.seed | 1);
    let mut buffer = vec![0u8; CASE_BYTES];
    for case in 0..sweep.cases {
        random.fill(&mut buffer);
        let mut input = Unstructured::new(&buffer);
        let mut shift = Shift {
            random: Random(random.next() | 1),
            arena_length: ARENA_LENGTHS[(case % ARENA_LENGTHS.len() as u64) as usize],
        };
        let prepared = wasm_smith::Module::new(config(), &mut input)
            .map_err(|_| Skip::Generator)
            .and_then(|generated| prepare(&generated.to_bytes(), &mut shift));
        let wasm = match prepared {
            Ok(wasm) => wasm,
            Err(skip) => {
                tally.skipped += 1;
                *tally.skips.entry(skip.name()).or_default() += 1;
                continue;
            }
        };
        tally.prepared += 1;
        let applied = pass.apply(&wasm, case).unwrap_or_else(|error| {
            panic!("case {case} (seed {:#x}): {error}", sweep.seed);
        });
        let output = match applied {
            Applied::Output(output) => output,
            Applied::Rejected(rules) => {
                tally.rejected += 1;
                for rule in rules {
                    *tally.rules.entry(rule).or_default() += 1;
                }
                continue;
            }
        };
        let expected = reference(&engine, &wasm);
        let local_logs = expected.logs.iter().filter(|log| log.starts_with("i64 "));
        tally.local_logs += local_logs.count() as u64;
        if !expected.end.comparable() {
            tally.incomparable += 1;
            continue;
        }
        match compare(&engine, &output, &expected) {
            Ok(Some(forks)) => {
                tally.compared += 1;
                tally.forked += u64::from(forks > 0);
                tally.forks += u64::from(forks);
            }
            Ok(None) => tally.incomparable += 1,
            Err(mismatch) => tally.mismatches.push((case, mismatch)),
        }
    }
    tally
}

/// xorshift64*: spreads one seed into case bytes and fork points.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn fill(&mut self, out: &mut [u8]) {
        for chunk in out.chunks_mut(8) {
            let word = self.next().to_le_bytes();
            chunk.copy_from_slice(&word[..chunk.len()]);
        }
    }
}

/// An LLVM-shaped generator config: exceptions and multi-value, no GC, tail calls, threads, wide
/// arithmetic or reference types beyond `funcref` tables. Without GC every type is a function
/// type, and at least one type lets wasm-smith honor `min_funcs`; exporting everything then
/// gives the harness a function to export as `_start` and puts every global under the oracle's
/// comparison.
fn config() -> wasm_smith::Config {
    wasm_smith::Config {
        max_imports: 0,
        max_memories: 0,
        max_data_segments: 0,
        export_everything: true,
        min_types: 1,
        min_funcs: 2,
        max_funcs: 10,
        max_instructions: 120,
        max_nesting_depth: 6,
        max_tables: 1,
        allow_start_export: false,
        canonicalize_nans: true,
        exceptions_enabled: true,
        gc_enabled: false,
        memory64_enabled: false,
        relaxed_simd_enabled: false,
        threads_enabled: false,
        tail_call_enabled: false,
        wide_arithmetic_enabled: false,
        reference_types_enabled: false,
        bulk_memory_enabled: false,
        ..wasm_smith::Config::default()
    }
}

/// Why the harness could not use a generated module.
#[derive(Clone, Copy, Debug)]
pub enum Skip {
    /// wasm-smith ran out of input or exceeded a limit.
    Generator,
    /// The module has no type section to append the harness's imports' types to.
    NoTypes,
    /// The module exports no function.
    NoRoot,
    /// A non-empty import or memory section.
    Imports,
    Memory,
    /// The harness could not re-encode a section or body.
    Reencode,
}

impl Skip {
    pub fn name(self) -> &'static str {
        match self {
            Skip::Generator => "generator",
            Skip::NoTypes => "no-types",
            Skip::NoRoot => "no-root",
            Skip::Imports => "imports",
            Skip::Memory => "memory",
            Skip::Reencode => "reencode",
        }
    }
}

/// Re-encodes a generated module with the harness's imports in front.
struct Shift {
    random: Random,
    arena_length: i32,
}

impl Reencode for Shift {
    type Error = std::convert::Infallible;

    fn function_index(&mut self, function: u32) -> Result<u32, Error<Self::Error>> {
        Ok(function + IMPORTS)
    }
}

/// A local's bits as an `i64`, for `$log64`, or `None` for a reference.
fn widen(local: u32, ty: wasmparser::ValType) -> Option<Vec<Instruction<'static>>> {
    let get = Instruction::LocalGet(local);
    Some(match ty {
        wasmparser::ValType::I32 => vec![get, Instruction::I64ExtendI32U],
        wasmparser::ValType::I64 => vec![get],
        wasmparser::ValType::F32 => vec![
            get,
            Instruction::I32ReinterpretF32,
            Instruction::I64ExtendI32U,
        ],
        wasmparser::ValType::F64 => vec![get, Instruction::I64ReinterpretF64],
        wasmparser::ValType::V128 => vec![
            get,
            Instruction::I64x2ExtractLane(0),
            Instruction::LocalGet(local),
            Instruction::I64x2ExtractLane(1),
            Instruction::I64Xor,
        ],
        wasmparser::ValType::Ref(_) => return None,
    })
}

impl Shift {
    /// A site, then a log of one of `locals`, the numeric locals with their indices.
    fn fork(
        &mut self,
        function: &mut wasm_encoder::Function,
        locals: &[(u32, wasmparser::ValType)],
    ) {
        function.instruction(&Instruction::I32Const(ARENA));
        function.instruction(&Instruction::I32Const(self.arena_length));
        function.instruction(&Instruction::Call(SUSPEND));
        function.instruction(&Instruction::Call(LOG));
        if locals.is_empty() {
            return;
        }
        let (local, ty) = locals[(self.random.next() % locals.len() as u64) as usize];
        for instruction in widen(local, ty).expect("numeric local") {
            function.instruction(&instruction);
        }
        function.instruction(&Instruction::Call(LOG64));
    }

    fn body(
        &mut self,
        body: wasmparser::FunctionBody<'_>,
        params: &[wasmparser::ValType],
    ) -> Result<wasm_encoder::Function, Skip> {
        let mut function = self
            .new_function_with_parsed_locals(&body)
            .map_err(|_| Skip::Reencode)?;
        let mut types = params.to_vec();
        for local in body.get_locals_reader().map_err(|_| Skip::Reencode)? {
            let (count, ty) = local.map_err(|_| Skip::Reencode)?;
            types.extend(core::iter::repeat_n(ty, count as usize));
        }
        let locals: Vec<(u32, wasmparser::ValType)> = (0u32..)
            .zip(types)
            .filter(|(_, ty)| !matches!(ty, wasmparser::ValType::Ref(_)))
            .collect();
        let mut reader = body.get_operators_reader().map_err(|_| Skip::Reencode)?;
        while !reader.eof() {
            let op = reader.read().map_err(|_| Skip::Reencode)?;
            if self.random.next().is_multiple_of(FORK_ONE_IN) && !matches!(op, Operator::End) {
                self.fork(&mut function, &locals);
            }
            let instruction = self.instruction(op).map_err(|_| Skip::Reencode)?;
            function.instruction(&instruction);
        }
        Ok(function)
    }
}

fn memory() -> MemorySection {
    let mut memories = MemorySection::new();
    memories.memory(MemoryType {
        minimum: MEMORY_PAGES,
        maximum: None,
        memory64: false,
        shared: false,
        page_size_log2: None,
    });
    memories
}

/// What the harness reads from a generated module before rewriting it.
struct Survey {
    /// Each type's parameters, by type index; empty for a type that is not a function's.
    params: Vec<Vec<wasmparser::ValType>>,
    /// Each defined function's type index.
    functions: Vec<u32>,
    root: String,
}

fn survey(bytes: &[u8]) -> Result<Survey, Skip> {
    let mut params = Vec::new();
    let mut functions = Vec::new();
    let mut root = None;
    let mut typed = false;
    for payload in Parser::new(0).parse_all(bytes) {
        match payload.map_err(|_| Skip::Reencode)? {
            Payload::TypeSection(reader) => {
                typed = true;
                for group in reader {
                    for sub in group.map_err(|_| Skip::Reencode)?.into_types() {
                        params.push(match &sub.composite_type.inner {
                            CompositeInnerType::Func(ty) => ty.params().to_vec(),
                            _ => Vec::new(),
                        });
                    }
                }
            }
            Payload::FunctionSection(reader) => {
                for ty in reader {
                    functions.push(ty.map_err(|_| Skip::Reencode)?);
                }
            }
            Payload::ImportSection(reader) if reader.count() > 0 => return Err(Skip::Imports),
            Payload::MemorySection(reader) if reader.count() > 0 => return Err(Skip::Memory),
            Payload::ExportSection(reader) => {
                let mut exports = reader.into_iter().filter_map(Result::ok);
                root = exports
                    .find(|export| export.kind == ExternalKind::Func)
                    .map(|export| String::from(export.name));
            }
            _ => {}
        }
    }
    if !typed {
        return Err(Skip::NoTypes);
    }
    let root = root.ok_or(Skip::NoRoot)?;
    Ok(Survey {
        params,
        functions,
        root,
    })
}

/// The harness's rewrite of a wasm-smith module.
fn prepare(bytes: &[u8], shift: &mut Shift) -> Result<Vec<u8>, Skip> {
    let survey = survey(bytes)?;
    let types = survey.params.len() as u32;
    let mut out = Module::new();
    let mut code = CodeSection::new();
    let mut defined = 0;
    let mut memory_written = false;
    for payload in Parser::new(0).parse_all(bytes) {
        let payload = payload.map_err(|_| Skip::Reencode)?;
        let after_memory = matches!(
            payload,
            Payload::TagSection(_)
                | Payload::GlobalSection(_)
                | Payload::ExportSection(_)
                | Payload::ElementSection(_)
                | Payload::CodeSectionStart { .. }
                | Payload::End(_)
        );
        if after_memory && !memory_written {
            out.section(&memory());
            memory_written = true;
        }
        match payload {
            Payload::TypeSection(reader) => {
                let mut section = TypeSection::new();
                shift
                    .parse_type_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                section
                    .ty()
                    .function([ValType::I32, ValType::I32], [ValType::I32]);
                section.ty().function([ValType::I32], []);
                section.ty().function([ValType::I64], []);
                out.section(&section);
                let mut imports = ImportSection::new();
                let (suspend_type, log_type, log64_type) = (types, types + 1, types + 2);
                imports.import(
                    abi::INTRINSIC_MODULE,
                    abi::SUSPEND_IMPORT,
                    EntityType::Function(suspend_type),
                );
                imports.import("env", "log", EntityType::Function(log_type));
                imports.import("env", "log64", EntityType::Function(log64_type));
                out.section(&imports);
            }
            Payload::FunctionSection(reader) => {
                let mut section = wasm_encoder::FunctionSection::new();
                shift
                    .parse_function_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                out.section(&section);
            }
            Payload::TableSection(reader) => {
                let mut section = TableSection::new();
                shift
                    .parse_table_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                out.section(&section);
            }
            Payload::TagSection(reader) => {
                let mut section = TagSection::new();
                shift
                    .parse_tag_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                out.section(&section);
            }
            Payload::GlobalSection(reader) => {
                let mut section = GlobalSection::new();
                shift
                    .parse_global_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                out.section(&section);
            }
            Payload::ExportSection(reader) => {
                out.section(&exports(reader, &survey.root, shift).ok_or(Skip::Reencode)?);
            }
            Payload::ElementSection(reader) => {
                let mut section = ElementSection::new();
                shift
                    .parse_element_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                out.section(&section);
            }
            Payload::CodeSectionEntry(body) => {
                let ty = survey.functions[defined] as usize;
                defined += 1;
                code.function(&shift.body(body, &survey.params[ty])?);
            }
            Payload::End(_) => {
                out.section(&code);
            }
            // A start section is rejected, and the harness calls `_start` itself. The survey
            // refused non-empty import and memory sections.
            _ => {}
        }
    }
    Ok(out.finish())
}

/// The generated exports, `root` renamed to `_start`, tables dropped (an exported table is
/// rejected), and the memory.
fn exports(
    reader: wasmparser::ExportSectionReader<'_>,
    root: &str,
    shift: &mut Shift,
) -> Option<ExportSection> {
    let mut section = ExportSection::new();
    for export in reader {
        let export = export.ok()?;
        if export.kind == ExternalKind::Table {
            continue;
        }
        let name = if export.name == root {
            abi::ROOT_EXPORT
        } else {
            export.name
        };
        let index = match export.kind {
            ExternalKind::Func => shift.function_index(export.index).ok()?,
            _ => export.index,
        };
        section.export(name, shift.export_kind(export.kind).ok()?, index);
    }
    section.export(MEMORY_EXPORT, ExportKind::Memory, 0);
    Some(section)
}
