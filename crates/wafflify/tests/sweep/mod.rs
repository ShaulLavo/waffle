//! A seeded fuzz sweep (S4 §7 G3): wasm-smith programs through a pass and the round-trip
//! oracle.
//!
//! wasm-smith generates a module without imports or memory. The harness then:
//! - imports `wafflify.suspend` and `env.log` as functions 0 and 1, shifting the rest;
//! - adds a memory that only the arena uses, so generated code can't clobber records;
//! - inserts `(call $log (call $suspend arena len))` at seeded points of every body, so sites
//!   land under operands, inside every kind of construct and in dead code;
//! - exports the first exported function as `_start`, and drops table exports and the start
//!   section.
//!
//! Each prepared module goes through a [`Pass`]. A module the pass rejects is counted by rule.
//! Otherwise the oracle runs the input as the reference and the pass's output on both resume
//! paths, and a difference is recorded as a mismatch. Cases whose reference run runs out of fuel,
//! overflows the stack or traps at instantiation, and cases that fork past the oracle's limit,
//! are counted as incomparable. `WAFFLIFY_FUZZ_CASES` and `WAFFLIFY_FUZZ_SEED` widen a local run.

#![allow(dead_code)]

use crate::oracle::{Mismatch, compare, reference};
use arbitrary::Unstructured;
use std::collections::BTreeMap;
use wafflify::abi;
use wasm_encoder::reencode::{Error, Reencode};
use wasm_encoder::{
    CodeSection, ElementSection, EntityType, ExportKind, ExportSection, GlobalSection,
    ImportSection, Instruction, MemorySection, MemoryType, Module, TableSection, TagSection,
    TypeSection, ValType,
};
use wasmparser::{ExternalKind, Operator, Parser, Payload};

const DEFAULT_SEED: u64 = 0x5eed_f00d;
const CASE_BYTES: usize = 4096;
/// The arena sits at address 0 of the injected memory.
pub const ARENA: i32 = 0;
/// Arena sizes: the static arena, and one so small that every capture grows.
const ARENA_LENGTHS: [i32; 2] = [64 * 1024, 64];
const MEMORY_PAGES: u64 = 2;
pub const MEMORY_EXPORT: &str = "memory";
/// The harness's imports, before every generated function.
pub const SUSPEND: u32 = 0;
pub const LOG: u32 = 1;
const IMPORTS: u32 = 2;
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
    /// Compared cases with at least one capture, and the captures they took.
    pub forked: u64,
    pub forks: u64,
    pub rejected: u64,
    /// wasm-smith produced nothing usable.
    pub skipped: u64,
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
        let Ok(generated) = wasm_smith::Module::new(config(), &mut input) else {
            tally.skipped += 1;
            continue;
        };
        let mut shift = Shift {
            random: Random(random.next() | 1),
            arena_length: ARENA_LENGTHS[(case % ARENA_LENGTHS.len() as u64) as usize],
        };
        let Some(wasm) = prepare(&generated.to_bytes(), &mut shift) else {
            tally.skipped += 1;
            continue;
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

/// An LLVM-shaped generator config: exceptions and multi-value, no GC, tail calls, threads or
/// reference types beyond `funcref` tables.
fn config() -> wasm_smith::Config {
    wasm_smith::Config {
        max_imports: 0,
        max_memories: 0,
        max_data_segments: 0,
        export_everything: true,
        min_funcs: 2,
        max_funcs: 10,
        max_instructions: 120,
        max_nesting_depth: 6,
        max_tables: 1,
        max_type_size: 100,
        allow_start_export: false,
        canonicalize_nans: true,
        exceptions_enabled: true,
        gc_enabled: false,
        memory64_enabled: false,
        relaxed_simd_enabled: false,
        threads_enabled: false,
        tail_call_enabled: false,
        reference_types_enabled: false,
        bulk_memory_enabled: false,
        ..wasm_smith::Config::default()
    }
}

/// Re-encodes a generated module with the harness's two imports in front.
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

impl Shift {
    fn fork(&self, function: &mut wasm_encoder::Function) {
        function.instruction(&Instruction::I32Const(ARENA));
        function.instruction(&Instruction::I32Const(self.arena_length));
        function.instruction(&Instruction::Call(SUSPEND));
        function.instruction(&Instruction::Call(LOG));
    }

    fn body(&mut self, body: wasmparser::FunctionBody<'_>) -> Option<wasm_encoder::Function> {
        let mut function = self.new_function_with_parsed_locals(&body).ok()?;
        let mut reader = body.get_operators_reader().ok()?;
        while !reader.eof() {
            let op = reader.read().ok()?;
            if self.random.next().is_multiple_of(FORK_ONE_IN) && !matches!(op, Operator::End) {
                self.fork(&mut function);
            }
            function.instruction(&self.instruction(op).ok()?);
        }
        Some(function)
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

/// The harness's rewrite of a wasm-smith module, or `None` when it has no function to export
/// as `_start`.
fn prepare(bytes: &[u8], shift: &mut Shift) -> Option<Vec<u8>> {
    let mut types = 0;
    let mut root = None;
    for payload in Parser::new(0).parse_all(bytes) {
        match payload.ok()? {
            Payload::TypeSection(reader) => types = reader.count(),
            Payload::ExportSection(reader) => {
                let mut exports = reader.into_iter().filter_map(Result::ok);
                root = exports
                    .find(|export| export.kind == ExternalKind::Func)
                    .map(|export| String::from(export.name));
            }
            _ => {}
        }
    }
    let root = root?;
    let mut out = Module::new();
    let mut code = CodeSection::new();
    let mut memory_written = false;
    for payload in Parser::new(0).parse_all(bytes) {
        let payload = payload.ok()?;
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
                shift.parse_type_section(&mut section, reader).ok()?;
                section
                    .ty()
                    .function([ValType::I32, ValType::I32], [ValType::I32]);
                section.ty().function([ValType::I32], []);
                out.section(&section);
                let mut imports = ImportSection::new();
                let (suspend_type, log_type) = (types, types + 1);
                imports.import(
                    abi::INTRINSIC_MODULE,
                    abi::SUSPEND_IMPORT,
                    EntityType::Function(suspend_type),
                );
                imports.import("env", "log", EntityType::Function(log_type));
                out.section(&imports);
            }
            Payload::FunctionSection(reader) => {
                let mut section = wasm_encoder::FunctionSection::new();
                shift.parse_function_section(&mut section, reader).ok()?;
                out.section(&section);
            }
            Payload::TableSection(reader) => {
                let mut section = TableSection::new();
                shift.parse_table_section(&mut section, reader).ok()?;
                out.section(&section);
            }
            Payload::TagSection(reader) => {
                let mut section = TagSection::new();
                shift.parse_tag_section(&mut section, reader).ok()?;
                out.section(&section);
            }
            Payload::GlobalSection(reader) => {
                let mut section = GlobalSection::new();
                shift.parse_global_section(&mut section, reader).ok()?;
                out.section(&section);
            }
            Payload::ExportSection(reader) => {
                out.section(&exports(reader, &root, shift)?);
            }
            Payload::ElementSection(reader) => {
                let mut section = ElementSection::new();
                shift.parse_element_section(&mut section, reader).ok()?;
                out.section(&section);
            }
            Payload::CodeSectionEntry(body) => {
                code.function(&shift.body(body)?);
            }
            Payload::End(_) => {
                out.section(&code);
            }
            // A start section is rejected, and the harness calls `_start` itself.
            Payload::StartSection { .. } => {}
            Payload::ImportSection(_) | Payload::MemorySection(_) => return None,
            _ => {}
        }
    }
    Some(out.finish())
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
