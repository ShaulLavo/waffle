//! The fresh-instance round-trip oracle (S4 §7 G2b).
//!
//! The reference run executes the untransformed module with a host `wafflify.suspend` that
//! counts its calls, records its arena and returns [`abi::suspend::RESUMED`], the value the leaf
//! returns on resume. The transformed run drives only the ABI exports of §4.6: it calls `_start`,
//! and each time the instance ends CAPTURED it either rewinds the same instance (the parent's
//! path) or instantiates the module again, grows the fresh memory to the parent's size, copies
//! the parent's memory into it and rewinds there (the child's path). A transformed module's
//! call that reaches the host's `suspend` is a mismatch: the pass must replace every one.
//!
//! Transformed runs get [`STACK_FACTOR`] times the reference's native stack, as they get
//! [`TRANSFORMED_FUEL`], so a faithful one doesn't overflow where the reference didn't.
//!
//! A capture that grows arena chunks moves every page the program grows later. So when the
//! transformed run grew chunks, the oracle runs the reference again, and that run grows memory
//! by the same number of pages at the matching `suspend` call. The program's pages, and the
//! memory sizes it reads, then match the transformed run's, and the transformed run is compared
//! with that reference.
//!
//! Every run records how far it got as a [`Point`]: how many entries it logged and a digest of
//! all of them. Each capture must happen at the point where the reference called `suspend`.
//!
//! When the reference run finishes, each transformed run must:
//! - capture once per reference `suspend` call, each at the matching point;
//! - log the same values and return the same results;
//! - end the same way: a trap must have the same trap code in a function of the same name;
//! - leave the same exported globals, other than the pass's own;
//! - leave the same linear memory, with every arena the program passed to `suspend` and every
//!   page of a grown arena chunk zeroed.
//!
//! When the reference can't finish, the transformed run must get as far:
//! - A reference that called `suspend` more than [`MAX_FORKS`] times needs a run that captures
//!   [`MAX_FORKS`] times, stops at the next capture, and has logged exactly what the reference
//!   had at its matching call.
//! - A reference that ran out of fuel or overflowed the native stack needs a run that reaches
//!   its last log entry and its last `suspend` call the same way. The oracle stops the run there.
//!
//! A transformed run whose own stack overflow is the mismatch, whether or not the reference
//! overflowed, runs again with [`STACK_FACTOR`] times the stack; one that ran out of fuel short
//! of the reference runs again with [`FUEL_FACTOR`] times the fuel. It runs again up to
//! [`SHORT_ROUNDS`] times. Frames and calls the pass added let a faithful run get further each
//! time, until it reaches the reference's end; an overflow or a loop the pass caused stops where
//! it did. A run that gets no further, or is still short after the last round, is a mismatch.
//!
//! Whether or not the reference finished, a transformed run is a mismatch when it traps or overflows inside a function the
//! pass generated (named with [`runtime::GENERATED_PREFIX`]), or ends in the program while the
//! pass's mode is CAPTURE or REWIND: no program code runs while frames unwind or rewind, so such
//! an end is the pass's. The oracle can't place a trap more finely than that. A pass trap inside
//! a program function, after the leaf has returned and with the code of the reference run's
//! trap, goes unnoticed.
//!
//! A same-instance rewind can hide state the module failed to save: globals and anything else
//! outside linear memory survive in the old instance. The fresh instance starts from the module's
//! initial state, so only what the arena carries comes back.

#![allow(dead_code)]

use core::ops::Range;
use std::collections::BTreeSet;
use wafflify::abi::{self, Mode, chunk, header};
use wafflify::interrupt;
use wafflify::runtime::{self, PAGE_BYTES, PAGE_SHIFT};
use wasmtime::{
    Caller, Config, Engine, Extern, Instance, Linker, Module, Store, Trap, Val, ValType,
    WasmBacktrace,
};

/// Fuel for the reference run, so a generated program that loops forever ends.
pub const FUEL: u64 = 2_000_000;
/// The transformed run executes more instructions for the same work.
pub const TRANSFORMED_FUEL: u64 = 8 * FUEL;
/// Native stack for transformed runs: Wasmtime's default, which the test threads' stacks hold.
pub const TRANSFORMED_STACK: usize = 512 << 10;
/// Transformed frames are larger, so the reference gets this fraction of the stack.
pub const STACK_FACTOR: usize = 4;
pub const REFERENCE_STACK: usize = TRANSFORMED_STACK / STACK_FACTOR;
/// The most captures one run may take.
pub const MAX_FORKS: u32 = 64;
/// The most log entries a run keeps as text, for a mismatch report. Every entry, kept or not,
/// goes into the run's [`Digest`].
pub const MAX_LOGS: usize = 4096;
pub const MEMORY_EXPORT: &str = "memory";
/// How many times a prefix comparison may move its stop to where the mirrored reference ends.
const MIRROR_ROUNDS: usize = 3;
/// How many times a run that overflowed or ran out of fuel short of the reference runs again,
/// each time with [`STACK_FACTOR`] times the stack or [`FUEL_FACTOR`] times the fuel.
const SHORT_ROUNDS: u32 = 3;
/// A transformed run that ran out of fuel runs again with this many times the fuel. Outlining
/// every run of a body passes the frame's values in and out of each one, so a hot loop can take
/// many times the reference's instructions.
pub const FUEL_FACTOR: u64 = 4;
/// The most times a faithful run may run again with more fuel, unless every run of its bodies
/// is outlined (see [`fuel_retries_allowed`]).
pub const FUEL_RETRIES_ALLOWED: u32 = 1;

/// FNV-1a's 64-bit offset basis and prime.
const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// How the transformed run resumes after each capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resume {
    /// Rewind the instance that captured.
    SameInstance,
    /// Copy memory into a new instance and rewind that one.
    FreshInstance,
}

/// Whether the transformed module may call the host's `wafflify.suspend`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Suspends {
    /// The pass replaces every call with a capture. A call that reaches the host is a mismatch.
    Captured,
    /// A stand-in pass that keeps the import: each host answer counts as a capture.
    HostAnswered,
}

