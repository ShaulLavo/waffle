//! The fresh-instance round-trip oracle (S4 §7 G2b).
//!
//! The reference run executes the untransformed module with a host `wafflify.suspend` that
//! returns [`abi::suspend::RESUMED`], the value the leaf returns on resume. The transformed run
//! drives only the ABI exports of §4.6: it calls `_start`, and each time the instance ends
//! CAPTURED it either rewinds the same instance (the parent's path) or instantiates the module
//! again, grows the fresh memory to the parent's size, copies the parent's memory into it and
//! rewinds there (the child's path).
//!
//! Both runs must agree on:
//! - the values they log and the results `_start` returns;
//! - how they end: a trap must have the same trap code in a function of the same name, and a
//!   trap inside a function the pass generated (named with [`runtime::GENERATED_PREFIX`]) is
//!   always a mismatch, because the program can't reach one;
//! - the exported globals at the end, other than the pass's own;
//! - linear memory at the end, over the module's initial pages, with every arena the program
//!   passed to `wafflify.suspend` zeroed: the arena holds records in the transformed run and
//!   nothing in the reference run, and the pages the arena grew lie past the initial ones.
//!
//! The oracle can't place a trap more finely than its function. A trap the pass's own code
//! raises inside a program function, with the code and function of the reference run's trap,
//! goes unnoticed. Programs under the oracle don't grow memory themselves.
//!
//! A same-instance rewind can hide state the module failed to save: globals and anything else
//! outside linear memory survive in the old instance. The fresh instance starts from the module's
//! initial state, so only what the arena carries comes back.

#![allow(dead_code)]

use core::ops::Range;
use wafflify::abi::{self, Mode, header};
use wafflify::runtime;
use wasmtime::{
    Config, Engine, Extern, Instance, Linker, Module, Store, Trap, Val, ValType, WasmBacktrace,
};

/// Fuel for the reference run, so a generated program that loops forever ends.
pub const FUEL: u64 = 2_000_000;
/// The transformed run executes more instructions for the same work.
pub const TRANSFORMED_FUEL: u64 = 8 * FUEL;
/// The most captures one run may take.
pub const MAX_FORKS: u32 = 64;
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
    /// Whether a reference run that ended this way can be compared.
    pub fn comparable(&self) -> bool {
        matches!(self, End::Returned(_) | End::Trapped(_))
    }
}

/// Linear memory at the end of a run, over the module's initial pages.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Snapshot(Vec<u8>);

impl Snapshot {
    /// FNV-1a over the bytes, with every byte in `arenas` read as zero.
    pub fn digest(&self, arenas: &[Range<usize>]) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for (address, byte) in self.0.iter().enumerate() {
            let byte = if arenas.iter().any(|arena| arena.contains(&address)) {
                0
            } else {
                *byte
            };
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }
}

impl core::fmt::Debug for Snapshot {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(formatter, "Snapshot({} bytes)", self.0.len())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Outcome {
    pub logs: Vec<String>,
    pub end: End,
    /// Exported globals other than the pass's, by name, at the end of the run.
    pub globals: Vec<(String, String)>,
    pub memory: Snapshot,
    /// The arenas the program passed to `wafflify.suspend`. Only the reference run sees them.
    pub arenas: Vec<Range<usize>>,
    pub forks: u32,
    /// Memory size in pages after each capture.
    pub pages: Vec<u64>,
    /// The arena header's generation after each capture.
    pub generations: Vec<u32>,
}

/// What the oracle compares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Observed {
    pub logs: Vec<String>,
    pub end: End,
    pub globals: Vec<(String, String)>,
    pub memory: u64,
}

impl Outcome {
    fn failed(error: &wasmtime::Error) -> Outcome {
        Outcome {
            logs: Vec::new(),
            end: End::Trapped(Trapped::from_error(error)),
            globals: Vec::new(),
            memory: Snapshot::default(),
            arenas: Vec::new(),
            forks: 0,
            pages: Vec::new(),
            generations: Vec::new(),
        }
    }

    /// The compared state, with memory read outside `arenas`.
    pub fn observed(&self, arenas: &[Range<usize>]) -> Observed {
        Observed {
            logs: self.logs.clone(),
            end: self.end.clone(),
            globals: self.globals.clone(),
            memory: self.memory.digest(arenas),
        }
    }
}

/// A transformed run that differs from the reference run.
#[derive(Debug)]
pub struct Mismatch {
    pub resume: Resume,
    pub expected: Box<Observed>,
    pub actual: Box<Observed>,
}

