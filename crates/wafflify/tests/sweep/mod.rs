//! A seeded fuzz sweep (S4 §7 G3): wasm-smith programs through a pass and the round-trip
//! oracle.
//!
//! wasm-smith generates a module with at least one function, every function and global
//! exported, no imports and at most one memory. The harness then:
//! - imports `wafflify.suspend`, `env.log` and `env.log64` as functions 0 to 2, shifting the
//!   rest;
//! - gives the module one memory of [`MEMORY_PAGES`], replacing any it generated. The arena sits
//!   at address 0. Generated loads and stores are confined to the program region above it: the
//!   harness masks each address into `[PROGRAM_BASE, 2 * PROGRAM_BASE)` and each offset below
//!   [`OFFSET_SPAN`], so no access clobbers a record or reaches past the memory's initial
//!   pages, and `memory.size` and `memory.grow` see a memory that never grows. What a program
//!   stores there is under the oracle's memory comparison;
//! - inserts `(call $log (call $suspend arena len))` at seeded points of every body, so sites
//!   land under operands, inside every kind of construct and in dead code, and after each one
//!   logs a seeded numeric local of the function (`$log64`, as its bits). Reading the local
//!   keeps it live across the site, so a value the pass fails to carry through the fork shows
//!   up in the log;
//! - gives each `try_table` a seeded numeric local, writes it a seeded constant at the start of
//!   the body and before each throw or call inside it, and logs it after the end of every block
//!   the `try_table` catches to and after the `try_table` itself. Every other `try_table` that
//!   catches all tags instead starts its body by writing an `i32` local and throwing it with a
//!   tag the harness adds, in one run of instructions the pass can't cut between. A write the
//!   pass loses when an exception unwinds to the handler shows up in the log;
//! - adds `entry`, exported as `_start`. It sets its parameters and every mutable global to
//!   nonzero constants, calls `suspend` over the case's arena, then calls the first exported
//!   function (the root) with those arguments. It calls `suspend` again once the root returns,
//!   and calls the root a second time. A stand-in pass can capture at both calls for real, with
//!   no generated frame under it: one before the program runs and one after it has. The harness
//!   drops table exports and the start section;
//! - names every generated function `f<index>`, and `entry`, in a name section, so the oracle
//!   can tell which function trapped.
//!
//! wasm-smith may still emit an empty import section; the harness drops it. A module it can't
//! use is counted as skipped, by reason.
//!
//! Each prepared module goes through a [`Pass`]. A module the pass rejects is counted by rule.
//! Otherwise the oracle runs the input as the reference and the pass's output on both resume
//! paths, and a difference is recorded as a mismatch. A reference that runs out of fuel,
//! overflows the stack or forks past the oracle's limit is compared up to where it stopped:
//! the output must get as far, logging the same entries and capturing as often.
//! `WAFFLIFY_FUZZ_CASES` and `WAFFLIFY_FUZZ_SEED` widen a local run. Each takes a decimal or
//! `0x`-prefixed hexadecimal number, the form the tally prints its seed in.

#![allow(dead_code)]

pub mod fork_at_entry;

use crate::oracle::{
    Comparison, FUEL_RETRIES_ALLOWED, MEMORY_EXPORT, Mismatch, Suspends, compare_with, reference,
};
use arbitrary::Unstructured;
use std::collections::BTreeMap;
use wafflify::abi;
use wafflify::runtime;
use wasm_encoder::reencode::{Error, Reencode};
use wasm_encoder::{
    CodeSection, ElementSection, EntityType, ExportKind, ExportSection, GlobalSection,
    ImportSection, Instruction, MemArg, MemorySection, MemoryType, Module, NameMap, NameSection,
    TableSection, TagKind, TagSection, TagType, TypeSection, ValType,
};
use wasmparser::{CompositeInnerType, ExternalKind, Operator, Parser, Payload};