/// The engines the runs use: fuel, so generated programs end, exception handling, and
/// [`STACK_FACTOR`] times the native stack for the transformed run.
pub struct Engines {
    pub reference: Engine,
    pub transformed: Engine,
    /// Both engines use the same entry arguments, including on a fresh instance or a retry.
    entry_args: Option<&'static [i32]>,
}

pub fn engine() -> Engines {
    Engines {
        reference: configured(REFERENCE_STACK),
        transformed: configured(TRANSFORMED_STACK),
        entry_args: None,
    }
}

fn configured(stack: usize) -> Engine {
    let mut config = Config::new();
    config.consume_fuel(true);
    config.wasm_exceptions(true);
    config.wasm_gc(true);
    config.wasm_function_references(true);
    config.max_wasm_stack(stack);
    Engine::new(&config).expect("engine")
}

/// Whether a function is one the pass generated, by its name.
fn generated(function: Option<&str>) -> bool {
    function.is_some_and(|name| name.starts_with(runtime::GENERATED_PREFIX))
}

/// The innermost Wasm frame's function, by its name-section name. A rewind copy, a split copy's
/// resume body and a function outlined from it run their function's code, so they go by that
/// function's name.
fn innermost(error: &wasmtime::Error) -> Option<String> {
    let name = error
        .downcast_ref::<WasmBacktrace>()
        .and_then(|trace| trace.frames().first())
        .and_then(|frame| frame.func_name())?;
    let name = name
        .rsplit_once(runtime::OUTLINED_SUFFIX)
        .filter(|(_, region)| region.bytes().all(|byte| byte.is_ascii_digit()))
        .map_or(name, |(function, _)| function);
    let name = [runtime::REWIND_COPY_SUFFIX, runtime::RESUME_BODY_SUFFIX]
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix))
        .unwrap_or(name);
    Some(String::from(name))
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
        Trapped {
            code: error.downcast_ref::<Trap>().copied(),
            function: innermost(error),
        }
    }

    /// Whether the trap is inside code the pass generated.
    pub fn in_generated_code(&self) -> bool {
        generated(self.function.as_deref())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum End {
    Returned(Vec<String>),
    Trapped(Trapped),
    /// Ran out of fuel: in the reference run, the case proves nothing.
    OutOfFuel,
    /// The native stack overflowed in this function.
    StackOverflow {
        function: Option<String>,
    },
    /// The arena could not grow.
    Exhausted,
    /// The program kept forking past [`MAX_FORKS`].
    ForkLimit,
    /// The oracle stopped the run where the reference ended.
    Reached,
}

impl End {
    /// Whether the run reached the end of the program: it returned or trapped there.
    pub fn finished(&self) -> bool {
        matches!(self, End::Returned(_) | End::Trapped(_))
    }

    /// Whether the run ended in the program's code: it returned, trapped or overflowed.
    fn in_program(&self) -> bool {
        self.finished() || matches!(self, End::StackOverflow { .. })
    }

    /// The function a trap or an overflow happened in.
    fn function(&self) -> Option<&str> {
        match self {
            End::Trapped(trap) => trap.function.as_deref(),
            End::StackOverflow { function } => function.as_deref(),
            _ => None,
        }
    }
}

/// FNV-1a over every log entry, each as its kind and its value's bits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Digest(u64);

impl Default for Digest {
    fn default() -> Digest {
        Digest(FNV_OFFSET_BASIS)
    }
}

impl Digest {
    fn add(&mut self, kind: LogKind, bits: u64) {
        let bytes = core::iter::once(kind as u8).chain(bits.to_le_bytes());
        for byte in bytes {
            self.0 = (self.0 ^ u64::from(byte)).wrapping_mul(FNV_PRIME);
        }
    }
}

/// The host's log imports.
#[derive(Clone, Copy)]
enum LogKind {
    I32,
    I64,
    F64,
}

/// How far a run had logged.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Point {
    pub log_count: u64,
    pub digest: Digest,
}

/// Where the oracle stops a run: after this many log entries and captures, counting host
/// answers to `suspend`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stop {
    pub log_count: u64,
    pub captures: u32,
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
    /// The first [`MAX_LOGS`] entries as text.
    pub logs: Vec<String>,
    /// How far the run logged: every entry's count and digest.
    pub logged: Point,
    pub end: End,
    /// Exported globals other than the pass's, by name, at the end of the run.
    pub globals: Vec<(String, String)>,
    pub memory: Snapshot,
    /// The arenas the program passed to `wafflify.suspend`.
    pub arenas: Vec<Range<usize>>,
    /// Calls the host's `wafflify.suspend` answered. A transformed module has none: the leaf
    /// replaces the import.
    pub suspends: u32,
    /// How far the run had logged at each `suspend` call, up to `MAX_FORKS + 1` calls.
    pub at_suspends: Vec<Point>,
    /// The transformed run's captures.
    pub forks: u32,
    /// How far the run had logged at each capture and each host answer, in the order they
    /// happened, up to `MAX_FORKS + 1` of them.
    pub at_forks: Vec<Point>,
    /// Memory size in pages after each capture.
    pub pages: Vec<u64>,
    /// The arena header's generation after each capture.
    pub generations: Vec<u32>,
    /// Pages each capture grew for arena chunks, by its place among the run's captures and host
    /// answers, which grow none. That place is the matching reference `suspend` call's.
    pub chunk_growth: Vec<u64>,
    /// Pages of the arena chunks the transformed run's captures grew, found by walking the
    /// captured chain and the spare list after each capture. Only a capture grows a chunk, so
    /// no walk follows the last one: a spare-list pointer the program corrupted later can't take
    /// one of its pages out of the comparison.
    pub chunk_pages: BTreeSet<usize>,
    /// The pass's mode when the transformed run ended, when it could be read.
    pub final_mode: Option<u32>,
}

/// What the oracle compares, apart from memory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Observed {
    pub logs: Vec<String>,
    pub logged: Point,
    pub end: End,
    pub globals: Vec<(String, String)>,
}

