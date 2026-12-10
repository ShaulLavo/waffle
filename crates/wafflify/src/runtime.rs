//! Code the pass generates once per module (S4 §4.5–4.7): the leaf, the root wrapper, the ABI
//! exports, arena chunk management, and the record and layout helpers.
//!
//! None of it depends on how a function's body is rewritten. A rewritten body only calls these
//! functions, reads the mode global, and pushes or pops its records through [`push_record`] and
//! [`pop_record`] or a layout's save and restore helpers.
//!
//! **Records.** A record is the payload in its function's layout, then the trailer
//! `u32 site, u32 function ID`. Push and pop check bounds before they touch memory:
//! - a push that does not fit takes a spare chunk or grows memory, and a refused growth sets
//!   FAILED, after which no frame writes anything;
//! - a pop checks that a whole record lies above the chunk's header and that its function ID
//!   matches, and when it empties a chunk it moves to the previous one and lists the emptied chunk
//!   as spare, so later forks reuse it.
//!
//! **Encoding levers** ([`Levers`]):
//! - `layout_helpers`: captures and entry restores call one save and one restore helper per
//!   distinct layout of saved value types, instead of storing and loading every value inline;
//! - `record_helpers`: the bounds check, growth and trailer of a push, and the checks of a pop,
//!   live in two shared helpers instead of being written out per layout;
//! - `site_saves`: each site saves only the locals live after it; without it, every site of a
//!   function saves the union of those sets, U(F).

use crate::abi::{self, Mode, chunk, header, record};
use alloc::collections::BTreeMap;
use alloc::vec;
use alloc::vec::Vec;
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasm_encoder::{BlockType, Encode, Function, Instruction, MemArg, MemArgTarget};
use wasmparser::ValType;

/// The largest record the pass emits: one frame's saved values, or the globals image. A larger
/// one is rejected (`record-too-large`); it is also the most a single growth asks for.
pub const MAX_RECORD_BYTES: u32 = 1024 * 1024;

/// Encoding choices, each measured in the size report.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Levers {
    pub layout_helpers: bool,
    pub record_helpers: bool,
    pub site_saves: bool,
}

impl Default for Levers {
    fn default() -> Self {
        Levers {
            layout_helpers: true,
            record_helpers: false,
            site_saves: true,
        }
    }
}

pub fn encode_type(ty: ValType) -> wasm_encoder::ValType {
    RoundtripReencoder
        .val_type(ty)
        .unwrap_or(wasm_encoder::ValType::I32)
}

/// The typed zero of a value type.
pub fn zero(ty: ValType) -> Instruction<'static> {
    match ty {
        ValType::I32 => Instruction::I32Const(0),
        ValType::I64 => Instruction::I64Const(0),
        ValType::F32 => Instruction::F32Const(0.0f32.into()),
        ValType::F64 => Instruction::F64Const(0.0f64.into()),
        ValType::V128 => Instruction::V128Const(0),
        ValType::Ref(reference) => {
            let heap = RoundtripReencoder
                .heap_type(reference.heap_type())
                .unwrap_or(wasm_encoder::HeapType::FUNC);
            Instruction::RefNull(heap)
        }
    }
}

/// The pass's globals. None of them is in the globals image.
#[derive(Clone, Copy, Debug)]
pub struct PassGlobals {
    pub mode: u32,
    pub top: u32,
    /// Base of the chunk `top` is in.
    pub chunk: u32,
    /// End of that chunk: its base plus its capacity.
    pub limit: u32,
    /// Set by the root on its first entry; a fresh instance has 0.
    pub started: u32,
    pub arena: u32,
    /// The exported, immutable ABI revision.
    pub abi: u32,
}

/// Names the pass gives its globals in the output's name section.
pub const GLOBAL_NAMES: [&str; 7] = [
    "__wafflify_mode",
    "__wafflify_top",
    "__wafflify_chunk",
    "__wafflify_limit",
    "__wafflify_started",
    "__wafflify_arena_base",
    abi::ABI_GLOBAL_EXPORT,
];

impl PassGlobals {
    pub fn after(globals: u32) -> PassGlobals {
        PassGlobals {
            mode: globals,
            top: globals + 1,
            chunk: globals + 2,
            limit: globals + 3,
            started: globals + 4,
            arena: globals + 5,
            abi: globals + 6,
        }
    }
}

/// The pass's fixed functions, appended after the module's own.
#[derive(Clone, Copy, Debug)]
pub struct PassFunctions {
    pub leaf: u32,
    pub root: u32,
    pub rewind: u32,
    pub state: u32,
    pub arena: u32,
    pub grow: u32,
    pub pop_chunk: u32,
    /// The shared push and pop helpers, with `record_helpers`.
    pub push: u32,
    pub pop: u32,
    /// The first layout helper: helpers come in pairs, save then restore.
    pub layouts: u32,
}