pub const DEFAULT_SEED: u64 = 0x5eed_f00d;
/// The variables that size and seed a run.
pub const CASES_VAR: &str = "WAFFLIFY_FUZZ_CASES";
pub const SEED_VAR: &str = "WAFFLIFY_FUZZ_SEED";
const CASE_BYTES: usize = 4096;
/// The arena sits at address 0 of the module's memory.
pub const ARENA: i32 = 0;
/// Arena sizes: the static arena, and the smallest the leaf accepts, whose first chunk holds
/// only a record's trailer, so every capture of more than one record grows a chunk.
const ARENA_LENGTHS: [i32; 2] = [
    abi::STATIC_ARENA_BYTES as i32,
    runtime::MIN_ARENA_BYTES as i32,
];
/// Generated loads and stores reach `[PROGRAM_BASE, 2 * PROGRAM_BASE + OFFSET_SPAN + 16)`,
/// above the largest arena.
const PROGRAM_BASE: i32 = abi::STATIC_ARENA_BYTES as i32;
/// A local the harness stores after a site takes this many bytes.
const STORED_BYTES: i32 = 8;
/// Generated memory offsets are reduced below this.
const OFFSET_SPAN: u64 = 0x8000;
/// The arena and the program region, which ends below 3 pages.
const MEMORY_PAGES: u64 = 3;
/// What `memory.grow` returns when it refuses, as the harness's `memory.grow` always does.
const GROW_REFUSED: i32 = -1;
/// The harness's imports, before every generated function.
pub const SUSPEND: u32 = 0;
/// The name of the harness's `entry` function.
pub const ENTRY: &str = "entry";
/// `entry` sets its `n`th parameter, and the `n`th mutable global, to this plus `n`.
const ENTRY_VALUE: u64 = 0x5eed;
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

    /// Whether the pass's output may call the host's `wafflify.suspend`: only a stand-in that
    /// keeps the import does.
    fn suspends(&self) -> Suspends {
        Suspends::Captured
    }

    /// The most times a faithful run of case `case`'s output may run again with more fuel
    /// before the sweep counts it as too slow.
    fn fuel_retries_allowed(&self, _case: u64) -> u32 {
        FUEL_RETRIES_ALLOWED
    }
}

/// The sweep's size and seed.
#[derive(Clone, Copy, Debug)]
pub struct Sweep {
    pub cases: u64,
    pub seed: u64,
}

impl Sweep {
    /// `default_cases` from the default seed, unless `WAFFLIFY_FUZZ_CASES` or
    /// `WAFFLIFY_FUZZ_SEED` says otherwise. A value that is not a number fails the run.
    pub fn from_env(default_cases: u64) -> Sweep {
        let var =
            |name: &str| std::env::var_os(name).map(|value| value.to_string_lossy().into_owned());
        Sweep::from_vars(default_cases, var).unwrap_or_else(|error| panic!("{error}"))
    }

    /// [`Sweep::from_env`], reading each variable through `var`.
    pub fn from_vars(
        default_cases: u64,
        var: impl Fn(&str) -> Option<String>,
    ) -> Result<Sweep, String> {
        Ok(Sweep {
            cases: var_u64(&var, CASES_VAR, default_cases)?,
            seed: var_u64(&var, SEED_VAR, DEFAULT_SEED)?,
        })
    }
}

/// A decimal or `0x`-prefixed hexadecimal number, or `default` when the variable is unset.
fn var_u64(var: &impl Fn(&str) -> Option<String>, name: &str, default: u64) -> Result<u64, String> {
    let Some(value) = var(name) else {
        return Ok(default);
    };
    let trimmed = value.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"));
    let parsed = match hex {
        Some(digits) => u64::from_str_radix(digits, 16),
        None => trimmed.parse(),
    };
    parsed.map_err(|error| {
        format!("{name}={value:?} is not a decimal or 0x-prefixed hexadecimal number: {error}")
    })
}