impl Outcome {
    fn failed(error: &wasmtime::Error) -> Outcome {
        Outcome {
            logs: Vec::new(),
            logged: Point::default(),
            end: End::Trapped(Trapped::from_error(error)),
            globals: Vec::new(),
            memory: Snapshot::default(),
            arenas: Vec::new(),
            suspends: 0,
            at_suspends: Vec::new(),
            forks: 0,
            at_forks: Vec::new(),
            pages: Vec::new(),
            generations: Vec::new(),
            chunk_growth: Vec::new(),
            chunk_pages: BTreeSet::new(),
            final_mode: None,
        }
    }

    pub fn observed(&self) -> Observed {
        Observed {
            logs: self.logs.clone(),
            logged: self.logged,
            end: self.end.clone(),
            globals: self.globals.clone(),
        }
    }

    /// The run's captures, counting the host's answers to `suspend` as a stand-in's.
    pub fn captures(&self) -> u32 {
        self.forks + self.suspends
    }

    /// Where the run got: its log entries and its captures.
    pub fn stop(&self) -> Stop {
        Stop {
            log_count: self.logged.log_count,
            captures: self.captures(),
        }
    }

    /// Whether the run left a non-zero byte in memory outside its arenas and chunks.
    pub fn wrote_memory(&self) -> bool {
        self.program_memory(&self.arenas, &self.chunk_pages)
            .iter()
            .any(|byte| *byte != 0)
    }

    /// Memory with every arena in `arenas` and every page in `chunk_pages` zeroed.
    fn program_memory(&self, arenas: &[Range<usize>], chunk_pages: &BTreeSet<usize>) -> Vec<u8> {
        let page = PAGE_BYTES as usize;
        let chunks = chunk_pages
            .iter()
            .map(|chunk| chunk * page..(chunk + 1) * page);
        let mut bytes = self.memory.0.clone();
        for range in arenas.iter().cloned().chain(chunks) {
            let end = range.end.min(bytes.len());
            let start = range.start.min(end);
            bytes[start..end].fill(0);
        }
        bytes
    }
}

/// Why a transformed run differs from the reference run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// The logs, the results, the trap, the exported globals or the points of the captures
    /// differ.
    Observed,
    /// Linear memory differs at this address, outside the arena and its chunks.
    Memory { address: usize },
    /// A trap or an overflow inside a function the pass generated.
    GeneratedTrap,
    /// The run ended in the program while the pass's mode was CAPTURE or REWIND.
    Unfinished { mode: u32 },
    /// The run captured `actual` times, where the reference called `suspend` `expected` times.
    Forks { expected: u32, actual: u32 },
    /// The transformed module called the host's `suspend` this many times.
    HostSuspend { calls: u32 },
    /// The reference couldn't finish, and the transformed run stopped short of it or got there
    /// another way.
    Prefix,
    /// Both runs overflowed the native stack, and the transformed run stopped at `actual`,
    /// short of the reference's end at `expected`, where more stack got it no further.
    Overflow { expected: Stop, actual: Stop },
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
    /// The reference couldn't finish, and the transformed runs got as far, the same way.
    Prefix,
}

/// A comparison, and whether it ran the reference again to mirror chunk growth.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Compared {
    pub comparison: Comparison,
    pub mirrored: bool,
    /// The most times a resume path's run ran again with more fuel before it matched.
    pub fuel_retries: u32,
}

/// What the reference couldn't finish, and so what the transformed run is held to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Check {
    /// The reference finished: the whole run is compared.
    Finished,
    /// The reference called `suspend` more than [`MAX_FORKS`] times.
    ForkLimit,
    /// The reference ran out of fuel or overflowed the native stack.
    Prefix,
}

impl Check {
    fn of(reference: &Outcome) -> Check {
        if reference.suspends > MAX_FORKS {
            return Check::ForkLimit;
        }
        if reference.end.finished() {
            return Check::Finished;
        }
        Check::Prefix
    }
}

/// What a run's host does beyond recording: where it stops the run, and the memory it grows.
#[derive(Clone, Default)]
struct Plan {
    stop: Option<Stop>,
    /// Stop the run at the `suspend` call past this many captures.
    suspend_limit: Option<u32>,
    /// Pages to grow memory by at each `suspend` call.
    growth: Vec<u64>,
}

#[derive(Default)]
pub struct Host {
    logs: Vec<String>,
    logged: Point,
    at_suspends: Vec<Point>,
    at_forks: Vec<Point>,
    captured: u32,
    arenas: Vec<Range<usize>>,
    suspends: u32,
    plan: Plan,
    /// How the run ended, when the host stopped it.
    stopped: Option<End>,
}

impl Host {
    /// The run's captures so far, counting the host's answers to `suspend` as a stand-in's.
    fn captures(&self) -> u32 {
        self.captured + self.suspends
    }

    /// Records how far the run had logged at a capture or a host answer.
    fn fork(&mut self) {
        if self.at_forks.len() <= MAX_FORKS as usize {
            self.at_forks.push(self.logged);
        }
    }

    fn reached(&self) -> bool {
        let here = Stop {
            log_count: self.logged.log_count,
            captures: self.captures(),
        };
        self.plan.stop == Some(here)
    }

    fn log(
        &mut self,
        kind: LogKind,
        bits: u64,
        entry: impl FnOnce() -> String,
    ) -> wasmtime::Result<()> {
        self.logged.log_count += 1;
        self.logged.digest.add(kind, bits);
        if self.logs.len() < MAX_LOGS {
            self.logs.push(entry());
        }
        if self.reached() {
            return self.stop(End::Reached);
        }
        Ok(())
    }

    /// Records one `suspend` call, and returns the pages to grow memory by before answering.
    fn suspend(&mut self, arena: Range<usize>) -> wasmtime::Result<u64> {
        if let Some(limit) = self.plan.suspend_limit
            && self.captures() >= limit
        {
            return self.stop(End::ForkLimit);
        }
        let call = self.suspends as usize;
        self.suspends += 1;
        if self.at_suspends.len() <= MAX_FORKS as usize {
            self.at_suspends.push(self.logged);
        }
        self.fork();
        if !self.arenas.contains(&arena) {
            self.arenas.push(arena);
        }
        if self.reached() {
            return self.stop(End::Reached);
        }
        Ok(self.plan.growth.get(call).copied().unwrap_or(0))
    }

    /// Records a transformed run's capture, and whether the run has reached its stop.
    fn capture(&mut self) -> bool {
        self.fork();
        self.captured += 1;
        self.reached()
    }