/// Names of the fixed functions, for the name section.
pub const FUNCTION_NAMES: [&str; 9] = [
    "__wafflify_leaf",
    "__wafflify_root",
    "__wafflify_rewind",
    "__wafflify_state",
    "__wafflify_arena",
    "__wafflify_grow",
    "__wafflify_pop_chunk",
    "__wafflify_push",
    "__wafflify_pop",
];

impl PassFunctions {
    pub fn after(functions: u32, levers: &Levers) -> PassFunctions {
        let record = if levers.record_helpers { 2 } else { 0 };
        PassFunctions {
            leaf: functions,
            root: functions + 1,
            rewind: functions + 2,
            state: functions + 3,
            arena: functions + 4,
            grow: functions + 5,
            pop_chunk: functions + 6,
            push: functions + 7,
            pop: functions + 8,
            layouts: functions + 7 + record,
        }
    }

    /// Fixed functions, in index order.
    pub fn fixed(&self, levers: &Levers) -> u32 {
        7 + if levers.record_helpers { 2 } else { 0 }
    }
}

/// Function types: the module's own, then the ones the pass adds.
pub struct TypeTable {
    existing: BTreeMap<Vec<u8>, u32>,
    pub base: u32,
    pub added: Vec<(Vec<ValType>, Vec<ValType>)>,
    added_index: BTreeMap<Vec<u8>, u32>,
}

fn signature_key(params: &[ValType], results: &[ValType]) -> Vec<u8> {
    let mut key = Vec::new();
    (params.len() as u32).encode(&mut key);
    for ty in params.iter().chain(results) {
        encode_type(*ty).encode(&mut key);
    }
    key
}

impl TypeTable {
    pub fn new(
        base: u32,
        existing: impl Iterator<Item = (u32, Vec<ValType>, Vec<ValType>)>,
    ) -> TypeTable {
        let mut map = BTreeMap::new();
        for (index, params, results) in existing {
            map.entry(signature_key(&params, &results)).or_insert(index);
        }
        TypeTable {
            existing: map,
            base,
            added: Vec::new(),
            added_index: BTreeMap::new(),
        }
    }

    pub fn index(&mut self, params: &[ValType], results: &[ValType]) -> u32 {
        let key = signature_key(params, results);
        if let Some(index) = self.existing.get(&key) {
            return *index;
        }
        if let Some(index) = self.added_index.get(&key) {
            return *index;
        }
        let index = self.base + self.added.len() as u32;
        self.added.push((Vec::from(params), Vec::from(results)));
        self.added_index.insert(key, index);
        index
    }
}

/// State shared by every function the pass emits.
pub struct Shared {
    pub levers: Levers,
    pub globals: PassGlobals,
    pub functions: PassFunctions,
    pub types: TypeTable,
    /// Distinct layouts, in first-use order; layout `i` has helpers `layouts + 2i` (save) and
    /// `layouts + 2i + 1` (restore).
    pub layouts: Vec<Vec<ValType>>,
    layout_index: BTreeMap<Vec<u8>, u32>,
}

impl Shared {
    pub fn new(
        levers: Levers,
        globals: PassGlobals,
        functions: PassFunctions,
        types: TypeTable,
    ) -> Shared {
        Shared {
            levers,
            globals,
            functions,
            types,
            layouts: Vec::new(),
            layout_index: BTreeMap::new(),
        }
    }

    /// The save and restore helpers of a layout, created on first use.
    pub fn layout_helpers(&mut self, layout: &[ValType]) -> (u32, u32) {
        let key = signature_key(layout, &[]);
        let index = match self.layout_index.get(&key) {
            Some(index) => *index,
            None => {
                let index = self.layouts.len() as u32;
                self.layouts.push(Vec::from(layout));
                self.layout_index.insert(key, index);
                index
            }
        };
        let save = self.functions.layouts + 2 * index;
        (save, save + 1)
    }
}

pub fn memarg(offset: u32) -> MemArg {
    MemArg {
        offset: u64::from(offset),
        align: 0,
        target: MemArgTarget::Memory(0),
        ordering: None,
    }
}

pub fn store(ty: ValType, offset: u32) -> Instruction<'static> {
    let arg = memarg(offset);
    match ty {
        ValType::I64 => Instruction::I64Store(arg),
        ValType::F32 => Instruction::F32Store(arg),
        ValType::F64 => Instruction::F64Store(arg),
        ValType::V128 => Instruction::V128Store(arg),
        ValType::I32 | ValType::Ref(_) => Instruction::I32Store(arg),
    }
}

pub fn load(ty: ValType, offset: u32) -> Instruction<'static> {
    let arg = memarg(offset);
    match ty {
        ValType::I64 => Instruction::I64Load(arg),
        ValType::F32 => Instruction::F32Load(arg),
        ValType::F64 => Instruction::F64Load(arg),
        ValType::V128 => Instruction::V128Load(arg),
        ValType::I32 | ValType::Ref(_) => Instruction::I32Load(arg),
    }
}