#[derive(Default, Debug)]
pub struct Tally {
    /// Prepared modules: generated, with a function to export as `_start`.
    pub prepared: u64,
    /// Prepared modules whose generated code reads and writes memory, and the cases whose
    /// reference run left bytes there for the oracle to compare.
    pub with_memory: u64,
    pub wrote_memory: u64,
    /// Cases both runs finished and matched, with memory compared.
    pub compared: u64,
    /// Cases whose reference couldn't finish, matched up to where it stopped.
    pub prefix: u64,
    /// Locals the reference runs logged after a site.
    pub local_logs: u64,
    /// Compared cases with at least one capture, and the captures they took.
    pub forked: u64,
    pub forks: u64,
    /// Cases whose captures grew arena chunks, so the reference ran again to mirror them.
    pub mirrored: u64,
    pub rejected: u64,
    /// wasm-smith produced nothing usable, by reason.
    pub skipped: u64,
    pub skips: BTreeMap<&'static str, u64>,
    pub rules: BTreeMap<&'static str, u64>,
    pub mismatches: Vec<(u64, Mismatch)>,
    /// Cases whose run matched only after running again with more fuel, and the most retries
    /// one needed.
    pub fuel_retried: u64,
    pub most_fuel_retries: u32,
    /// Cases that needed more fuel retries than the pass allows them, with the retries.
    pub too_slow: Vec<(u64, u32)>,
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
            throw_tag: 0,
        };
        let prepared = wasm_smith::Module::new(config(), &mut input)
            .map_err(|_| Skip::Generator)
            .and_then(|generated| prepare(&generated.to_bytes(), &mut shift));
        let wasm = match prepared {
            Ok(Prepared { wasm, with_memory }) => {
                tally.with_memory += u64::from(with_memory);
                wasm
            }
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
        tally.wrote_memory += u64::from(expected.wrote_memory());
        let compared = match compare_with(&engine, &wasm, &output, &expected, pass.suspends()) {
            Ok(compared) => compared,
            Err(mismatch) => {
                tally.mismatches.push((case, mismatch));
                continue;
            }
        };
        tally.mirrored += u64::from(compared.mirrored);
        let retries = compared.fuel_retries;
        tally.fuel_retried += u64::from(retries > 0);
        tally.most_fuel_retries = tally.most_fuel_retries.max(retries);
        if retries > pass.fuel_retries_allowed(case) {
            tally.too_slow.push((case, retries));
        }
        match compared.comparison {
            Comparison::Matched { forks } => {
                tally.compared += 1;
                tally.forked += u64::from(forks > 0);
                tally.forks += u64::from(forks);
            }
            Comparison::Prefix => tally.prefix += 1,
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
        max_memories: 1,
        max_memory32_bytes: MEMORY_PAGES << runtime::PAGE_SHIFT,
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
    /// A non-empty import section.
    Imports,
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
            Skip::Reencode => "reencode",
        }
    }
}

/// Re-encodes a generated module with the harness's imports in front.
struct Shift {
    random: Random,
    arena_length: i32,
    /// The tag the harness adds after the generated ones, which throws an `i32`.
    throw_tag: u32,
}

impl Reencode for Shift {
    type Error = std::convert::Infallible;

    fn function_index(&mut self, function: u32) -> Result<u32, Error<Self::Error>> {
        Ok(function + IMPORTS)
    }