    fn stop<T>(&mut self, end: End) -> wasmtime::Result<T> {
        self.stopped = Some(end);
        Err(wasmtime::Error::msg("the oracle stopped the run"))
    }
}

/// The host's `wafflify.suspend`: records the call, grows memory when the plan says so, and
/// returns [`abi::suspend::RESUMED`].
fn suspend(mut caller: Caller<'_, Host>, arena: i32, len: i32) -> wasmtime::Result<i32> {
    let start = arena as u32 as usize;
    let range = start..start.saturating_add(len as u32 as usize);
    let pages = caller.data_mut().suspend(range)?;
    if pages > 0 {
        let memory = caller
            .get_export(MEMORY_EXPORT)
            .and_then(Extern::into_memory)
            .ok_or_else(|| wasmtime::Error::msg("no memory to grow"))?;
        memory.grow(&mut caller, pages)?;
    }
    Ok(abi::suspend::RESUMED as i32)
}

/// The host imports: `env.log`, `env.log64` and `env.logf64` record their argument,
/// `wafflify.suspend` counts its calls, records its arena and returns
/// [`abi::suspend::RESUMED`], and `runtime_proc.__waffle_fatal` answers every checkpoint with 0.
pub fn linker(engine: &Engine) -> Linker<Host> {
    let mut linker = Linker::new(engine);
    linker
        .func_wrap("env", "log", |mut caller: Caller<'_, Host>, value: i32| {
            let bits = u64::from(value as u32);
            caller
                .data_mut()
                .log(LogKind::I32, bits, || format!("i32 {value}"))
        })
        .expect("log");
    linker
        .func_wrap(
            "env",
            "log64",
            |mut caller: Caller<'_, Host>, value: i64| {
                caller
                    .data_mut()
                    .log(LogKind::I64, value as u64, || format!("i64 {value}"))
            },
        )
        .expect("log64");
    linker
        .func_wrap(
            "env",
            "logf64",
            |mut caller: Caller<'_, Host>, value: f64| {
                let bits = value.to_bits();
                caller
                    .data_mut()
                    .log(LogKind::F64, bits, || format!("f64 {bits:#x}"))
            },
        )
        .expect("logf64");
    linker
        .func_wrap(abi::INTRINSIC_MODULE, abi::SUSPEND_IMPORT, suspend)
        .expect("suspend");
    // Interrupt checkpoints, for a processed module: the host never asks for a stop.
    linker
        .func_wrap(interrupt::HOST_MODULE, interrupt::FATAL_IMPORT, || 0i32)
        .expect("fatal check");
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

    /// Calls `_start` with the fixture arguments or typed zeros and renders its results.
    fn start(&mut self, args: Option<&[i32]>) -> Result<Vec<String>, End> {
        let start = self
            .instance
            .get_func(&mut self.store, abi::ROOT_EXPORT)
            .expect("_start");
        let ty = start.ty(&self.store);
        let params: Vec<Val> = match args {
            Some(values) => values.iter().copied().map(Val::I32).collect(),
            None => ty.params().map(|ty| zero(&ty)).collect(),
        };
        let mut results: Vec<Val> = ty.results().map(|ty| zero(&ty)).collect();
        let Err(error) = start.call(&mut self.store, &params, &mut results) else {
            return Ok(results.iter().map(render).collect());
        };
        if let Some(end) = self.store.data_mut().stopped.take() {
            return Err(end);
        }
        if self.store.get_fuel().unwrap_or(0) == 0 {
            return Err(End::OutOfFuel);
        }
        if error.downcast_ref::<Trap>() == Some(&Trap::StackOverflow) {
            let function = innermost(&error);
            return Err(End::StackOverflow { function });
        }
        Err(End::Trapped(Trapped::from_error(&error)))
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
    fn fork(&mut self, engine: &Engine, module: &Module) -> Run {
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
        let host = core::mem::take(self.store.data_mut());
        Outcome {
            logs: host.logs,
            logged: host.logged,
            end,
            globals,
            memory,
            arenas: host.arenas,
            suspends: host.suspends,
            at_suspends: host.at_suspends,
            forks: host.captured,
            at_forks: host.at_forks,
            pages: captures.pages,
            generations: captures.generations,
            chunk_growth: captures.chunk_growth,
            chunk_pages: captures.chunk_pages,
            final_mode: captures.final_mode,
        }
    }
}

/// What the transformed run learns at each capture.
#[derive(Default)]
struct Captures {
    pages: Vec<u64>,
    generations: Vec<u32>,
    chunk_growth: Vec<u64>,
    chunk_pages: BTreeSet<usize>,
    final_mode: Option<u32>,
}

/// Runs the untransformed module.
pub fn reference(engines: &Engines, wasm: &[u8]) -> Outcome {
    let module = Module::new(&engines.reference, wasm).expect("reference module");
    run_reference(engines, &module, Plan::default())
}

fn run_reference(engines: &Engines, module: &Module, plan: Plan) -> Outcome {
    let engine = &engines.reference;
    let host = Host {
        plan,
        ..Host::default()
    };
    let mut run = match Run::new(engine, module, host, FUEL) {
        Ok(run) => run,
        Err(error) => return Outcome::failed(&error),
    };
    if run.store.data().reached() {
        return run.finish(End::Reached, Captures::default());
    }
    let end = match run.start(engines.entry_args) {
        Ok(results) => End::Returned(results),
        Err(end) => end,
    };
    run.finish(end, Captures::default())
}

/// Runs the transformed module, resuming every capture.
pub fn transformed(engines: &Engines, wasm: &[u8], resume: Resume) -> Outcome {
    let module = Module::new(&engines.transformed, wasm).expect("transformed module");
    run_transformed(engines, &module, resume, Plan::default(), TRANSFORMED_FUEL)
}

fn run_transformed(
    engines: &Engines,
    module: &Module,
    resume: Resume,
    plan: Plan,
    fuel: u64,
) -> Outcome {
    let engine = &engines.transformed;
    let host = Host {
        plan,
        ..Host::default()
    };
    let mut run = match Run::new(engine, module, host, fuel) {
        Ok(run) => run,
        Err(error) => return Outcome::failed(&error),
    };
    let mut captures = Captures::default();
    let end = drive(engines, module, &mut run, &mut captures, resume);
    captures.final_mode = run.mode();
    run.finish(end, captures)
}