/// Bytes a value takes in a record.
pub fn value_bytes(ty: ValType) -> u32 {
    match ty {
        ValType::I32 | ValType::F32 | ValType::Ref(_) => 4,
        ValType::I64 | ValType::F64 => 8,
        ValType::V128 => 16,
    }
}

pub fn payload_bytes(layout: &[ValType]) -> u32 {
    layout.iter().map(|ty| value_bytes(*ty)).sum()
}

/// A whole record: the payload and the trailer.
pub fn record_bytes(layout: &[ValType]) -> u32 {
    payload_bytes(layout) + record::TRAILER_BYTES
}

/// An i32 operand of generated code.
#[derive(Clone, Copy)]
pub enum Value {
    Local(u32),
    Const(u32),
}

impl Value {
    fn get(self) -> Instruction<'static> {
        match self {
            Value::Local(local) => Instruction::LocalGet(local),
            Value::Const(value) => Instruction::I32Const(value as i32),
        }
    }
}

fn mode_is(code: &mut Vec<Instruction<'static>>, globals: &PassGlobals, mode: Mode, equal: bool) {
    code.push(Instruction::GlobalGet(globals.mode));
    code.push(Instruction::I32Const(mode.value() as i32));
    code.push(if equal {
        Instruction::I32Eq
    } else {
        Instruction::I32Ne
    });
}

fn trap_if(code: &mut Vec<Instruction<'static>>) {
    code.extend([
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
    ]);
}

