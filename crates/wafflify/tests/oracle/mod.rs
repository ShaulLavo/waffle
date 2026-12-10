//! The fresh-instance round-trip oracle (S4 §7 G2b).
//!
//! The reference run executes the untransformed module with a host `wafflify.suspend` that
//! returns 1, the value the leaf returns on resume. The transformed run drives only the ABI
//! exports of §4.6: it calls `_start`, and each time the instance ends CAPTURED it either rewinds
//! the same instance (the parent's path) or instantiates the module again, grows the fresh memory
//! to the parent's size, copies the parent's memory into it and rewinds there (the child's path).
//! Both runs must log the same values, return the same results, and trap at the same point if
//! they trap.
//!
//! A same-instance rewind can hide state the module failed to save: globals and anything else
//! outside linear memory survive in the old instance. The fresh instance starts from the module's
//! initial state, so only what the arena carries comes back.

#![allow(dead_code)]

use wafflify::abi::{self, Mode};
use wasmtime::{Config, Engine, Instance, Linker, Module, Store, Trap, Val, ValType};

/// Fuel for the reference run, so a generated program that loops forever ends.
pub const FUEL: u64 = 2_000_000;
/// The transformed run executes more instructions for the same work.
pub const TRANSFORMED_FUEL: u64 = 8 * FUEL;
/// The most captures one run may take.
pub const MAX_FORKS: u32 = 64;

/// How the transformed run resumes after each capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resume {
    /// Rewind the instance that captured.
    SameInstance,
    /// Copy memory into a new instance and rewind that one.
    FreshInstance,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum End {
    Returned(Vec<String>),
    Trapped,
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
        matches!(self, End::Returned(_) | End::Trapped)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Outcome {
    pub logs: Vec<String>,
    pub end: End,
    pub forks: u32,
    /// Memory size in pages after each capture.
    pub pages: Vec<u64>,
}

/// A transformed run that differs from the reference run.
#[derive(Debug)]
pub struct Mismatch {
    pub resume: Resume,
    pub expected: (Vec<String>, End),
    pub actual: (Vec<String>, End),
}

#[derive(Default)]
pub struct Host {
    logs: Vec<String>,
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
/// `wafflify.suspend` returns 1 for the reference run.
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
            |_: i32, _: i32| 1i32,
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
    fn new(engine: &Engine, module: &Module, logs: Vec<String>, fuel: u64) -> Option<Run> {
        let mut store = Store::new(engine, Host { logs });
        store.set_fuel(fuel).ok()?;
        let instance = linker(engine).instantiate(&mut store, module).ok()?;
        Some(Run { store, instance })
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
            Err(_) => Err(End::Trapped),
        }
    }

    fn pages(&mut self) -> u64 {
        let memory = self
            .instance
            .get_memory(&mut self.store, "memory")
            .expect("memory export");
        memory.size(&self.store)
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
            .map_err(|_| End::Trapped)
    }

    /// A new instance with this one's memory, its logs and its remaining fuel.
    fn fork(mut self, engine: &Engine, module: &Module) -> Run {
        let fuel = self.store.get_fuel().unwrap_or(0);
        let logs = core::mem::take(&mut self.store.data_mut().logs);
        let memory = self
            .instance
            .get_memory(&mut self.store, "memory")
            .expect("memory export");
        let bytes = memory.data(&self.store).to_vec();
        let mut child = Run::new(engine, module, logs, fuel).expect("child instance");
        let child_memory = child
            .instance
            .get_memory(&mut child.store, "memory")
            .expect("memory export");
        let pages = (bytes.len() - child_memory.data_size(&child.store)) as u64 / 65536;
        child_memory
            .grow(&mut child.store, pages)
            .expect("grow child");
        child_memory
            .data_mut(&mut child.store)
            .copy_from_slice(&bytes);
        child
    }
}

/// Runs the untransformed module.
pub fn reference(engine: &Engine, wasm: &[u8]) -> Outcome {
    let module = Module::new(engine, wasm).expect("reference module");
    let Some(mut run) = Run::new(engine, &module, Vec::new(), FUEL) else {
        return Outcome {
            logs: Vec::new(),
            end: End::Trapped,
            forks: 0,
            pages: Vec::new(),
        };
    };
    let end = match run.start() {
        Ok(results) => End::Returned(results),
        Err(end) => end,
    };
    Outcome {
        logs: core::mem::take(&mut run.store.data_mut().logs),
        end,
        forks: 0,
        pages: Vec::new(),
    }
}

/// Runs the transformed module, resuming every capture.
pub fn transformed(engine: &Engine, wasm: &[u8], resume: Resume) -> Outcome {
    let module = Module::new(engine, wasm).expect("transformed module");
    let Some(mut run) = Run::new(engine, &module, Vec::new(), TRANSFORMED_FUEL) else {
        return Outcome {
            logs: Vec::new(),
            end: End::Trapped,
            forks: 0,
            pages: Vec::new(),
        };
    };
    let mut forks = 0;
    let mut pages = Vec::new();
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
        if resume == Resume::FreshInstance {
            run = run.fork(engine, &module);
        }
        if let Err(end) = run.rewind(arena) {
            break end;
        }
    };
    Outcome {
        logs: core::mem::take(&mut run.store.data_mut().logs),
        end,
        forks,
        pages,
    }
}

/// Checks both resume paths of one transformed module against the reference outcome. Returns
/// the number of captures, or `None` when the program forked past [`MAX_FORKS`].
pub fn compare(
    engine: &Engine,
    output: &[u8],
    expected: &Outcome,
) -> Result<Option<u32>, Mismatch> {
    let mut forks = 0;
    for resume in [Resume::SameInstance, Resume::FreshInstance] {
        let actual = transformed(engine, output, resume);
        if actual.end == End::ForkLimit {
            return Ok(None);
        }
        if (&actual.logs, &actual.end) != (&expected.logs, &expected.end) {
            return Err(Mismatch {
                resume,
                expected: (expected.logs.clone(), expected.end.clone()),
                actual: (actual.logs, actual.end),
            });
        }
        forks = actual.forks;
    }
    Ok(Some(forks))
}

/// Every combination of the encoding levers.
pub fn all_levers() -> Vec<wafflify::Levers> {
    let mut levers = Vec::new();
    for bits in 0..8u8 {
        levers.push(wafflify::Levers {
            layout_helpers: bits & 1 != 0,
            record_helpers: bits & 2 != 0,
            site_saves: bits & 4 != 0,
        });
    }
    levers
}

/// Transforms `wasm` under every lever combination and checks both resume paths against the
/// reference run. Returns the reference outcome and the fork count.
pub fn round_trip(wasm: &[u8]) -> (Outcome, u32) {
    let engine = engine();
    let expected = reference(&engine, wasm);
    let mut forks = 0;
    for levers in all_levers() {
        let options = wafflify::TransformOptions { levers };
        let output = wafflify::transform(wasm, &options)
            .unwrap_or_else(|error| panic!("transform failed under {levers:?}: {error}"));
        forks = compare(&engine, &output.bytes, &expected)
            .unwrap_or_else(|mismatch| panic!("{levers:?}: {mismatch:?}"))
            .expect("fork limit");
    }
    (expected, forks)
}