    fn mem_arg(&mut self, arg: wasmparser::MemArg) -> Result<MemArg, Error<Self::Error>> {
        let mut arg = wasm_encoder::reencode::utils::mem_arg(self, arg)?;
        arg.offset %= OFFSET_SPAN;
        Ok(arg)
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

/// The scratch locals the harness appends to every function, one per type a store can hold.
const SCRATCH: [ValType; 5] = [
    ValType::I32,
    ValType::I64,
    ValType::F32,
    ValType::F64,
    ValType::V128,
];

/// Where a memory access takes its address: on top of the stack, or beneath a value of this
/// type.
enum Access {
    OnTop,
    Beneath(ValType),
}

fn access(op: &Operator<'_>) -> Option<Access> {
    use Operator as O;
    Some(match op {
        O::I32Load { .. }
        | O::I64Load { .. }
        | O::F32Load { .. }
        | O::F64Load { .. }
        | O::I32Load8S { .. }
        | O::I32Load8U { .. }
        | O::I32Load16S { .. }
        | O::I32Load16U { .. }
        | O::I64Load8S { .. }
        | O::I64Load8U { .. }
        | O::I64Load16S { .. }
        | O::I64Load16U { .. }
        | O::I64Load32S { .. }
        | O::I64Load32U { .. }
        | O::V128Load { .. }
        | O::V128Load8x8S { .. }
        | O::V128Load8x8U { .. }
        | O::V128Load16x4S { .. }
        | O::V128Load16x4U { .. }
        | O::V128Load32x2S { .. }
        | O::V128Load32x2U { .. }
        | O::V128Load8Splat { .. }
        | O::V128Load16Splat { .. }
        | O::V128Load32Splat { .. }
        | O::V128Load64Splat { .. }
        | O::V128Load32Zero { .. }
        | O::V128Load64Zero { .. } => Access::OnTop,
        O::I32Store { .. } | O::I32Store8 { .. } | O::I32Store16 { .. } => {
            Access::Beneath(ValType::I32)
        }
        O::I64Store { .. } | O::I64Store8 { .. } | O::I64Store16 { .. } | O::I64Store32 { .. } => {
            Access::Beneath(ValType::I64)
        }
        O::F32Store { .. } => Access::Beneath(ValType::F32),
        O::F64Store { .. } => Access::Beneath(ValType::F64),
        O::V128Store { .. }
        | O::V128Load8Lane { .. }
        | O::V128Load16Lane { .. }
        | O::V128Load32Lane { .. }
        | O::V128Load64Lane { .. }
        | O::V128Store8Lane { .. }
        | O::V128Store16Lane { .. }
        | O::V128Store32Lane { .. }
        | O::V128Store64Lane { .. } => Access::Beneath(ValType::V128),
        _ => return None,
    })
}

/// What the harness emits at the start of a `try_table`'s body.
#[derive(Clone, Copy)]
enum Opening {
    /// Write the local a seeded constant.
    Write((u32, wasmparser::ValType)),
    /// Write the `i32` local a seeded constant and throw it to the `try_table`'s handler.
    Throw((u32, wasmparser::ValType)),
}

/// A construct open in a body being prepared: the local its `try_table` writes, and the locals
/// to log after its end.
#[derive(Default)]
struct Construct {
    written: Option<(u32, wasmparser::ValType)>,
    reads: Vec<(u32, wasmparser::ValType)>,
}

/// Moves the address on top of the stack into the program region.
const CONFINE: [Instruction<'static>; 4] = [
    Instruction::I32Const(PROGRAM_BASE - 1),
    Instruction::I32And,
    Instruction::I32Const(PROGRAM_BASE),
    Instruction::I32Or,
];

impl Shift {
    /// A site, then one of `locals`, the numeric locals with their indices, as its bits: logged
    /// through `$log64`, or stored at a seeded address in the program region so that only the
    /// oracle's memory comparison sees it.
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
        let bits = widen(local, ty).expect("numeric local");
        if self.random.next().is_multiple_of(2) {
            for instruction in &bits {
                function.instruction(instruction);
            }
            function.instruction(&Instruction::Call(LOG64));
            return;
        }
        let slots = (PROGRAM_BASE / STORED_BYTES) as u64;
        let slot = (self.random.next() % slots) as i32;
        function.instruction(&Instruction::I32Const(PROGRAM_BASE + slot * STORED_BYTES));
        for instruction in &bits {
            function.instruction(instruction);
        }
        function.instruction(&Instruction::I64Store(runtime::memarg(0)));
    }

    /// Sets `local` to a seeded constant of its type.
    fn write(
        &mut self,
        function: &mut wasm_encoder::Function,
        (local, ty): (u32, wasmparser::ValType),
    ) {
        let bits = self.random.next();
        let constant = match ty {
            wasmparser::ValType::I32 => Instruction::I32Const(bits as i32),
            wasmparser::ValType::I64 => Instruction::I64Const(bits as i64),
            wasmparser::ValType::F32 => Instruction::F32Const((bits as u16 as f32).into()),
            wasmparser::ValType::F64 => Instruction::F64Const((bits as u32 as f64).into()),
            wasmparser::ValType::V128 => Instruction::V128Const(i128::from(bits as i64)),
            wasmparser::ValType::Ref(_) => return,
        };
        function.instruction(&constant);
        function.instruction(&Instruction::LocalSet(local));
    }

    /// Logs a numeric local through `$log64`, as its bits.
    fn read(function: &mut wasm_encoder::Function, (local, ty): (u32, wasmparser::ValType)) {
        for instruction in widen(local, ty).expect("numeric local") {
            function.instruction(&instruction);
        }
        function.instruction(&Instruction::Call(LOG64));
    }

    /// Tracks `op`'s constructs, and returns what to emit at the start of a `try_table`'s body.
    /// A throw or call inside a `try_table` writes the innermost one's local first.
    fn track(
        &mut self,
        function: &mut wasm_encoder::Function,
        op: &Operator<'_>,
        open: &mut Vec<Construct>,
        locals: &[(u32, wasmparser::ValType)],
    ) -> Option<Opening> {
        match op {
            Operator::TryTable { try_table } => return self.try_table(try_table, open, locals),
            Operator::Block { .. }
            | Operator::Loop { .. }
            | Operator::If { .. }
            | Operator::Try { .. } => open.push(Construct::default()),
            Operator::Throw { .. }
            | Operator::ThrowRef
            | Operator::Call { .. }
            | Operator::CallIndirect { .. } => {
                if let Some(local) = open.iter().rev().find_map(|construct| construct.written) {
                    self.write(function, local);
                }
            }
            _ => {}
        }
        None
    }

    /// Opens a `try_table` with a seeded local, logged after it and after each block it catches
    /// to. One that catches every tag throws, every other time, at the start of its body.
    fn try_table(
        &mut self,
        try_table: &wasmparser::TryTable,
        open: &mut Vec<Construct>,
        locals: &[(u32, wasmparser::ValType)],
    ) -> Option<Opening> {
        let catches_all = try_table.catches.iter().any(|catch| {
            matches!(
                catch,
                wasmparser::Catch::All { .. } | wasmparser::Catch::AllRef { .. }
            )
        });
        let words: Vec<(u32, wasmparser::ValType)> = locals
            .iter()
            .filter(|(_, ty)| *ty == wasmparser::ValType::I32)
            .copied()
            .collect();
        let throws = catches_all && !words.is_empty() && self.random.next().is_multiple_of(2);
        let (choices, opening): (&[_], fn(_) -> Opening) = if throws {
            (&words, Opening::Throw)
        } else {
            (locals, Opening::Write)
        };
        if choices.is_empty() {
            open.push(Construct::default());
            return None;
        }
        let local = choices[(self.random.next() % choices.len() as u64) as usize];
        for catch in &try_table.catches {
            let label = match catch {
                wasmparser::Catch::One { label, .. }
                | wasmparser::Catch::OneRef { label, .. }
                | wasmparser::Catch::All { label }
                | wasmparser::Catch::AllRef { label } => *label as usize,
            };
            if let Some(target) = open.len().checked_sub(label + 1) {
                open[target].reads.push(local);
            }
        }
        open.push(Construct {
            written: Some(local),
            reads: vec![local],
        });
        Some(opening(local))
    }

    /// Writes an `i32` local a seeded constant and throws it with the harness's tag, in one run
    /// of instructions that keeps a value on the stack from the write to the throw.
    fn throw(&mut self, function: &mut wasm_encoder::Function, local: u32) {
        function.instruction(&Instruction::I32Const(self.random.next() as i32));
        function.instruction(&Instruction::LocalTee(local));
        function.instruction(&Instruction::Throw(self.throw_tag));
    }

    /// `op`, with its address confined to the program region and the memory's size fixed.
    /// `scratch` is the first scratch local, which holds a stored value while its address is
    /// confined.
    fn confined(
        &mut self,
        function: &mut wasm_encoder::Function,
        op: Operator<'_>,
        scratch: u32,
    ) -> Result<(), Skip> {
        if let Operator::MemorySize { .. } = op {
            function.instruction(&Instruction::I32Const(MEMORY_PAGES as i32));
            return Ok(());
        }
        if let Operator::MemoryGrow { .. } = op {
            function.instruction(&Instruction::Drop);
            function.instruction(&Instruction::I32Const(GROW_REFUSED));
            return Ok(());
        }
        let access = access(&op);
        let held = match access {
            Some(Access::Beneath(ty)) => SCRATCH.iter().position(|scratch| *scratch == ty),
            _ => None,
        };
        let held = held.map(|index| scratch + index as u32);
        if let Some(local) = held {
            function.instruction(&Instruction::LocalSet(local));
        }
        if access.is_some() {
            for instruction in &CONFINE {
                function.instruction(instruction);
            }
        }
        if let Some(local) = held {
            function.instruction(&Instruction::LocalGet(local));
        }
        let instruction = self.instruction(op).map_err(|_| Skip::Reencode)?;
        function.instruction(&instruction);
        Ok(())
    }

    fn body(
        &mut self,
        body: wasmparser::FunctionBody<'_>,
        params: &[wasmparser::ValType],
    ) -> Result<wasm_encoder::Function, Skip> {
        let mut types = params.to_vec();
        let mut groups = Vec::new();
        for local in body.get_locals_reader().map_err(|_| Skip::Reencode)? {
            let (count, ty) = local.map_err(|_| Skip::Reencode)?;
            types.extend(core::iter::repeat_n(ty, count as usize));
            groups.push((count, self.val_type(ty).map_err(|_| Skip::Reencode)?));
        }
        let scratch = types.len() as u32;
        groups.extend(SCRATCH.iter().map(|ty| (1, *ty)));
        let mut function = wasm_encoder::Function::new(groups);
        let locals: Vec<(u32, wasmparser::ValType)> = (0u32..)
            .zip(types)
            .filter(|(_, ty)| !matches!(ty, wasmparser::ValType::Ref(_)))
            .collect();
        let mut open = Vec::new();
        let mut reader = body.get_operators_reader().map_err(|_| Skip::Reencode)?;
        while !reader.eof() {
            let op = reader.read().map_err(|_| Skip::Reencode)?;
            if self.random.next().is_multiple_of(FORK_ONE_IN) && !matches!(op, Operator::End) {
                self.fork(&mut function, &locals);
            }
            let operator = Tracked {
                open: &mut open,
                locals: &locals,
                scratch,
            };
            self.operator(&mut function, op, operator)?;
        }
        Ok(function)
    }

    /// `op`, confined, with the `try_table` writes before it, the opening of a `try_table`'s
    /// body after it, and the reads after a construct's end.
    fn operator(
        &mut self,
        function: &mut wasm_encoder::Function,
        op: Operator<'_>,
        tracked: Tracked<'_>,
    ) -> Result<(), Skip> {
        let ends = matches!(op, Operator::End | Operator::Delegate { .. });
        let opening = self.track(function, &op, tracked.open, tracked.locals);
        self.confined(function, op, tracked.scratch)?;
        match opening {
            Some(Opening::Write(local)) => self.write(function, local),
            Some(Opening::Throw((local, _))) => self.throw(function, local),
            None => {}
        }
        let closed = if ends { tracked.open.pop() } else { None };
        for local in closed.map(|construct| construct.reads).unwrap_or_default() {
            Self::read(function, local);
        }
        Ok(())
    }
}

/// What preparing one operator reads besides it: the open constructs, the function's numeric
/// locals and its first scratch local.
struct Tracked<'t> {
    open: &'t mut Vec<Construct>,
    locals: &'t [(u32, wasmparser::ValType)],
    scratch: u32,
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
    /// Each type's parameters and how many results it has, by type index; empty for a type
    /// that is not a function's.
    params: Vec<Vec<wasmparser::ValType>>,
    results: Vec<u32>,
    /// Each defined function's type index.
    functions: Vec<u32>,
    /// The first exported function: its export name and its index.
    root: (String, u32),
    /// The mutable globals, by index.
    globals: Vec<(u32, wasmparser::ValType)>,
    /// Whether the module generated a memory, and so code that may use it.
    with_memory: bool,
    /// How many tags the module defines.
    tags: u32,
}