/// Emits a push of one record. On success `pointer` holds the record's base and the trailer is
/// written. When the mode is FAILED, or becomes FAILED because growth was refused, the code
/// branches out by `skip` (a depth relative to the code's own level). Any mode other than
/// CAPTURE and FAILED traps.
pub fn push_record(
    code: &mut Vec<Instruction<'static>>,
    shared: &Shared,
    layout: &[ValType],
    pointer: u32,
    site: Value,
    function_id: Value,
    skip: u32,
) {
    let size = record_bytes(layout);
    let payload = payload_bytes(layout);
    let globals = &shared.globals;
    if shared.levers.record_helpers {
        code.extend([
            site.get(),
            function_id.get(),
            Instruction::I32Const(size as i32),
            Instruction::Call(shared.functions.push),
            Instruction::LocalTee(pointer),
            Instruction::I32Eqz,
            Instruction::BrIf(skip),
        ]);
        return;
    }
    mode_is(code, globals, Mode::Capture, false);
    code.push(Instruction::If(BlockType::Empty));
    mode_is(code, globals, Mode::Failed, false);
    trap_if(code);
    code.extend([Instruction::Br(skip + 1), Instruction::End]);
    code.extend([
        Instruction::GlobalGet(globals.limit),
        Instruction::GlobalGet(globals.top),
        Instruction::I32Sub,
        Instruction::I32Const(size as i32),
        Instruction::I32LtU,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(size as i32),
        Instruction::Call(shared.functions.grow),
    ]);
    mode_is(code, globals, Mode::Capture, false);
    code.extend([
        Instruction::BrIf(skip + 1),
        Instruction::End,
        Instruction::GlobalGet(globals.top),
        Instruction::LocalTee(pointer),
        Instruction::I32Const(size as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(globals.top),
        Instruction::LocalGet(pointer),
        site.get(),
        Instruction::I32Store(memarg(payload)),
        Instruction::LocalGet(pointer),
        function_id.get(),
        Instruction::I32Store(memarg(payload + 4)),
    ]);
}

/// Emits a pop of one record into `pointer`, trapping unless the mode is REWIND, a whole record
/// lies above the chunk header, and its function ID matches.
pub fn pop_record(
    code: &mut Vec<Instruction<'static>>,
    shared: &Shared,
    layout: &[ValType],
    pointer: u32,
    function_id: Value,
) {
    let size = record_bytes(layout);
    let payload = payload_bytes(layout);
    let globals = &shared.globals;
    if shared.levers.record_helpers {
        code.extend([
            function_id.get(),
            Instruction::I32Const(size as i32),
            Instruction::Call(shared.functions.pop),
            Instruction::LocalSet(pointer),
        ]);
        return;
    }
    mode_is(code, globals, Mode::Rewind, false);
    trap_if(code);
    code.extend([
        Instruction::GlobalGet(globals.top),
        Instruction::GlobalGet(globals.chunk),
        Instruction::I32Sub,
        Instruction::I32Const((size + chunk::BYTES) as i32),
        Instruction::I32LtU,
    ]);
    trap_if(code);
    code.extend([
        Instruction::GlobalGet(globals.top),
        Instruction::I32Const(size as i32),
        Instruction::I32Sub,
        Instruction::LocalTee(pointer),
        Instruction::GlobalSet(globals.top),
        Instruction::LocalGet(pointer),
        Instruction::I32Load(memarg(payload + 4)),
        function_id.get(),
        Instruction::I32Ne,
    ]);
    trap_if(code);
    pop_chunk_if_empty(code, shared);
}

fn pop_chunk_if_empty(code: &mut Vec<Instruction<'static>>, shared: &Shared) {
    let globals = &shared.globals;
    code.extend([
        Instruction::GlobalGet(globals.top),
        Instruction::GlobalGet(globals.chunk),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::Call(shared.functions.pop_chunk),
        Instruction::End,
    ]);
}

fn function(locals: &[ValType], code: Vec<Instruction<'static>>) -> Function {
    let mut function = Function::new_with_locals_types(locals.iter().map(|ty| encode_type(*ty)));
    for instruction in &code {
        function.instruction(instruction);
    }
    function.instruction(&Instruction::End);
    function
}

/// A Wasm page.
pub const PAGE_SHIFT: u32 = 16;
pub const PAGE_BYTES: u32 = 1 << PAGE_SHIFT;

/// Smallest `len` the leaf accepts: the arena header, the first chunk's header and one trailer.
pub const MIN_ARENA_BYTES: u32 = header::BYTES + chunk::BYTES + record::TRAILER_BYTES;

/// `wafflify.suspend(arena, len) -> i32`, replaced. In REWIND it checks that every record was
/// consumed, sets NORMAL and returns 1. In NORMAL it validates the arena, writes the headers on
/// the first fork (or checks them on a later one), bumps the generation, sets CAPTURE and
/// returns 0. Any other mode traps.
pub fn leaf(shared: &Shared) -> Function {
    let g = &shared.globals;
    let (arena, len) = (0, 1);
    let field = |offset: u32, value: Instruction<'static>| {
        [
            Instruction::LocalGet(arena),
            value,
            Instruction::I32Store(memarg(offset)),
        ]
    };
    let first_chunk = |code: &mut Vec<Instruction<'static>>| {
        code.extend([
            Instruction::LocalGet(arena),
            Instruction::I32Const(header::BYTES as i32),
            Instruction::I32Add,
        ]);
    };
    let capacity = [
        Instruction::LocalGet(len),
        Instruction::I32Const(header::BYTES as i32),
        Instruction::I32Sub,
    ];
    let mut code = Vec::new();
    mode_is(&mut code, g, Mode::Rewind, true);
    code.push(Instruction::If(BlockType::Empty));
    code.extend([
        Instruction::GlobalGet(g.chunk),
        Instruction::GlobalGet(g.arena),
        Instruction::I32Const(header::BYTES as i32),
        Instruction::I32Add,
        Instruction::I32Ne,
        Instruction::GlobalGet(g.top),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::I32Ne,
        Instruction::I32Or,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::I32Const(Mode::Normal.value() as i32),
        Instruction::GlobalSet(g.mode),
        Instruction::I32Const(1),
        Instruction::Return,
        Instruction::End,
        Instruction::GlobalGet(g.mode),
    ]);
    trap_if(&mut code);
    // `len` must hold both headers and one trailer, and `arena + len` must not wrap.
    code.extend([
        Instruction::LocalGet(len),
        Instruction::I32Const(MIN_ARENA_BYTES as i32),
        Instruction::I32LtU,
        Instruction::LocalGet(arena),
        Instruction::I32Const(-1),
        Instruction::LocalGet(len),
        Instruction::I32Sub,
        Instruction::I32GtU,
        Instruction::I32Or,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::MAGIC)),
        Instruction::I32Eqz,
        Instruction::If(BlockType::Empty),
    ]);
    code.extend(field(
        header::MAGIC,
        Instruction::I32Const(abi::ARENA_MAGIC as i32),
    ));
    code.extend(field(
        header::ABI_REVISION,
        Instruction::I32Const(abi::ABI_REVISION as i32),
    ));
    code.extend(field(header::GENERATION, Instruction::I32Const(0)));
    code.push(Instruction::LocalGet(arena));
    first_chunk(&mut code);
    code.push(Instruction::I32Store(memarg(header::FIRST_CHUNK_BASE)));
    code.push(Instruction::LocalGet(arena));
    code.extend(capacity.clone());
    code.push(Instruction::I32Store(memarg(header::FIRST_CHUNK_CAPACITY)));
    code.extend(field(header::TOP, Instruction::I32Const(0)));
    code.extend(field(header::TOP_CHUNK_BASE, Instruction::I32Const(0)));
    code.extend(field(header::SPARE_HEAD, Instruction::I32Const(0)));
    code.extend(field(
        header::BYTES + chunk::PREVIOUS_BASE,
        Instruction::I32Const(0),
    ));
    code.extend(field(
        header::BYTES + chunk::PREVIOUS_TOP,
        Instruction::I32Const(0),
    ));
    code.push(Instruction::LocalGet(arena));
    code.extend(capacity.clone());
    code.push(Instruction::I32Store(memarg(
        header::BYTES + chunk::CAPACITY,
    )));
    code.extend(field(
        header::BYTES + chunk::NEXT_SPARE,
        Instruction::I32Const(0),
    ));
    code.push(Instruction::Else);
    // A later fork: the same buffer, under the same ABI.
    code.extend([
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::MAGIC)),
        Instruction::I32Const(abi::ARENA_MAGIC as i32),
        Instruction::I32Ne,
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::ABI_REVISION)),
        Instruction::I32Const(abi::ABI_REVISION as i32),
        Instruction::I32Ne,
        Instruction::I32Or,
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::FIRST_CHUNK_BASE)),
    ]);
    first_chunk(&mut code);
    code.extend([
        Instruction::I32Ne,
        Instruction::I32Or,
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::FIRST_CHUNK_CAPACITY)),
    ]);
    code.extend(capacity);
    code.extend([Instruction::I32Ne, Instruction::I32Or]);
    trap_if(&mut code);
    code.push(Instruction::End);
    code.extend([
        Instruction::LocalGet(arena),
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::GENERATION)),
        Instruction::I32Const(1),
        Instruction::I32Add,
        Instruction::I32Store(memarg(header::GENERATION)),
        Instruction::LocalGet(arena),
        Instruction::GlobalSet(g.arena),
    ]);
    first_chunk(&mut code);
    code.extend([
        Instruction::GlobalSet(g.chunk),
        Instruction::LocalGet(arena),
        Instruction::LocalGet(len),
        Instruction::I32Add,
        Instruction::GlobalSet(g.limit),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(g.top),
        Instruction::I32Const(Mode::Capture.value() as i32),
        Instruction::GlobalSet(g.mode),
        Instruction::I32Const(0),
    ]);
    function(&[], code)
}

