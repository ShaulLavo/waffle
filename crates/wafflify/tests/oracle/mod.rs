//! The fresh-instance round-trip oracle (S4 §7 G2b).
//!
//! The reference run executes the untransformed module with a host `wafflify.suspend` that
//! counts its calls, records its arena and returns [`abi::suspend::RESUMED`], the value the leaf
//! returns on resume. The transformed run drives only the ABI exports of §4.6: it calls `_start`,
//! and each time the instance ends CAPTURED it either rewinds the same instance (the parent's
//! path) or instantiates the module again, grows the fresh memory to the parent's size, copies
//! the parent's memory into it and rewinds there (the child's path).
//!
//! When the reference run finishes, each transformed run must:
//! - capture once per reference `suspend` call;
//! - log the same values and return the same results;
//! - end the same way: a trap must have the same trap code in a function of the same name;
//! - leave the same exported globals, other than the pass's own;
//! - leave the same linear memory, with every arena the program passed to `suspend` zeroed and
//!   the pages of grown arena chunks removed. When the program grew memory after the arena did,
//!   its pages sit at other addresses in the two runs, and the case is incomparable.
//!
//! When the reference can't finish (it ran out of fuel, overflowed the native stack or called
//! `suspend` more than [`MAX_FORKS`] times), the logs must agree up to where the shorter run
//! stopped, and a transformed run that finished must have logged at least as much.
//!
//! Either way, a transformed run is a mismatch when it traps inside a function the pass
//! generated (named with [`runtime::GENERATED_PREFIX`]), or ends while the pass's mode is CAPTURE
//! or REWIND: no program code runs while frames unwind or rewind, so such an end is the pass's.
//! The oracle can't place a trap more finely than that. A pass trap inside a program function,
//! after the leaf has returned and with the code of the reference run's trap, goes unnoticed.
//!
//! A same-instance rewind can hide state the module failed to save: globals and anything else
//! outside linear memory survive in the old instance. The fresh instance starts from the module's
//! initial state, so only what the arena carries comes back.

#![allow(dead_code)]

use core::ops::Range;
use std::collections::BTreeSet;
use wafflify::abi::{self, Mode, chunk, header};
use wafflify::runtime::{self, PAGE_BYTES, PAGE_SHIFT};
use wasmtime::{
    Config, Engine, Extern, Instance, Linker, Module, Store, Trap, Val, ValType, WasmBacktrace,
};

/// Fuel for the reference run, so a generated program that loops forever ends.
pub const FUEL: u64 = 2_000_000;
/// The transformed run executes more instructions for the same work.
pub const TRANSFORMED_FUEL: u64 = 8 * FUEL;
/// Fuel for a transformed run compared by prefix with a reference that couldn't finish. Any
/// amount keeps the comparison sound; this much reaches past most references' logs.
pub const PREFIX_FUEL: u64 = 2 * FUEL;
/// The most captures one run may take.
pub const MAX_FORKS: u32 = 64;
/// The most log entries a run records. Later ones are only counted, so a program that loops
/// and logs costs a count, not a string per iteration.
pub const MAX_LOGS: usize = 4096;
pub const MEMORY_EXPORT: &str = "memory";

/// How the transformed run resumes after each capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resume {
    /// Rewind the instance that captured.
    SameInstance,
    /// Copy memory into a new instance and rewind that one.
    FreshInstance,
}

/// Where a run trapped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trapped {
    /// The trap code, or `None` for an error that is not a trap.
    pub code: Option<Trap>,
    /// The innermost Wasm frame's function, by its name-section name.
    pub function: Option<String>,
}

impl Trapped {
    fn from_error(error: &wasmtime::Error) -> Trapped {
        let function = error
            .downcast_ref::<WasmBacktrace>()
            .and_then(|trace| trace.frames().first())
            .and_then(|frame| frame.func_name())
            .map(String::from);
        Trapped {
            code: error.downcast_ref::<Trap>().copied(),
            function,
        }
    }