/// Each type's parameters, and how many results it has.
type Signatures = (Vec<Vec<wasmparser::ValType>>, Vec<u32>);

fn function_params(reader: wasmparser::TypeSectionReader<'_>) -> Result<Signatures, Skip> {
    let (mut params, mut results) = (Vec::new(), Vec::new());
    for group in reader {
        let group = group.map_err(|_| Skip::Reencode)?;
        for sub in group.into_types() {
            let CompositeInnerType::Func(ty) = &sub.composite_type.inner else {
                params.push(Vec::new());
                results.push(0);
                continue;
            };
            params.push(ty.params().to_vec());
            results.push(ty.results().len() as u32);
        }
    }
    Ok((params, results))
}

fn first_function_export(reader: wasmparser::ExportSectionReader<'_>) -> Option<(String, u32)> {
    let mut exports = reader.into_iter().filter_map(Result::ok);
    exports
        .find(|export| export.kind == ExternalKind::Func)
        .map(|export| (String::from(export.name), export.index))
}

/// The mutable globals in a global section, by index.
fn mutable_globals(
    reader: wasmparser::GlobalSectionReader<'_>,
) -> Result<Vec<(u32, wasmparser::ValType)>, Skip> {
    let mut globals = Vec::new();
    for (index, global) in (0u32..).zip(reader) {
        let ty = global.map_err(|_| Skip::Reencode)?.ty;
        if ty.mutable {
            globals.push((index, ty.content_type));
        }
    }
    Ok(globals)
}