/// The `_start` wrapper. In REWIND it pops the globals image and restores the globals first.
/// It marks the instance started and calls the root: in REWIND its rewind copy, given as (index,
/// type), and otherwise `original`. A root outside the closure has no copy and is never rewound
/// into. Afterwards:
/// - NORMAL returns the root's results;
/// - CAPTURE pushes the globals image, writes the arena's top fields and sets CAPTURED;
/// - FAILED returns zeros, and the runner reports the exhausted arena;
/// - anything else traps: a rewind that never reached the leaf.
pub fn root(
    shared: &Shared,
    original: u32,
    copy: Option<(u32, u32)>,
    params: &[ValType],
    results: &[ValType],
    saved_globals: &[(u32, ValType)],
) -> Function {
    let g = &shared.globals;
    let pointer = params.len() as u32;
    let types: Vec<ValType> = saved_globals.iter().map(|(_, ty)| *ty).collect();
    let payload = payload_bytes(&types);
    let size = payload + record::TRAILER_BYTES;
    let mut code = Vec::new();
    mode_is(&mut code, g, Mode::Rewind, true);
    code.push(Instruction::If(BlockType::Empty));
    code.extend([
        Instruction::GlobalGet(g.top),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Sub,
        Instruction::I32Const((size + chunk::BYTES) as i32),
        Instruction::I32LtU,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::GlobalGet(g.top),
        Instruction::I32Const(size as i32),
        Instruction::I32Sub,
        Instruction::LocalTee(pointer),
        Instruction::I32Load(memarg(payload + 4)),
        Instruction::I32Const(record::GLOBALS_IMAGE_MARKER as i32),
        Instruction::I32Ne,
        Instruction::LocalGet(pointer),
        Instruction::I32Load(memarg(payload)),
        Instruction::I32Const(payload as i32),
        Instruction::I32Ne,
        Instruction::I32Or,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::LocalGet(pointer),
        Instruction::GlobalSet(g.top),
    ]);
    let mut offset = 0;
    for &(global, ty) in saved_globals {
        code.extend([
            Instruction::LocalGet(pointer),
            load(ty, offset),
            Instruction::GlobalSet(global),
        ]);
        offset += value_bytes(ty);
    }
    pop_chunk_if_empty(&mut code, shared);
    code.push(Instruction::End);
    code.extend([Instruction::I32Const(1), Instruction::GlobalSet(g.started)]);
    for index in 0..params.len() as u32 {
        code.push(Instruction::LocalGet(index));
    }
    if let Some((copy, ty)) = copy {
        mode_is(&mut code, g, Mode::Rewind, true);
        code.extend([
            Instruction::If(BlockType::FunctionType(ty)),
            Instruction::Call(copy),
            Instruction::Else,
        ]);
    }
    code.push(Instruction::Call(original));
    if copy.is_some() {
        code.push(Instruction::End);
    }
    code.extend([
        Instruction::GlobalGet(g.mode),
        Instruction::I32Eqz,
        Instruction::BrIf(0),
    ]);
    code.extend(results.iter().map(|_| Instruction::Drop));
    mode_is(&mut code, g, Mode::Capture, true);
    code.extend([
        Instruction::If(BlockType::Empty),
        Instruction::Block(BlockType::Empty),
        Instruction::GlobalGet(g.limit),
        Instruction::GlobalGet(g.top),
        Instruction::I32Sub,
        Instruction::I32Const(size as i32),
        Instruction::I32LtU,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(size as i32),
        Instruction::Call(shared.functions.grow),
        Instruction::End,
    ]);
    mode_is(&mut code, g, Mode::Capture, false);
    code.extend([
        Instruction::BrIf(0),
        Instruction::GlobalGet(g.top),
        Instruction::LocalTee(pointer),
        Instruction::I32Const(size as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(g.top),
    ]);
    let mut offset = 0;
    for &(global, ty) in saved_globals {
        code.extend([
            Instruction::LocalGet(pointer),
            Instruction::GlobalGet(global),
            store(ty, offset),
        ]);
        offset += value_bytes(ty);
    }
    code.extend([
        Instruction::LocalGet(pointer),
        Instruction::I32Const(payload as i32),
        Instruction::I32Store(memarg(payload)),
        Instruction::LocalGet(pointer),
        Instruction::I32Const(record::GLOBALS_IMAGE_MARKER as i32),
        Instruction::I32Store(memarg(payload + 4)),
        Instruction::GlobalGet(g.arena),
        Instruction::GlobalGet(g.top),
        Instruction::I32Store(memarg(header::TOP)),
        Instruction::GlobalGet(g.arena),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Store(memarg(header::TOP_CHUNK_BASE)),
        Instruction::I32Const(Mode::Captured.value() as i32),
        Instruction::GlobalSet(g.mode),
        Instruction::End,
        Instruction::End,
    ]);
    mode_is(&mut code, g, Mode::Captured, false);
    mode_is(&mut code, g, Mode::Failed, false);
    code.push(Instruction::I32And);
    trap_if(&mut code);
    code.extend(results.iter().map(|ty| zero(*ty)));
    function(&[ValType::I32], code)
}

/// `__wafflify_rewind(arena)`: checks the header and that a rewind is legal here (the parent in
/// CAPTURED, or a fresh instance that never started), loads the top fields, checks the top lies
/// in its chunk, and sets REWIND.
pub fn rewind(shared: &Shared) -> Function {
    let g = &shared.globals;
    let (arena, distance) = (0, 1);
    let mut code = vec![
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::MAGIC)),
        Instruction::I32Const(abi::ARENA_MAGIC as i32),
        Instruction::I32Ne,
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::ABI_REVISION)),
        Instruction::I32Const(abi::ABI_REVISION as i32),
        Instruction::I32Ne,
        Instruction::I32Or,
    ];
    trap_if(&mut code);
    mode_is(&mut code, g, Mode::Captured, true);
    code.extend([
        Instruction::GlobalGet(g.started),
        Instruction::I32Eqz,
        Instruction::GlobalGet(g.mode),
        Instruction::I32Eqz,
        Instruction::I32And,
        Instruction::I32Or,
        Instruction::I32Eqz,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::LocalGet(arena),
        Instruction::GlobalSet(g.arena),
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::TOP)),
        Instruction::GlobalSet(g.top),
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::TOP_CHUNK_BASE)),
        Instruction::GlobalSet(g.chunk),
        Instruction::GlobalGet(g.chunk),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::I32Add,
        Instruction::GlobalSet(g.limit),
        // chunk + 16 <= top <= limit, without wrapping.
        Instruction::GlobalGet(g.top),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32LtU,
        Instruction::GlobalGet(g.top),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Sub,
        Instruction::LocalTee(distance),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32LtU,
        Instruction::I32Or,
        Instruction::LocalGet(distance),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::I32GtU,
        Instruction::I32Or,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::I32Const(Mode::Rewind.value() as i32),
        Instruction::GlobalSet(g.mode),
    ]);
    function(&[ValType::I32], code)
}