    /// Whether the trap is inside code the pass generated.
    pub fn in_generated_code(&self) -> bool {
        self.function
            .as_deref()
            .is_some_and(|name| name.starts_with(runtime::GENERATED_PREFIX))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum End {
    Returned(Vec<String>),
    Trapped(Trapped),
    /// Ran out of fuel: in the reference run, the case proves nothing.
    OutOfFuel,
    /// The native stack overflowed. Transformed frames are larger, so the point differs.
    StackOverflow,
    /// The arena could not grow.
    Exhausted,
    /// The program kept forking past [`MAX_FORKS`].
    ForkLimit,
}

impl End {
    /// Whether the run reached the end of the program: it returned or trapped there.
    pub fn finished(&self) -> bool {
        matches!(self, End::Returned(_) | End::Trapped(_))
    }
}

/// Linear memory at the end of a run.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Snapshot(Vec<u8>);

impl core::fmt::Debug for Snapshot {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(formatter, "Snapshot({} bytes)", self.0.len())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Outcome {
    /// The first [`MAX_LOGS`] entries, and how many there were in all.
    pub logs: Vec<String>,
    pub log_count: u64,
    pub end: End,
    /// Exported globals other than the pass's, by name, at the end of the run.
    pub globals: Vec<(String, String)>,
    pub memory: Snapshot,
    /// The arenas the program passed to `wafflify.suspend`.
    pub arenas: Vec<Range<usize>>,
    /// Calls the host's `wafflify.suspend` answered. A transformed module has none: the leaf
    /// replaces the import.
    pub suspends: u32,
    pub forks: u32,
    /// Memory size in pages after each capture.
    pub pages: Vec<u64>,
    /// The arena header's generation after each capture.
    pub generations: Vec<u32>,
    /// Pages of the grown arena chunks the transformed run's captures and spare list held.
    pub chunk_pages: BTreeSet<usize>,
    /// The pass's mode when the transformed run ended, when it could be read.
    pub final_mode: Option<u32>,
}

/// What the oracle compares, apart from memory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Observed {
    pub logs: Vec<String>,
    pub log_count: u64,
    pub end: End,
    pub globals: Vec<(String, String)>,
}

impl Outcome {
    fn failed(error: &wasmtime::Error) -> Outcome {
        Outcome {
            logs: Vec::new(),
            log_count: 0,
            end: End::Trapped(Trapped::from_error(error)),
            globals: Vec::new(),
            memory: Snapshot::default(),
            arenas: Vec::new(),
            suspends: 0,
            forks: 0,
            pages: Vec::new(),
            generations: Vec::new(),
            chunk_pages: BTreeSet::new(),
            final_mode: None,
        }
    }

    pub fn observed(&self) -> Observed {
        Observed {
            logs: self.logs.clone(),
            log_count: self.log_count,
            end: self.end.clone(),
            globals: self.globals.clone(),
        }
    }

    /// Whether the run left a non-zero byte in memory outside its arenas.
    pub fn wrote_memory(&self) -> bool {
        self.program_memory(&self.arenas)
            .is_some_and(|bytes| bytes.iter().any(|byte| *byte != 0))
    }

    /// Memory with the grown chunks' pages removed and every arena in `arenas` zeroed, or
    /// `None` when a page the program grew lies above a chunk page.
    fn program_memory(&self, arenas: &[Range<usize>]) -> Option<Vec<u8>> {
        let page = PAGE_BYTES as usize;
        let pages = self.memory.0.len() / page;
        let chunks: Vec<usize> = self.chunk_pages.range(..pages).copied().collect();
        let program_pages = pages - chunks.len();
        if chunks.iter().any(|&chunk| chunk < program_pages) {
            return None;
        }
        let mut bytes = self.memory.0[..program_pages * page].to_vec();
        for arena in arenas {
            let end = arena.end.min(bytes.len());
            let start = arena.start.min(end);
            bytes[start..end].fill(0);
        }
        Some(bytes)
    }
}

/// Why a transformed run differs from the reference run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// The logs, the results, the trap or the exported globals differ.
    Observed,
    /// Linear memory differs at this address, outside the arena and its chunks.
    Memory { address: usize },
    /// A trap inside a function the pass generated.
    GeneratedTrap,
    /// The run ended while the pass's mode was CAPTURE or REWIND.
    Unfinished { mode: u32 },
    /// The run captured `actual` times, where the reference called `suspend` `expected` times.
    Forks { expected: u32, actual: u32 },
    /// The reference couldn't finish, and the logs disagree before either run stopped.
    Prefix,
}

/// A transformed run that differs from the reference run.
#[derive(Debug)]
pub struct Mismatch {
    pub resume: Resume,
    pub reason: Reason,
    pub expected: Box<Observed>,
    pub actual: Box<Observed>,
}

/// What a comparison could establish.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Comparison {
    /// Both runs finished and agree, after this many captures on each path.
    Matched { forks: u32 },
    /// The reference couldn't finish, and the logs agree as far as both runs got.
    Prefix,
    /// The program grew memory after the arena did, so its pages sit at other addresses.
    Incomparable,
}