/// Calls `_start`, and resumes every capture, until the run ends.
fn drive(
    engines: &Engines,
    module: &Module,
    run: &mut Run,
    captures: &mut Captures,
    resume: Resume,
) -> End {
    if run.store.data().reached() {
        return End::Reached;
    }
    loop {
        let results = match run.start(engines.entry_args) {
            Ok(results) => results,
            Err(end) => return end,
        };
        let state = run.call_i32(abi::STATE_EXPORT) as u32;
        if state == Mode::Failed.value() {
            return End::Exhausted;
        }
        if state != Mode::Captured.value() {
            return End::Returned(results);
        }
        if run.store.data().captures() == MAX_FORKS {
            return End::ForkLimit;
        }
        captures.pages.push(run.pages());
        let base = run.call_i32(abi::ARENA_EXPORT);
        let generation = run.read_u32(base as u32 + header::GENERATION);
        captures.generations.push(generation.unwrap_or(0));
        let known = captures.chunk_pages.len();
        run.chunks(base as u32, &mut captures.chunk_pages);
        let grown = captures.chunk_pages.len() - known;
        let place = run.store.data().captures() as usize;
        captures.chunk_growth.resize(place, 0);
        captures.chunk_growth.push(grown as u64);
        if run.store.data_mut().capture() {
            return End::Reached;
        }
        if resume == Resume::FreshInstance {
            *run = run.fork(&engines.transformed, module);
        }
        if let Err(end) = run.rewind(base) {
            return end;
        }
    }
}

/// A fault no program can cause: a trap or an overflow in generated code, an end in the
/// program mid-unwind or mid-rewind, or a call the pass left on the host's `suspend`.
fn pass_fault(outcome: &Outcome, suspends: Suspends) -> Option<Reason> {
    if generated(outcome.end.function()) {
        return Some(Reason::GeneratedTrap);
    }
    if suspends == Suspends::Captured && outcome.suspends > 0 {
        return Some(Reason::HostSuspend {
            calls: outcome.suspends,
        });
    }
    let unwinding = [Mode::Capture.value(), Mode::Rewind.value()];
    match outcome.final_mode {
        Some(mode) if outcome.end.in_program() && unwinding.contains(&mode) => {
            Some(Reason::Unfinished { mode })
        }
        _ => None,
    }
}

/// The first address at which two memories differ, counting a length difference.
fn first_difference(expected: &[u8], actual: &[u8]) -> Option<usize> {
    let differs = expected
        .iter()
        .zip(actual)
        .position(|(left, right)| left != right);
    differs.or((expected.len() != actual.len()).then_some(expected.len().min(actual.len())))
}

/// Compares the run's captures with the reference's `suspend` calls: their number, then the
/// point each happened at, which differs for `reason`.
fn captures_mismatch(
    points: &[Point],
    count: u32,
    actual: &Outcome,
    reason: Reason,
) -> Option<Reason> {
    let captures = actual.captures();
    if captures != count {
        return Some(Reason::Forks {
            expected: count,
            actual: captures,
        });
    }
    (actual.at_forks != points).then_some(reason)
}

/// Compares a transformed run with a finished reference.
fn finished_mismatch(expected: &Outcome, actual: &Outcome) -> Option<Reason> {
    let forks = captures_mismatch(
        &expected.at_suspends,
        expected.suspends,
        actual,
        Reason::Observed,
    );
    if forks.is_some() {
        return forks;
    }
    if actual.observed() != expected.observed() {
        return Some(Reason::Observed);
    }
    let unowned = (&expected.arenas, &actual.chunk_pages);
    let expected_memory = expected.program_memory(unowned.0, unowned.1);
    let actual_memory = actual.program_memory(unowned.0, unowned.1);
    let address = first_difference(&expected_memory, &actual_memory);
    address.map(|address| Reason::Memory { address })
}

/// Compares a transformed run with a reference that called `suspend` past the fork limit: the
/// run must stop at the capture past the limit, as far along as the reference's matching call.
fn fork_limit_mismatch(expected: &Outcome, actual: &Outcome) -> Option<Reason> {
    let captures = actual.captures();
    if actual.end != End::ForkLimit || captures != MAX_FORKS {
        return Some(Reason::Forks {
            expected: expected.suspends,
            actual: captures,
        });
    }
    let (before, at_limit) = expected.at_suspends.split_at(MAX_FORKS as usize);
    let agree = actual.at_forks == before && at_limit.first() == Some(&actual.logged);
    (!agree).then_some(Reason::Prefix)
}

/// Compares a run the oracle stopped at `expected`'s end with it.
fn reached_mismatch(expected: &Outcome, actual: &Outcome) -> Option<Reason> {
    let forks = captures_mismatch(
        &expected.at_suspends,
        expected.suspends,
        actual,
        Reason::Prefix,
    );
    forks.or_else(|| (actual.logged != expected.logged).then_some(Reason::Prefix))
}

/// Compares a transformed run with a reference that ran out of fuel or stack. The run must
/// reach the reference's end. When both overflowed, it names where the run stopped, so the
/// caller can run it again with more stack.
fn prefix_mismatch(expected: &Outcome, actual: &Outcome) -> Option<Reason> {
    if actual.end == End::Reached {
        return reached_mismatch(expected, actual);
    }
    let both_overflowed = matches!(
        (&expected.end, &actual.end),
        (End::StackOverflow { .. }, End::StackOverflow { .. })
    );
    if both_overflowed {
        return Some(Reason::Overflow {
            expected: expected.stop(),
            actual: actual.stop(),
        });
    }
    let captures = actual.captures();
    if captures < expected.suspends {
        return Some(Reason::Forks {
            expected: expected.suspends,
            actual: captures,
        });
    }
    Some(Reason::Prefix)
}

/// Where a run stopped when its own stack overflow is the mismatch, so more stack may take a
/// faithful run further.
fn overflowed_short(runs: &Runs, reason: Option<&Reason>) -> Option<Stop> {
    match reason? {
        Reason::Overflow { actual, .. } => Some(*actual),
        _ if matches!(runs.actual.end, End::StackOverflow { .. }) => Some(runs.actual.stop()),
        _ => None,
    }
}