pub fn getter(global: u32) -> Function {
    function(&[], vec![Instruction::GlobalGet(global)])
}

/// `grow(need)`: makes the current chunk one with at least `need` record bytes. It takes the
/// spare list's head when that is big enough, and otherwise grows memory. A refused growth sets
/// FAILED. Loop-free.
pub fn grow(shared: &Shared) -> Function {
    let g = &shared.globals;
    let (need, base, capacity) = (0, 1, 2);
    let mut code = vec![
        Instruction::Block(BlockType::Empty),
        Instruction::GlobalGet(g.arena),
        Instruction::I32Load(memarg(header::SPARE_HEAD)),
        Instruction::LocalTee(base),
        Instruction::If(BlockType::Empty),
        Instruction::LocalGet(base),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::LocalTee(capacity),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Sub,
        Instruction::LocalGet(need),
        Instruction::I32GeU,
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(g.arena),
        Instruction::LocalGet(base),
        Instruction::I32Load(memarg(chunk::NEXT_SPARE)),
        Instruction::I32Store(memarg(header::SPARE_HEAD)),
        Instruction::Br(2),
        Instruction::End,
        Instruction::End,
        // Pages for the header, the record and one header's slack, so a chunk that ends at the
        // top of the address space can give up its last 16 bytes and keep `base + capacity`
        // from wrapping.
        Instruction::LocalGet(need),
        Instruction::I32Const((2 * chunk::BYTES + PAGE_BYTES - 1) as i32),
        Instruction::I32Add,
        Instruction::I32Const(PAGE_SHIFT as i32),
        Instruction::I32ShrU,
        Instruction::LocalTee(capacity),
        Instruction::MemoryGrow(0),
        Instruction::LocalTee(base),
        Instruction::I32Const(-1),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(Mode::Failed.value() as i32),
        Instruction::GlobalSet(g.mode),
        Instruction::Return,
        Instruction::End,
        Instruction::LocalGet(base),
        Instruction::I32Const(PAGE_SHIFT as i32),
        Instruction::I32Shl,
        Instruction::LocalSet(base),
        Instruction::LocalGet(capacity),
        Instruction::I32Const(PAGE_SHIFT as i32),
        Instruction::I32Shl,
        Instruction::LocalSet(capacity),
        Instruction::LocalGet(base),
        Instruction::LocalGet(capacity),
        Instruction::I32Add,
        Instruction::I32Eqz,
        Instruction::If(BlockType::Empty),
        Instruction::LocalGet(capacity),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Sub,
        Instruction::LocalSet(capacity),
        Instruction::End,
        Instruction::End,
    ];
    code.extend([
        Instruction::LocalGet(base),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Store(memarg(chunk::PREVIOUS_BASE)),
        Instruction::LocalGet(base),
        Instruction::GlobalGet(g.top),
        Instruction::I32Store(memarg(chunk::PREVIOUS_TOP)),
        Instruction::LocalGet(base),
        Instruction::LocalGet(capacity),
        Instruction::I32Store(memarg(chunk::CAPACITY)),
        Instruction::LocalGet(base),
        Instruction::I32Const(0),
        Instruction::I32Store(memarg(chunk::NEXT_SPARE)),
        Instruction::LocalGet(base),
        Instruction::GlobalSet(g.chunk),
        Instruction::LocalGet(base),
        Instruction::LocalGet(capacity),
        Instruction::I32Add,
        Instruction::GlobalSet(g.limit),
        Instruction::LocalGet(base),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(g.top),
    ]);
    function(&[ValType::I32, ValType::I32], code)
}