#[derive(Default)]
pub struct Host {
    logs: Vec<String>,
    log_count: u64,
    arenas: Vec<Range<usize>>,
    suspends: u32,
}

impl Host {
    fn log(&mut self, entry: impl FnOnce() -> String) {
        self.log_count += 1;
        if self.logs.len() < MAX_LOGS {
            self.logs.push(entry());
        }
    }
}

/// The engine both runs use: fuel, so generated programs end, and exception handling.
pub fn engine() -> Engine {
    let mut config = Config::new();
    config.consume_fuel(true);
    config.wasm_exceptions(true);
    config.wasm_gc(true);
    config.wasm_function_references(true);
    Engine::new(&config).expect("engine")
}

/// The host imports: `env.log`, `env.log64` and `env.logf64` record their argument, and
/// `wafflify.suspend` counts its calls, records its arena and returns
/// [`abi::suspend::RESUMED`].
pub fn linker(engine: &Engine) -> Linker<Host> {
    let mut linker = Linker::new(engine);
    linker
        .func_wrap(
            "env",
            "log",
            |mut caller: wasmtime::Caller<'_, Host>, value: i32| {
                caller.data_mut().log(|| format!("i32 {value}"));
            },
        )
        .expect("log");
    linker
        .func_wrap(
            "env",
            "log64",
            |mut caller: wasmtime::Caller<'_, Host>, value: i64| {
                caller.data_mut().log(|| format!("i64 {value}"));
            },
        )
        .expect("log64");
    linker
        .func_wrap(
            "env",
            "logf64",
            |mut caller: wasmtime::Caller<'_, Host>, value: f64| {
                caller
                    .data_mut()
                    .log(|| format!("f64 {:#x}", value.to_bits()));
            },
        )
        .expect("logf64");
    linker
        .func_wrap(
            abi::INTRINSIC_MODULE,
            abi::SUSPEND_IMPORT,
            |mut caller: wasmtime::Caller<'_, Host>, arena: i32, len: i32| {
                let host = caller.data_mut();
                host.suspends += 1;
                let start = arena as u32 as usize;
                let range = start..start.saturating_add(len as u32 as usize);
                if !host.arenas.contains(&range) {
                    host.arenas.push(range);
                }
                abi::suspend::RESUMED as i32
            },
        )
        .expect("suspend");
    linker
}

fn render(value: &Val) -> String {
    match value {
        Val::I32(value) => format!("i32 {value}"),
        Val::I64(value) => format!("i64 {value}"),
        Val::F32(bits) => format!("f32 {bits:#x}"),
        Val::F64(bits) => format!("f64 {bits:#x}"),
        Val::V128(bits) => format!("v128 {:#x}", bits.as_u128()),
        other => format!("{other:?}"),
    }
}

fn zero(ty: &ValType) -> Val {
    Val::default_for_ty(ty).unwrap_or(Val::I32(0))
}

struct Run {
    store: Store<Host>,
    instance: Instance,
}

impl Run {
    fn new(engine: &Engine, module: &Module, host: Host, fuel: u64) -> wasmtime::Result<Run> {
        let mut store = Store::new(engine, host);
        store.set_fuel(fuel)?;
        let instance = linker(engine).instantiate(&mut store, module)?;
        Ok(Run { store, instance })
    }