/// Whether a run that stopped at `stop` got further than one that stopped at `short`: as many
/// log entries and captures at least, and more of one.
fn further(stop: Stop, short: Stop) -> bool {
    let at_least = stop.log_count >= short.log_count && stop.captures >= short.captures;
    at_least && stop != short
}

/// Runs `run` on a thread with room for `stack` bytes of WebAssembly stack and the host's
/// frames beneath it.
fn on_stack<T: Send>(stack: usize, run: impl FnOnce() -> T + Send) -> T {
    std::thread::scope(|scope| {
        let thread = std::thread::Builder::new()
            .stack_size(2 * stack)
            .spawn_scoped(scope, run)
            .expect("a thread for the deeper run");
        thread
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

/// The reference run again, growing memory at each `suspend` call by the pages the transformed
/// run's matching capture grew for arena chunks.
fn mirrored_reference(engines: &Engines, plain: &Module, actual: &Outcome) -> Outcome {
    let plan = Plan {
        stop: None,
        suspend_limit: None,
        growth: actual.chunk_growth.clone(),
    };
    run_reference(engines, plain, plan)
}

/// A transformed run, and the reference run again when the run's captures grew chunks.
struct Runs {
    actual: Outcome,
    regrown: Option<Outcome>,
}

/// Runs the transformed module, and the reference again when the run's captures grew chunks.
/// A prefix comparison stops the run where the reference ends, and mirrored growth can move
/// that end: the run repeats, stopped at the mirrored reference's end, until the two agree on
/// where it is.
fn mirrored_runs(
    engines: &Engines,
    plain: &Module,
    output: &Module,
    resume: Resume,
    (mut plan, fuel): (Plan, u64),
) -> Runs {
    let grew = |outcome: &Outcome| outcome.chunk_growth.iter().any(|pages| *pages > 0);
    let mut actual = run_transformed(engines, output, resume, plan.clone(), fuel);
    let mut regrown = grew(&actual).then(|| mirrored_reference(engines, plain, &actual));
    for _ in 1..MIRROR_ROUNDS {
        let ends = regrown.as_ref().map(Outcome::stop);
        let Some(end) = ends.filter(|end| plan.stop.is_some_and(|stop| stop != *end)) else {
            break;
        };
        plan.stop = Some(end);
        actual = run_transformed(engines, output, resume, plan.clone(), fuel);
        regrown = grew(&actual).then(|| mirrored_reference(engines, plain, &actual));
    }
    Runs { actual, regrown }
}

/// One transformed module held to one reference outcome.
struct Comparer<'a> {
    engines: &'a Engines,
    plain: Module,
    /// The transformed module's bytes, compiled again for each larger stack.
    output: &'a [u8],
    expected: &'a Outcome,
    check: Check,
    suspends: Suspends,
    plan: Plan,
}

impl Comparer<'_> {
    fn reference<'a>(&'a self, runs: &'a Runs) -> &'a Outcome {
        runs.regrown.as_ref().unwrap_or(self.expected)
    }

    fn reason(&self, runs: &Runs) -> Option<Reason> {
        let (reference, actual) = (self.reference(runs), &runs.actual);
        pass_fault(actual, self.suspends).or_else(|| match self.check {
            Check::Finished => finished_mismatch(reference, actual),
            Check::ForkLimit => fork_limit_mismatch(reference, actual),
            Check::Prefix => prefix_mismatch(reference, actual),
        })
    }

    /// The runs with `budget`'s WebAssembly stack and fuel for the transformed module.
    fn retried(&self, resume: Resume, budget: Budget) -> Runs {
        let engines = Engines {
            reference: self.engines.reference.clone(),
            transformed: configured(budget.stack),
            entry_args: self.engines.entry_args,
        };
        let output = Module::new(&engines.transformed, self.output).expect("transformed module");
        let plan = (self.plan.clone(), budget.fuel);
        mirrored_runs(&engines, &self.plain, &output, resume, plan)
    }

    /// Runs the module, and judges the runs. When the run overflowed into a mismatch, whether
    /// or not the reference overflowed too, it runs again with [`STACK_FACTOR`] times the stack;
    /// when it ran out of fuel into one, with [`FUEL_FACTOR`] times the fuel; up to
    /// [`SHORT_ROUNDS`] times. Frames and calls the pass added let a faithful run get further
    /// each time, until it reaches the reference's end. A recursion or a loop the pass added
    /// stops where it did before, and that end stands as the mismatch.
    fn judged(&self, output: &Module, resume: Resume) -> Judged {
        let plan = (self.plan.clone(), TRANSFORMED_FUEL);
        let mut runs = mirrored_runs(self.engines, &self.plain, output, resume, plan);
        let mut reason = self.reason(&runs);
        let mut budget = Budget {
            stack: TRANSFORMED_STACK,
            fuel: TRANSFORMED_FUEL,
        };
        for _ in 0..SHORT_ROUNDS {
            let Some((short, grown)) = budget.grown(&runs, reason.as_ref()) else {
                break;
            };
            let retried = on_stack(grown.stack, || self.retried(resume, grown));
            let retried_reason = self.reason(&retried);
            let stuck = grown
                .grown(&retried, retried_reason.as_ref())
                .is_some_and(|(actual, _)| !further(actual, short));
            if stuck {
                break;
            }
            (runs, reason, budget) = (retried, retried_reason, grown);
        }
        let fuel_retries = (budget.fuel / TRANSFORMED_FUEL).ilog(FUEL_FACTOR);
        Judged {
            runs,
            reason,
            fuel_retries,
        }
    }
}

/// The runs a comparison judged, the mismatch if any, and how many times the run ran again with
/// more fuel.
struct Judged {
    runs: Runs,
    reason: Option<Reason>,
    fuel_retries: u32,
}

/// The WebAssembly stack and fuel a transformed run gets.
#[derive(Clone, Copy)]
struct Budget {
    stack: usize,
    fuel: u64,
}

impl Budget {
    /// Where a run stopped when its own stack overflow or its running out of fuel is the
    /// mismatch, and the larger budget that may take a faithful run further.
    fn grown(self, runs: &Runs, reason: Option<&Reason>) -> Option<(Stop, Budget)> {
        if let Some(short) = overflowed_short(runs, reason) {
            let stack = self.stack * STACK_FACTOR;
            return Some((short, Budget { stack, ..self }));
        }
        if reason.is_none() || runs.actual.end != End::OutOfFuel {
            return None;
        }
        let fuel = self.fuel * FUEL_FACTOR;
        Some((runs.actual.stop(), Budget { fuel, ..self }))
    }
}

/// Checks both resume paths of one transformed module against the reference outcome. `plain`
/// is the untransformed module the reference ran.
pub fn compare(
    engines: &Engines,
    plain: &[u8],
    output: &[u8],
    expected: &Outcome,
) -> Result<Comparison, Mismatch> {
    let compared = compare_with(engines, plain, output, expected, Suspends::Captured)?;
    Ok(compared.comparison)
}

/// [`compare`], with the transformed module's host `suspend` calls treated as `suspends` says.
pub fn compare_with(
    engines: &Engines,
    plain: &[u8],
    output: &[u8],
    expected: &Outcome,
    suspends: Suspends,
) -> Result<Compared, Mismatch> {
    let check = Check::of(expected);
    let comparer = Comparer {
        engines,
        plain: Module::new(&engines.reference, plain).expect("reference module"),
        output,
        expected,
        check,
        suspends,
        plan: Plan {
            stop: (check == Check::Prefix).then(|| expected.stop()),
            suspend_limit: (suspends == Suspends::HostAnswered).then_some(MAX_FORKS),
            growth: Vec::new(),
        },
    };
    let module = Module::new(&engines.transformed, output).expect("transformed module");
    let mut compared = Compared {
        comparison: Comparison::Prefix,
        mirrored: false,
        fuel_retries: 0,
    };
    for resume in [Resume::SameInstance, Resume::FreshInstance] {
        let Judged {
            runs,
            reason,
            fuel_retries,
        } = comparer.judged(&module, resume);
        compared.mirrored |= runs.regrown.is_some();
        compared.fuel_retries = compared.fuel_retries.max(fuel_retries);
        if let Some(reason) = reason {
            return Err(Mismatch {
                resume,
                reason,
                expected: Box::new(comparer.reference(&runs).observed()),
                actual: Box::new(runs.actual.observed()),
            });
        }
        if check == Check::Finished {
            compared.comparison = Comparison::Matched {
                forks: runs.actual.forks,
            };
        }
    }
    Ok(compared)
}

/// Every combination of the encoding levers, each with the default thresholds (so small
/// programs keep whole copies), with every copy split, with every copy split and outlined
/// wherever it can be, and with split and outline limits of [`MID_LIMIT`] bytes, which some
/// generated bodies cross only once instrumented; each of those with the default compact-capture
/// limit, with the per-site form everywhere, and with the compact form wherever it is smaller.
pub fn all_options() -> [wafflify::TransformOptions; 24] {
    let thresholds = [
        (wafflify::SPLIT_COPIES_ABOVE, wafflify::OUTLINE_ABOVE),
        (0, wafflify::OUTLINE_ABOVE),
        (0, 0),
        (MID_LIMIT, MID_LIMIT),
    ];
    let compact = [wafflify::INLINING_MAX_BODY_BYTES, 0, u32::MAX];
    let mut all = Vec::new();
    for record_helpers in [true, false] {
        for (split_copies_above, outline_above) in thresholds {
            for compact_captures_up_to in compact {
                all.push(wafflify::TransformOptions {
                    levers: wafflify::Levers { record_helpers },
                    split_copies_above,
                    outline_above,
                    compact_captures_up_to,
                });
            }
        }
    }
    all.try_into().expect("twenty-four option sets")
}

/// A split and outline limit that generated bodies reach, so `process` sizes some of their pieces
/// with the checkpoints they hold.
pub const MID_LIMIT: u32 = 1_500;

/// The most times a faithful run under `options` may run again with more fuel. Outlining every
/// run of a body (`outline_above` zero) makes each item a region whose call passes the frame's
/// values in and out, so a hot loop can take tens of times the reference's instructions and use
/// every round. Any other option set outlines only bodies over a threshold, in large regions, so
/// a run that needs more than [`FUEL_RETRIES_ALLOWED`] retries there is a slowdown the tests
/// should show.
pub fn fuel_retries_allowed(options: &wafflify::TransformOptions) -> u32 {
    if options.outline_above == 0 {
        return SHORT_ROUNDS;
    }
    FUEL_RETRIES_ALLOWED
}

/// Transforms `wasm` under every option set and checks both resume paths against the reference
/// run, and that no run needed more fuel retries than its option set allows. Returns the
/// reference outcome and the fork count.
pub fn round_trip(wasm: &[u8]) -> (Outcome, u32) {
    round_trip_with_args(wasm, None)
}

/// Exercise a parameterized root through the same reference and both rewind paths.
pub fn round_trip_with_args(wasm: &[u8], args: Option<&'static [i32]>) -> (Outcome, u32) {
    let engine = Engines {
        entry_args: args,
        ..engine()
    };
    let expected = reference(&engine, wasm);
    let mut forks = 0;
    for options in all_options() {
        let output = wafflify::transform(wasm, &options)
            .unwrap_or_else(|error| panic!("transform failed under {options:?}: {error}"));
        assert_bodies_fit(wasm, &output);
        let compared = compare_with(&engine, wasm, &output.bytes, &expected, Suspends::Captured)
            .unwrap_or_else(|mismatch| panic!("{options:?}: {mismatch:?}"));
        assert!(
            compared.fuel_retries <= fuel_retries_allowed(&options),
            "{options:?}: {} fuel retries",
            compared.fuel_retries
        );
        let Comparison::Matched { forks: matched } = compared.comparison else {
            panic!("the reference didn't finish: {expected:?}");
        };
        forks = matched;
    }
    (expected, forks)
}

/// Every defined function's encoded body size, by function index.
pub fn body_sizes(wasm: &[u8]) -> Vec<(u32, usize)> {
    let mut imported = 0;
    let mut sizes = Vec::new();
    for payload in wasmparser::Parser::new(0).parse_all(wasm) {
        match payload.expect("parse") {
            wasmparser::Payload::ImportSection(reader) => {
                let imports = reader
                    .into_imports()
                    .map(|import| import.expect("import").ty);
                imported = imports
                    .filter(|ty| matches!(ty, wasmparser::TypeRef::Func(_)))
                    .count() as u32;
            }
            wasmparser::Payload::CodeSectionEntry(body) => {
                let index = imported + sizes.len() as u32;
                let range = body.range();
                sizes.push((index, (range.end - range.start) as usize));
            }
            _ => {}
        }
    }
    sizes
}

/// What the bodies a transform sized came to once processed.
#[derive(Debug, Default)]
pub struct Targets {
    /// Input functions, by position, with a body over its limit.
    pub over: std::collections::BTreeSet<u32>,
    /// Those with a body over a limit other than zero: a zero limit asks for every cut there is,
    /// and no body meets it.
    pub missed: std::collections::BTreeSet<u32>,
    /// Bodies that landed exactly on their limits.
    pub on_limit: u32,
    /// Bodies with an index operand sized at its widest.
    pub widest: u32,
    /// Bodies instrumentation made smaller than they were sized.
    pub over_counted: u32,
}

/// Checks every body `transformed` sized against `processed`, the module instrumentation made
/// of it. A body comes to exactly the size the transform gave it, except that each index operand
/// the transform sized at its widest takes 1 to 5 bytes, so the body may come to up to 4 bytes
/// less for each; a growth model that misses anything instrumentation adds fails here. A body
/// over its limit was sized over it: the transform could not cut it under.
pub fn check_targets(
    transformed: &wafflify::Transformed,
    processed: &[u8],
) -> Result<Targets, String> {
    let after = body_sizes(processed);
    let mut targets = Targets::default();
    for target in &transformed.targets {
        let (body, limit) = (target.body as usize, target.bytes as usize);
        let (size, sized) = (after[body].1, target.sized as usize);
        let fewest = sized.saturating_sub(4 * target.widest as usize);
        if !(fewest..=sized).contains(&size) {
            return Err(format!(
                "body {body} is {size} bytes once instrumented, sized at {sized} with {} \
                 operands at their widest",
                target.widest
            ));
        }
        if size > limit {
            if sized <= limit {
                return Err(format!(
                    "body {body} sized within its {limit} came to {size}"
                ));
            }
            targets.over.insert(target.position);
            if limit > 0 {
                targets.missed.insert(target.position);
            }
        }
        targets.on_limit += u32::from(size == limit);
        targets.widest += u32::from(target.widest > 0);
        targets.over_counted += u32::from(size < sized);
    }
    Ok(targets)
}

/// The output's function ranges: rewind copies, resume bodies with the functions outlined from
/// them and their prologues, and the functions outlined from normal bodies.
fn ranges(stats: &wafflify::TransformStats) -> [core::ops::Range<u32>; 3] {
    let copies = stats.copy_base..stats.copy_base + stats.copy_count;
    let resumed = stats.resume_base + stats.split_copies + stats.outlined_functions;
    let normal = resumed..resumed + stats.normal_outlined_functions;
    [copies, stats.resume_base..resumed, normal]
}

/// The encoded size of every body on the rewind path (copies, restore prologues, resume bodies
/// and the functions outlined from them), by function index.
pub fn rewind_body_sizes(output: &wafflify::Transformed) -> Vec<(u32, usize)> {
    let [copies, resumes, _] = ranges(&output.stats);
    let mut sizes = body_sizes(&output.bytes);
    sizes.retain(|(index, _)| copies.contains(index) || resumes.contains(index));
    sizes
}

fn over_cutoff(bytes: usize) -> bool {
    bytes > wafflify::OPTIMIZING_TIER_MAX_BODY_BYTES as usize
}

/// Fails when a body on the rewind path, or a function outlined from a normal body, is over
/// JavaScriptCore's optimizing-tier cutoff, when a normal body is over it though its input body
/// was not, or when the stats disagree with the code section.
pub fn assert_bodies_fit(input: &[u8], output: &wafflify::Transformed) {
    let sizes = rewind_body_sizes(output);
    let stats = &output.stats;
    assert_eq!(
        sizes.len() as u32,
        stats.copy_count + stats.split_copies + stats.outlined_functions,
        "rewind bodies in the code section"
    );
    let largest = sizes.iter().map(|(_, bytes)| *bytes).max().unwrap_or(0);
    assert_eq!(largest, stats.largest_rewind_body_bytes);
    let over: Vec<&(u32, usize)> = sizes
        .iter()
        .filter(|(_, bytes)| over_cutoff(*bytes))
        .collect();
    assert!(over.is_empty(), "rewind bodies over the cutoff: {over:?}");
    assert_eq!(stats.rewind_bodies_over_cutoff, 0);
    assert_eq!(stats.cutoff_breaches, 0);
    let inputs = body_sizes(input);
    let outputs = body_sizes(&output.bytes);
    let [_, _, outlined] = ranges(stats);
    // Defined functions keep their order, so each input body pairs with the output body at
    // its position.
    let mut normal: Vec<(u32, usize, usize)> = inputs
        .iter()
        .zip(&outputs)
        .map(|((_, input), (index, bytes))| (*index, *input, *bytes))
        .collect();
    normal.extend(
        outputs
            .iter()
            .filter(|(index, _)| outlined.contains(index))
            .map(|(index, bytes)| (*index, 0, *bytes)),
    );
    let largest = normal.iter().map(|(_, _, bytes)| *bytes).max().unwrap_or(0);
    assert_eq!(largest, stats.largest_normal_body_bytes);
    let over = normal
        .iter()
        .filter(|(_, _, bytes)| over_cutoff(*bytes))
        .count() as u32;
    assert_eq!(over, stats.normal_bodies_over_cutoff);
    let crossed: Vec<&(u32, usize, usize)> = normal
        .iter()
        .filter(|(_, input, bytes)| over_cutoff(*bytes) && !over_cutoff(*input))
        .collect();
    assert!(
        crossed.is_empty(),
        "normal bodies over the cutoff: {crossed:?}"
    );
}