/// `pop_chunk()`: called when a pop empties the current chunk. The first chunk stays current.
/// Any other moves the top back to its previous chunk and joins the spare list.
pub fn pop_chunk(shared: &Shared) -> Function {
    let g = &shared.globals;
    let old = 0;
    let code = vec![
        Instruction::GlobalGet(g.chunk),
        Instruction::LocalTee(old),
        Instruction::I32Load(memarg(chunk::PREVIOUS_BASE)),
        Instruction::I32Eqz,
        Instruction::BrIf(0),
        Instruction::LocalGet(old),
        Instruction::GlobalGet(g.arena),
        Instruction::I32Load(memarg(header::SPARE_HEAD)),
        Instruction::I32Store(memarg(chunk::NEXT_SPARE)),
        Instruction::GlobalGet(g.arena),
        Instruction::LocalGet(old),
        Instruction::I32Store(memarg(header::SPARE_HEAD)),
        Instruction::LocalGet(old),
        Instruction::I32Load(memarg(chunk::PREVIOUS_TOP)),
        Instruction::GlobalSet(g.top),
        Instruction::LocalGet(old),
        Instruction::I32Load(memarg(chunk::PREVIOUS_BASE)),
        Instruction::GlobalSet(g.chunk),
        Instruction::GlobalGet(g.chunk),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::I32Add,
        Instruction::GlobalSet(g.limit),
    ];
    function(&[ValType::I32], code)
}

/// The shared `push(site, function ID, size) -> base`: 0 when nothing was written (FAILED).
pub fn push(shared: &Shared) -> Function {
    let (site, function_id, size, pointer) = (0, 1, 2, 3);
    let g = &shared.globals;
    let mut code = Vec::new();
    mode_is(&mut code, g, Mode::Capture, false);
    code.push(Instruction::If(BlockType::Empty));
    mode_is(&mut code, g, Mode::Failed, false);
    trap_if(&mut code);
    code.extend([
        Instruction::I32Const(0),
        Instruction::Return,
        Instruction::End,
    ]);
    code.extend([
        Instruction::GlobalGet(g.limit),
        Instruction::GlobalGet(g.top),
        Instruction::I32Sub,
        Instruction::LocalGet(size),
        Instruction::I32LtU,
        Instruction::If(BlockType::Empty),
        Instruction::LocalGet(size),
        Instruction::Call(shared.functions.grow),
    ]);
    mode_is(&mut code, g, Mode::Capture, false);
    code.extend([
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(0),
        Instruction::Return,
        Instruction::End,
        Instruction::End,
        Instruction::GlobalGet(g.top),
        Instruction::LocalTee(pointer),
        Instruction::LocalGet(size),
        Instruction::I32Add,
        Instruction::GlobalSet(g.top),
        Instruction::GlobalGet(g.top),
        Instruction::I32Const(record::TRAILER_BYTES as i32),
        Instruction::I32Sub,
        Instruction::LocalTee(size),
        Instruction::LocalGet(site),
        Instruction::I32Store(memarg(0)),
        Instruction::LocalGet(size),
        Instruction::LocalGet(function_id),
        Instruction::I32Store(memarg(4)),
        Instruction::LocalGet(pointer),
    ]);
    function(&[ValType::I32], code)
}