    fn memory(&mut self) -> wasmtime::Memory {
        self.instance
            .get_memory(&mut self.store, MEMORY_EXPORT)
            .expect("memory export")
    }

    /// Calls `_start` with zero arguments and renders its results.
    fn start(&mut self) -> Result<Vec<String>, End> {
        let start = self
            .instance
            .get_func(&mut self.store, abi::ROOT_EXPORT)
            .expect("_start");
        let ty = start.ty(&self.store);
        let params: Vec<Val> = ty.params().map(|ty| zero(&ty)).collect();
        let mut results: Vec<Val> = ty.results().map(|ty| zero(&ty)).collect();
        match start.call(&mut self.store, &params, &mut results) {
            Ok(()) => Ok(results.iter().map(render).collect()),
            Err(_) if self.store.get_fuel().unwrap_or(0) == 0 => Err(End::OutOfFuel),
            Err(error) if error.downcast_ref::<Trap>() == Some(&Trap::StackOverflow) => {
                Err(End::StackOverflow)
            }
            Err(error) => Err(End::Trapped(Trapped::from_error(&error))),
        }
    }

    fn pages(&mut self) -> u64 {
        let memory = self.memory();
        memory.size(&self.store)
    }

    /// A `u32` of memory, or `None` past its end.
    fn read_u32(&mut self, address: u32) -> Option<u32> {
        let memory = self.memory();
        let mut bytes = [0; 4];
        memory
            .read(&self.store, address as usize, &mut bytes)
            .ok()?;
        Some(u32::from_le_bytes(bytes))
    }

    fn call_i32(&mut self, name: &str) -> i32 {
        self.instance
            .get_typed_func::<(), i32>(&mut self.store, name)
            .expect(name)
            .call(&mut self.store, ())
            .expect(name)
    }

    /// The pass's mode, unless the run has no fuel left to ask.
    fn mode(&mut self) -> Option<u32> {
        let state = self
            .instance
            .get_typed_func::<(), i32>(&mut self.store, abi::STATE_EXPORT)
            .ok()?;
        state.call(&mut self.store, ()).ok().map(|mode| mode as u32)
    }

    fn rewind(&mut self, arena: i32) -> Result<(), End> {
        self.instance
            .get_typed_func::<i32, ()>(&mut self.store, abi::REWIND_EXPORT)
            .expect("rewind")
            .call(&mut self.store, arena)
            .map_err(|error| End::Trapped(Trapped::from_error(&error)))
    }

    /// Adds the pages of the chunk at `base`, by its header's capacity.
    fn add_chunk(&mut self, base: u32, pages: &mut BTreeSet<usize>) -> Option<()> {
        let capacity = self.read_u32(base + chunk::CAPACITY)?;
        let first = base >> PAGE_SHIFT;
        let last = (u64::from(base) + u64::from(capacity).max(1) - 1) >> PAGE_SHIFT;
        pages.extend(first as usize..=last as usize);
        Some(())
    }

    /// Follows the links at `link` offset from `base` until a zero or `stop`, adding each chunk.
    /// The walk is bounded by the memory's page count, so a corrupt cycle ends it.
    fn walk(&mut self, mut base: u32, link: u32, stop: u32, pages: &mut BTreeSet<usize>) {
        let mut steps = self.pages();
        while base != 0 && base != stop && steps > 0 {
            if self.add_chunk(base, pages).is_none() {
                return;
            }
            base = self.read_u32(base + link).unwrap_or(0);
            steps -= 1;
        }
    }

    /// The grown chunks reachable from the arena header: the captured chain and the spare list.
    fn chunks(&mut self, arena: u32, pages: &mut BTreeSet<usize>) {
        let first = self.read_u32(arena + header::FIRST_CHUNK_BASE).unwrap_or(0);
        let top = self.read_u32(arena + header::TOP_CHUNK_BASE).unwrap_or(0);
        self.walk(top, chunk::PREVIOUS_BASE, first, pages);
        let spare = self.read_u32(arena + header::SPARE_HEAD).unwrap_or(0);
        self.walk(spare, chunk::NEXT_SPARE, first, pages);
    }