fn survey(bytes: &[u8]) -> Result<Survey, Skip> {
    let mut signatures = None;
    let mut functions = Vec::new();
    let mut root = None;
    let mut globals = Vec::new();
    let mut with_memory = false;
    let mut tags = 0;
    for payload in Parser::new(0).parse_all(bytes) {
        match payload.map_err(|_| Skip::Reencode)? {
            Payload::TypeSection(reader) => signatures = Some(function_params(reader)?),
            Payload::FunctionSection(reader) => {
                let types: Result<Vec<u32>, _> = reader.into_iter().collect();
                functions = types.map_err(|_| Skip::Reencode)?;
            }
            Payload::ImportSection(reader) if reader.count() > 0 => return Err(Skip::Imports),
            Payload::MemorySection(reader) => with_memory = reader.count() > 0,
            Payload::TagSection(reader) => tags = reader.count(),
            Payload::GlobalSection(reader) => globals = mutable_globals(reader)?,
            Payload::ExportSection(reader) => root = first_function_export(reader),
            _ => {}
        }
    }
    let (params, results) = signatures.ok_or(Skip::NoTypes)?;
    Ok(Survey {
        params,
        results,
        functions,
        root: root.ok_or(Skip::NoRoot)?,
        globals,
        with_memory,
        tags,
    })
}