#[derive(Default)]
pub struct Host {
    logs: Vec<String>,
    arenas: Vec<Range<usize>>,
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
/// `wafflify.suspend` records its arena and returns [`abi::suspend::RESUMED`] for the reference
/// run.
pub fn linker(engine: &Engine) -> Linker<Host> {
    let mut linker = Linker::new(engine);
    linker
        .func_wrap(
            "env",
            "log",
            |mut caller: wasmtime::Caller<'_, Host>, value: i32| {
                caller.data_mut().logs.push(format!("i32 {value}"));
            },
        )
        .expect("log");
    linker
        .func_wrap(
            "env",
            "log64",
            |mut caller: wasmtime::Caller<'_, Host>, value: i64| {
                caller.data_mut().logs.push(format!("i64 {value}"));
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
                    .logs
                    .push(format!("f64 {:#x}", value.to_bits()));
            },
        )
        .expect("logf64");
    linker
        .func_wrap(
            abi::INTRINSIC_MODULE,
            abi::SUSPEND_IMPORT,
            |mut caller: wasmtime::Caller<'_, Host>, arena: i32, len: i32| {
                let start = arena as u32 as usize;
                let range = start..start.saturating_add(len as u32 as usize);
                let arenas = &mut caller.data_mut().arenas;
                if !arenas.contains(&range) {
                    arenas.push(range);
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
    /// The memory's size at instantiation.
    initial_bytes: usize,
}

impl Run {
    fn new(
        engine: &Engine,
        module: &Module,
        logs: Vec<String>,
        fuel: u64,
    ) -> wasmtime::Result<Run> {
        let mut store = Store::new(
            engine,
            Host {
                logs,
                arenas: Vec::new(),
            },
        );
        store.set_fuel(fuel)?;
        let instance = linker(engine).instantiate(&mut store, module)?;
        let mut run = Run {
            store,
            instance,
            initial_bytes: 0,
        };
        run.initial_bytes = run.memory().data_size(&run.store);
        Ok(run)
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

    fn read_u32(&mut self, address: u32) -> u32 {
        let memory = self.memory();
        let mut bytes = [0; 4];
        memory
            .read(&self.store, address as usize, &mut bytes)
            .expect("read inside memory");
        u32::from_le_bytes(bytes)
    }

    fn call_i32(&mut self, name: &str) -> i32 {
        self.instance
            .get_typed_func::<(), i32>(&mut self.store, name)
            .expect(name)
            .call(&mut self.store, ())
            .expect(name)
    }

    fn rewind(&mut self, arena: i32) -> Result<(), End> {
        self.instance
            .get_typed_func::<i32, ()>(&mut self.store, abi::REWIND_EXPORT)
            .expect("rewind")
            .call(&mut self.store, arena)
            .map_err(|error| End::Trapped(Trapped::from_error(&error)))
    }

    /// A new instance with this one's memory, its logs and its remaining fuel.
    fn fork(mut self, engine: &Engine, module: &Module) -> Run {
        let fuel = self.store.get_fuel().unwrap_or(0);
        let logs = core::mem::take(&mut self.store.data_mut().logs);
        let bytes = self.memory().data(&self.store).to_vec();
        let mut child = Run::new(engine, module, logs, fuel).expect("child instance");
        let child_memory = child.memory();
        let pages = (bytes.len() - child_memory.data_size(&child.store)) as u64
            / u64::from(runtime::PAGE_BYTES);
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

    fn finish(mut self, end: End, forks: u32, pages: Vec<u64>, generations: Vec<u32>) -> Outcome {
        let globals = self.globals();
        let initial = self.initial_bytes;
        let memory = Snapshot(self.memory().data(&self.store)[..initial].to_vec());
        let host = self.store.data_mut();
        Outcome {
            logs: core::mem::take(&mut host.logs),
            end,
            globals,
            memory,
            arenas: core::mem::take(&mut host.arenas),
            forks,
            pages,
            generations,
        }
    }
}

/// Runs the untransformed module.
pub fn reference(engine: &Engine, wasm: &[u8]) -> Outcome {
    let module = Module::new(engine, wasm).expect("reference module");
    let mut run = match Run::new(engine, &module, Vec::new(), FUEL) {
        Ok(run) => run,
        Err(error) => return Outcome::failed(&error),
    };
    let end = match run.start() {
        Ok(results) => End::Returned(results),
        Err(end) => end,
    };
    run.finish(end, 0, Vec::new(), Vec::new())
}

/// Runs the transformed module, resuming every capture.
pub fn transformed(engine: &Engine, wasm: &[u8], resume: Resume) -> Outcome {
    let module = Module::new(engine, wasm).expect("transformed module");
    let mut run = match Run::new(engine, &module, Vec::new(), TRANSFORMED_FUEL) {
        Ok(run) => run,
        Err(error) => return Outcome::failed(&error),
    };
    let mut forks = 0;
    let mut pages = Vec::new();
    let mut generations = Vec::new();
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
        if forks == MAX_FORKS {
            break End::ForkLimit;
        }
        forks += 1;
        pages.push(run.pages());
        let arena = run.call_i32(abi::ARENA_EXPORT);
        generations.push(run.read_u32(arena as u32 + header::GENERATION));
        if resume == Resume::FreshInstance {
            run = run.fork(engine, &module);
        }
        if let Err(end) = run.rewind(arena) {
            break end;
        }
    };
    run.finish(end, forks, pages, generations)
}

/// Checks both resume paths of one transformed module against the reference outcome. Returns
/// the number of captures, or `None` when the program forked past [`MAX_FORKS`].
pub fn compare(
    engine: &Engine,
    output: &[u8],
    expected: &Outcome,
) -> Result<Option<u32>, Mismatch> {
    let arenas = &expected.arenas;
    let reference = expected.observed(arenas);
    let mut forks = 0;
    for resume in [Resume::SameInstance, Resume::FreshInstance] {
        let outcome = transformed(engine, output, resume);
        if outcome.end == End::ForkLimit {
            return Ok(None);
        }
        let actual = outcome.observed(arenas);
        let pass_trap = matches!(&actual.end, End::Trapped(trap) if trap.in_generated_code());
        if pass_trap || actual != reference {
            return Err(Mismatch {
                resume,
                expected: Box::new(reference),
                actual: Box::new(actual),
            });
        }
        forks = outcome.forks;
    }
    Ok(Some(forks))
}