    /// A new instance with this one's memory, its host state and its remaining fuel.
    fn fork(mut self, engine: &Engine, module: &Module) -> Run {
        let fuel = self.store.get_fuel().unwrap_or(0);
        let host = core::mem::take(self.store.data_mut());
        let bytes = self.memory().data(&self.store).to_vec();
        let mut child = Run::new(engine, module, host, fuel).expect("child instance");
        let child_memory = child.memory();
        let pages =
            (bytes.len() - child_memory.data_size(&child.store)) as u64 / u64::from(PAGE_BYTES);
        child_memory
            .grow(&mut child.store, pages)
            .expect("grow child");
        child_memory
            .data_mut(&mut child.store)
            .copy_from_slice(&bytes);
        child
    }

    /// The exported globals other than the pass's, sorted by name.
    fn globals(&mut self) -> Vec<(String, String)> {
        let exports: Vec<(String, wasmtime::Global)> = self
            .instance
            .exports(&mut self.store)
            .filter_map(|export| {
                let name = String::from(export.name());
                match export.into_extern() {
                    Extern::Global(global) => Some((name, global)),
                    _ => None,
                }
            })
            .collect();
        let mut globals: Vec<(String, String)> = exports
            .into_iter()
            .filter(|(name, _)| !abi::PASS_EXPORTS.contains(&name.as_str()))
            .map(|(name, global)| (name, render(&global.get(&mut self.store))))
            .collect();
        globals.sort();
        globals
    }

    fn finish(mut self, end: End, captures: Captures) -> Outcome {
        let globals = self.globals();
        let memory = Snapshot(self.memory().data(&self.store).to_vec());
        let host = self.store.data_mut();
        Outcome {
            logs: core::mem::take(&mut host.logs),
            log_count: host.log_count,
            end,
            globals,
            memory,
            arenas: core::mem::take(&mut host.arenas),
            suspends: host.suspends,
            forks: captures.forks,
            pages: captures.pages,
            generations: captures.generations,
            chunk_pages: captures.chunk_pages,
            final_mode: captures.final_mode,
        }
    }
}

/// What the transformed run learns at each capture.
#[derive(Default)]
struct Captures {
    forks: u32,
    pages: Vec<u64>,
    generations: Vec<u32>,
    chunk_pages: BTreeSet<usize>,
    final_mode: Option<u32>,
}

/// Runs the untransformed module.
pub fn reference(engine: &Engine, wasm: &[u8]) -> Outcome {
    let module = Module::new(engine, wasm).expect("reference module");
    let mut run = match Run::new(engine, &module, Host::default(), FUEL) {
        Ok(run) => run,
        Err(error) => return Outcome::failed(&error),
    };
    let end = match run.start() {
        Ok(results) => End::Returned(results),
        Err(end) => end,
    };
    run.finish(end, Captures::default())
}

/// Runs the transformed module, resuming every capture.
pub fn transformed(engine: &Engine, wasm: &[u8], resume: Resume) -> Outcome {
    transformed_with_fuel(engine, wasm, resume, TRANSFORMED_FUEL)
}

fn transformed_with_fuel(engine: &Engine, wasm: &[u8], resume: Resume, fuel: u64) -> Outcome {
    let module = Module::new(engine, wasm).expect("transformed module");
    let mut run = match Run::new(engine, &module, Host::default(), fuel) {
        Ok(run) => run,
        Err(error) => return Outcome::failed(&error),
    };
    let mut captures = Captures::default();
    let mut arena = None;
    let end = loop {
        let results = match run.start() {
            Ok(results) => results,
            Err(end) => break end,
        };
        let state = run.call_i32(abi::STATE_EXPORT) as u32;
        if state == Mode::Failed.value() {
            break End::Exhausted;
        }
        if state != Mode::Captured.value() {
            break End::Returned(results);
        }
        if captures.forks == MAX_FORKS {
            break End::ForkLimit;
        }
        captures.forks += 1;
        captures.pages.push(run.pages());
        let base = run.call_i32(abi::ARENA_EXPORT);
        let generation = run.read_u32(base as u32 + header::GENERATION);
        captures.generations.push(generation.unwrap_or(0));
        run.chunks(base as u32, &mut captures.chunk_pages);
        arena = Some(base as u32);
        if resume == Resume::FreshInstance {
            run = run.fork(engine, &module);
        }
        if let Err(end) = run.rewind(base) {
            break end;
        }
    };
    if let Some(arena) = arena {
        run.chunks(arena, &mut captures.chunk_pages);
    }
    captures.final_mode = run.mode();
    run.finish(end, captures)
}