/// A module the harness prepared.
pub struct Prepared {
    pub wasm: Vec<u8>,
    pub with_memory: bool,
}

/// The harness's rewrite of a wasm-smith module.
fn prepare(bytes: &[u8], shift: &mut Shift) -> Result<Prepared, Skip> {
    let survey = survey(bytes)?;
    let types = survey.params.len() as u32;
    // The harness's tag throws an `i32`, as `$log` takes one.
    let throw_type = types + 1;
    shift.throw_tag = survey.tags;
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
            if !matches!(payload, Payload::TagSection(_)) {
                out.section(&throw_tag(TagSection::new(), throw_type));
            }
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
                section.function(survey.functions[survey.root.1 as usize]);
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
                out.section(&throw_tag(section, throw_type));
            }
            Payload::GlobalSection(reader) => {
                let mut section = GlobalSection::new();
                shift
                    .parse_global_section(&mut section, reader)
                    .map_err(|_| Skip::Reencode)?;
                out.section(&section);
            }
            Payload::ExportSection(reader) => {
                let entry = IMPORTS + survey.functions.len() as u32;
                out.section(&exports(reader, entry, shift).ok_or(Skip::Reencode)?);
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
                let root = survey.root.1;
                let ty = survey.functions[root as usize] as usize;
                let params = &survey.params[ty];
                let calls = EntryCalls {
                    root: root + IMPORTS,
                    params: params.len() as u32,
                    results: survey.results[ty],
                    arena_length: shift.arena_length,
                };
                code.function(&entry(&calls, &entry_prefix(params, &survey.globals)));
                out.section(&code);
                out.section(&names(defined as u32));
            }
            // The harness's memory replaces a generated one. A start section is rejected, and
            // the harness calls `_start` itself. The survey refused a non-empty import section.
            _ => {}
        }
    }
    Ok(Prepared {
        wasm: out.finish(),
        with_memory: survey.with_memory,
    })
}

/// `section` with the harness's tag of type `ty` appended.
fn throw_tag(mut section: TagSection, ty: u32) -> TagSection {
    section.tag(TagType {
        kind: TagKind::Exception,
        func_type_idx: ty,
    });
    section
}