/// The shared `pop(function ID, size) -> base`.
pub fn pop(shared: &Shared) -> Function {
    let (function_id, size, pointer) = (0, 1, 2);
    let g = &shared.globals;
    let mut code = Vec::new();
    mode_is(&mut code, g, Mode::Rewind, false);
    trap_if(&mut code);
    code.extend([
        Instruction::GlobalGet(g.top),
        Instruction::GlobalGet(g.chunk),
        Instruction::I32Sub,
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Sub,
        Instruction::LocalGet(size),
        Instruction::I32LtU,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::GlobalGet(g.top),
        Instruction::I32Const(4),
        Instruction::I32Sub,
        Instruction::I32Load(memarg(0)),
        Instruction::LocalGet(function_id),
        Instruction::I32Ne,
    ]);
    trap_if(&mut code);
    code.extend([
        Instruction::GlobalGet(g.top),
        Instruction::LocalGet(size),
        Instruction::I32Sub,
        Instruction::LocalTee(pointer),
        Instruction::GlobalSet(g.top),
    ]);
    pop_chunk_if_empty(&mut code, shared);
    code.push(Instruction::LocalGet(pointer));
    function(&[ValType::I32], code)
}

/// `save_L(site, values…, function ID)`: pushes one record of layout L.
pub fn save_helper(shared: &Shared, layout: &[ValType]) -> Function {
    let site = 0;
    let function_id = layout.len() as u32 + 1;
    let pointer = function_id + 1;
    let mut code = Vec::new();
    code.push(Instruction::Block(BlockType::Empty));
    push_record(
        &mut code,
        shared,
        layout,
        pointer,
        Value::Local(site),
        Value::Local(function_id),
        0,
    );
    let mut offset = 0;
    for (index, ty) in layout.iter().enumerate() {
        code.extend([
            Instruction::LocalGet(pointer),
            Instruction::LocalGet(index as u32 + 1),
            store(*ty, offset),
        ]);
        offset += value_bytes(*ty);
    }
    code.push(Instruction::End);
    function(&[ValType::I32], code)
}

/// `restore_L(function ID) -> (values…, site)`: pops one record of layout L.
pub fn restore_helper(shared: &Shared, layout: &[ValType]) -> Function {
    let (function_id, pointer) = (0, 1);
    let mut code = Vec::new();
    pop_record(
        &mut code,
        shared,
        layout,
        pointer,
        Value::Local(function_id),
    );
    let mut offset = 0;
    for ty in layout {
        code.extend([Instruction::LocalGet(pointer), load(*ty, offset)]);
        offset += value_bytes(*ty);
    }
    code.extend([Instruction::LocalGet(pointer), load(ValType::I32, offset)]);
    function(&[ValType::I32], code)
}

/// Signature of a layout's save helper.
pub fn save_signature(layout: &[ValType]) -> Vec<ValType> {
    let mut params = vec![ValType::I32];
    params.extend_from_slice(layout);
    params.push(ValType::I32);
    params
}

/// Results of a layout's restore helper.
pub fn restore_results(layout: &[ValType]) -> Vec<ValType> {
    let mut results = Vec::from(layout);
    results.push(ValType::I32);
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use ValType::{F64, I32, I64};

    /// A signature the module already has keeps its index; a new one is added once.
    #[test]
    fn type_table_reuses_and_adds_signatures() {
        let existing = [(0, vec![I32], vec![]), (1, vec![I32, I32], vec![I32])];
        let mut table = TypeTable::new(2, existing.into_iter());
        assert_eq!(table.index(&[I32, I32], &[I32]), 1);
        assert_eq!(table.index(&[I64], &[F64]), 2);
        assert_eq!(table.index(&[], &[I32]), 3);
        assert_eq!(table.index(&[I64], &[F64]), 2);
        assert_eq!(table.added, [(vec![I64], vec![F64]), (vec![], vec![I32])]);
    }

    /// Layouts are numbered in first-use order, and each has a save then a restore helper.
    #[test]
    fn layout_helpers_are_shared_by_layout() {
        let levers = Levers::default();
        let functions = PassFunctions::after(10, &levers);
        let mut shared = Shared::new(
            levers,
            PassGlobals::after(0),
            functions,
            TypeTable::new(0, core::iter::empty()),
        );
        let first = shared.layout_helpers(&[I32, I64]);
        let second = shared.layout_helpers(&[I64]);
        assert_eq!(first, (functions.layouts, functions.layouts + 1));
        assert_eq!(second, (functions.layouts + 2, functions.layouts + 3));
        assert_eq!(shared.layout_helpers(&[I32, I64]), first);
        assert_eq!(shared.layouts.len(), 2);
    }
}