/// A fault no program can cause: a trap in generated code, or an end mid-unwind or mid-rewind.
fn pass_fault(outcome: &Outcome) -> Option<Reason> {
    if let End::Trapped(trap) = &outcome.end
        && trap.in_generated_code()
    {
        return Some(Reason::GeneratedTrap);
    }
    let unwinding = [Mode::Capture.value(), Mode::Rewind.value()];
    match outcome.final_mode {
        Some(mode) if outcome.end.finished() && unwinding.contains(&mode) => {
            Some(Reason::Unfinished { mode })
        }
        _ => None,
    }
}

/// Whether the logs agree as far as both runs got. A transformed run that finished must have
/// logged at least what the reference did before it stopped.
fn agrees_as_far_as_both_got(expected: &Outcome, actual: &Outcome) -> bool {
    let shorter = expected.logs.len().min(actual.logs.len());
    let agree = expected.logs[..shorter] == actual.logs[..shorter];
    agree && !(actual.end.finished() && actual.log_count < expected.log_count)
}

/// The first address at which two memories differ, counting a length difference.
fn first_difference(expected: &[u8], actual: &[u8]) -> Option<usize> {
    let differs = expected
        .iter()
        .zip(actual)
        .position(|(left, right)| left != right);
    differs.or((expected.len() != actual.len()).then_some(expected.len().min(actual.len())))
}

/// Compares one finished transformed run with a finished reference.
fn finished_mismatch(expected: &Outcome, actual: &Outcome) -> Result<Option<Reason>, Comparison> {
    let captures = actual.forks + actual.suspends;
    if captures != expected.suspends {
        return Ok(Some(Reason::Forks {
            expected: expected.suspends,
            actual: captures,
        }));
    }
    if actual.observed() != expected.observed() {
        return Ok(Some(Reason::Observed));
    }
    let arenas = &expected.arenas;
    let expected_memory = expected
        .program_memory(arenas)
        .ok_or(Comparison::Incomparable)?;
    let actual_memory = actual
        .program_memory(arenas)
        .ok_or(Comparison::Incomparable)?;
    let address = first_difference(&expected_memory, &actual_memory);
    Ok(address.map(|address| Reason::Memory { address }))
}

/// Checks both resume paths of one transformed module against the reference outcome.
pub fn compare(engine: &Engine, output: &[u8], expected: &Outcome) -> Result<Comparison, Mismatch> {
    let finished = expected.end.finished() && expected.suspends <= MAX_FORKS;
    let mut comparison = Comparison::Prefix;
    let fuel = if finished {
        TRANSFORMED_FUEL
    } else {
        PREFIX_FUEL
    };
    for resume in [Resume::SameInstance, Resume::FreshInstance] {
        let actual = transformed_with_fuel(engine, output, resume, fuel);
        let reason = match pass_fault(&actual) {
            Some(reason) => Some(reason),
            None if !finished => {
                (!agrees_as_far_as_both_got(expected, &actual)).then_some(Reason::Prefix)
            }
            None => match finished_mismatch(expected, &actual) {
                Ok(reason) => reason,
                Err(incomparable) => return Ok(incomparable),
            },
        };
        if let Some(reason) = reason {
            return Err(Mismatch {
                resume,
                reason,
                expected: Box::new(expected.observed()),
                actual: Box::new(actual.observed()),
            });
        }
        if finished {
            comparison = Comparison::Matched {
                forks: actual.forks,
            };
        }
    }
    Ok(comparison)
}