/// A nonzero constant of `ty` for the `index`th value `entry` sets, or `None` for a reference.
fn entry_value(ty: wasmparser::ValType, index: u32) -> Option<Instruction<'static>> {
    let value = ENTRY_VALUE + u64::from(index);
    Some(match ty {
        wasmparser::ValType::I32 => Instruction::I32Const(value as i32),
        wasmparser::ValType::I64 => Instruction::I64Const(value as i64),
        wasmparser::ValType::F32 => Instruction::F32Const((value as f32).into()),
        wasmparser::ValType::F64 => Instruction::F64Const((value as f64).into()),
        wasmparser::ValType::V128 => Instruction::V128Const(i128::from(value)),
        wasmparser::ValType::Ref(_) => return None,
    })
}

/// What `entry` runs before its first `suspend` call: it sets each of its `params`, then each
/// of the mutable `globals`, to a nonzero constant. A fork there carries values the module's
/// initial state lacks.
pub fn entry_prefix(
    params: &[wasmparser::ValType],
    globals: &[(u32, wasmparser::ValType)],
) -> Vec<Instruction<'static>> {
    let mut prefix = Vec::new();
    for (local, ty) in (0u32..).zip(params) {
        let Some(value) = entry_value(*ty, local) else {
            continue;
        };
        prefix.extend([value, Instruction::LocalSet(local)]);
    }
    for (index, ty) in globals {
        let Some(value) = entry_value(*ty, *index) else {
            continue;
        };
        prefix.extend([value, Instruction::GlobalSet(*index)]);
    }
    prefix
}

/// The calls `entry` makes: the root, with how many parameters and results it has, and the
/// arena length `entry` passes `suspend`.
struct EntryCalls {
    root: u32,
    params: u32,
    results: u32,
    arena_length: i32,
}

impl EntryCalls {
    fn suspend(&self, function: &mut wasm_encoder::Function) {
        function.instruction(&Instruction::I32Const(ARENA));
        function.instruction(&Instruction::I32Const(self.arena_length));
        function.instruction(&Instruction::Call(SUSPEND));
        function.instruction(&Instruction::Drop);
    }

    fn root(&self, function: &mut wasm_encoder::Function) {
        for param in 0..self.params {
            function.instruction(&Instruction::LocalGet(param));
        }
        function.instruction(&Instruction::Call(self.root));
    }
}

/// `entry`: runs `prefix`, forks over the case's arena and calls the root with its parameters,
/// discarding the results. Then it forks again and calls the root once more.
fn entry(calls: &EntryCalls, prefix: &[Instruction<'_>]) -> wasm_encoder::Function {
    let mut function = wasm_encoder::Function::new([]);
    for instruction in prefix {
        function.instruction(instruction);
    }
    calls.suspend(&mut function);
    calls.root(&mut function);
    for _ in 0..calls.results {
        function.instruction(&Instruction::Drop);
    }
    calls.suspend(&mut function);
    calls.root(&mut function);
    function.instruction(&Instruction::End);
    function
}

/// Names each of `defined` generated functions `f<index>`, by its index before the shift, and
/// `entry` after them.
fn names(defined: u32) -> NameSection {
    let mut map = NameMap::new();
    for function in 0..defined {
        map.append(function + IMPORTS, &format!("f{function}"));
    }
    map.append(defined + IMPORTS, ENTRY);
    let mut section = NameSection::new();
    section.functions(&map);
    section
}

/// The generated exports with tables dropped (an exported table is rejected), `entry` as
/// `_start`, and the memory. A generated export that would collide with `_start` or `memory` is
/// dropped.
fn exports(
    reader: wasmparser::ExportSectionReader<'_>,
    entry: u32,
    shift: &mut Shift,
) -> Option<ExportSection> {
    let mut section = ExportSection::new();
    for export in reader {
        let export = export.ok()?;
        let reserved = [abi::ROOT_EXPORT, MEMORY_EXPORT].contains(&export.name);
        if export.kind == ExternalKind::Table || reserved {
            continue;
        }
        let index = match export.kind {
            ExternalKind::Func => shift.function_index(export.index).ok()?,
            _ => export.index,
        };
        section.export(export.name, shift.export_kind(export.kind).ok()?, index);
    }
    section.export(abi::ROOT_EXPORT, ExportKind::Func, entry);
    section.export(MEMORY_EXPORT, ExportKind::Memory, 0);
    Some(section)
}
