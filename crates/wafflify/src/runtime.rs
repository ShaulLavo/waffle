//! Code the pass generates once per module (S4 §4.5–4.7): the leaf, the root wrapper, the ABI
//! exports, arena chunk management, and the record and layout helpers.
//!
//! None of it depends on how a function's body is rewritten. A rewritten body only calls these
//! functions, reads the mode global, and pushes or pops its records through [`push_record`] and
//! [`pop_record`] or a layout's save and restore helpers.
//!
//! **Records.** A record is the payload in its function's layout, then the trailer
//! `u32 site, u32 function ID`. Push and pop check bounds before they touch memory:
//! - a push that does not fit takes a spare chunk or grows memory by one chunk, every chunk
//!   sized for the module's largest record, and a refused growth sets FAILED, after which no
//!   frame writes anything;
//! - a pop checks that a whole record lies above the chunk's header and that its function ID
//!   matches, and when it empties a chunk it moves to the previous one and lists the emptied chunk
//!   as spare, so later forks reuse it.
//!
//! **Record helpers** ([`Levers::record_helpers`]): the bounds check, growth and trailer of a
//! push, and the checks of a pop, live in two shared functions instead of being written out at
//! every push and pop.

use crate::abi::{self, Mode, chunk, header, record};
use alloc::collections::BTreeMap;
use alloc::vec;
use alloc::vec::Vec;
use core::cell::Cell;
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasm_encoder::{BlockType, Encode, Function, Instruction, MemArg, MemArgTarget};
use wasmparser::ValType;

/// The largest record the pass emits: one frame's saved values, or the globals image. A larger
/// one is rejected (`record-too-large`); it is also the most a single growth asks for.
pub const MAX_RECORD_BYTES: u32 = 1024 * 1024;

/// Encoding choices for the generated code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Levers {
    pub record_helpers: bool,
}

impl Default for Levers {
    fn default() -> Self {
        Levers {
            record_helpers: true,
        }
    }
}

/// A value or operator the generated code cannot handle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuntimeError {
    /// A reference in a record layout or the globals image. Admission keeps references from
    /// being live across a site and leaves mutable reference globals out of the image, so the
    /// pass never asks a record to hold one.
    Unrecordable(ValType),
    /// A type `wasm-encoder` cannot re-encode: a heap type given as a rec-group or canonical
    /// index, which only a validator's resolved types contain.
    Unencodable(ValType),
    /// An input operator `wasm-encoder` cannot re-encode, by its index in the function's
    /// operators. The input was validated, so this is a gap in the re-encoder.
    UnencodableOperator(u32),
    /// The resume bodies would land at a different index than the one their prologues and
    /// outlined functions call: a pass bug.
    ResumeIndex { called: u32, placed: u32 },
}

pub fn encode_type(ty: ValType) -> Result<wasm_encoder::ValType, RuntimeError> {
    RoundtripReencoder
        .val_type(ty)
        .map_err(|_| RuntimeError::Unencodable(ty))
}

/// The typed zero of a value type.
pub fn zero(ty: ValType) -> Result<Instruction<'static>, RuntimeError> {
    Ok(match ty {
        ValType::I32 => Instruction::I32Const(0),
        ValType::I64 => Instruction::I64Const(0),
        ValType::F32 => Instruction::F32Const(0.0f32.into()),
        ValType::F64 => Instruction::F64Const(0.0f64.into()),
        ValType::V128 => Instruction::V128Const(0),
        ValType::Ref(reference) => {
            let heap = RoundtripReencoder
                .heap_type(reference.heap_type())
                .map_err(|_| RuntimeError::Unencodable(ty))?;
            Instruction::RefNull(heap)
        }
    })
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

/// Each layout has a save helper and then a restore helper.
pub const HELPERS_PER_LAYOUT: u32 = 2;

/// Names of the functions every transformed module has, in index order from the leaf.
pub const FUNCTION_NAMES: [&str; 7] = [
    "__wafflify_leaf",
    "__wafflify_root",
    "__wafflify_rewind",
    "__wafflify_state",
    "__wafflify_arena",
    "__wafflify_grow",
    "__wafflify_pop_chunk",
];
/// Names of the shared record helpers, which follow those functions with `record_helpers`.
pub const RECORD_HELPER_NAMES: [&str; 2] = ["__wafflify_push", "__wafflify_pop"];
const ALWAYS: u32 = FUNCTION_NAMES.len() as u32;

/// Every name the pass gives its functions starts with this.
pub const GENERATED_PREFIX: &str = "__wafflify_";
/// A rewind copy is named its function's name and this suffix; a function without a name has an
/// unnamed copy.
pub const REWIND_COPY_SUFFIX: &str = "$rewind";
/// A split copy's resume body is named its function's name and this suffix; its restore prologue
/// keeps the copy's name.
pub const RESUME_BODY_SUFFIX: &str = "$resume";
/// A function outlined from one of a function's bodies (a region or a restore function) is
/// named the function's name, this suffix and its number.
pub const OUTLINED_SUFFIX: &str = "$outlined";
/// Layout `i`'s save helper is named this prefix and `i`.
pub const SAVE_HELPER_PREFIX: &str = "__wafflify_save_";
/// Layout `i`'s restore helper is named this prefix and `i`.
pub const RESTORE_HELPER_PREFIX: &str = "__wafflify_restore_";

impl PassFunctions {
    pub fn after(functions: u32, levers: &Levers) -> PassFunctions {
        let record = if levers.record_helpers {
            RECORD_HELPER_NAMES.len() as u32
        } else {
            0
        };
        PassFunctions {
            leaf: functions,
            root: functions + 1,
            rewind: functions + 2,
            state: functions + 3,
            arena: functions + 4,
            grow: functions + 5,
            pop_chunk: functions + 6,
            push: functions + ALWAYS,
            pop: functions + ALWAYS + 1,
            layouts: functions + ALWAYS + record,
        }
    }

    /// Layout `layout`'s save helper; its restore helper follows. With the layout count, the
    /// first function after every layout helper, where the resume bodies start.
    pub fn layout_helper(&self, layout: u32) -> u32 {
        self.layouts + HELPERS_PER_LAYOUT * layout
    }

    /// The functions before the layout helpers with their names, in index order.
    pub fn names(&self, levers: &Levers) -> impl Iterator<Item = (u32, &'static str)> + use<> {
        let record: &[&'static str] = if levers.record_helpers {
            &RECORD_HELPER_NAMES
        } else {
            &[]
        };
        (self.leaf..).zip(FUNCTION_NAMES.iter().chain(record).copied())
    }
}

/// Function types: the module's own, then the ones the pass adds.
pub struct TypeTable {
    existing: BTreeMap<Vec<u8>, u32>,
    pub base: u32,
    pub added: Vec<(Vec<ValType>, Vec<ValType>)>,
    added_index: BTreeMap<Vec<u8>, u32>,
}

fn signature_key(params: &[ValType], results: &[ValType]) -> Result<Vec<u8>, RuntimeError> {
    let mut key = Vec::new();
    (params.len() as u32).encode(&mut key);
    for ty in params.iter().chain(results) {
        encode_type(*ty)?.encode(&mut key);
    }
    Ok(key)
}

impl TypeTable {
    pub fn new(
        base: u32,
        existing: impl Iterator<Item = (u32, Vec<ValType>, Vec<ValType>)>,
    ) -> Result<TypeTable, RuntimeError> {
        let mut map = BTreeMap::new();
        for (index, params, results) in existing {
            map.entry(signature_key(&params, &results)?)
                .or_insert(index);
        }
        Ok(TypeTable {
            existing: map,
            base,
            added: Vec::new(),
            added_index: BTreeMap::new(),
        })
    }

    /// A table for a module with no types of its own to reuse.
    pub fn empty(base: u32) -> TypeTable {
        TypeTable {
            existing: BTreeMap::new(),
            base,
            added: Vec::new(),
            added_index: BTreeMap::new(),
        }
    }

    pub fn index(&mut self, params: &[ValType], results: &[ValType]) -> Result<u32, RuntimeError> {
        let key = signature_key(params, results)?;
        if let Some(index) = self.existing.get(&key) {
            return Ok(*index);
        }
        if let Some(index) = self.added_index.get(&key) {
            return Ok(*index);
        }
        let index = self.base + self.added.len() as u32;
        self.added.push((Vec::from(params), Vec::from(results)));
        self.added_index.insert(key, index);
        Ok(index)
    }

    /// Forgets the types added after the first `added` ones.
    fn truncate(&mut self, added: usize) {
        let end = self.base + added as u32;
        self.added.truncate(added);
        self.added_index.retain(|_, index| *index < end);
    }
}

/// How many types and layouts [`Shared`] held at one point, so a body emitted after it and then
/// discarded leaves nothing behind.
#[derive(Clone, Copy)]
pub struct SharedMark {
    types: usize,
    layouts: usize,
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
    /// The record size [`grow`] sized the chunks for, once it is built.
    chunk_class: Cell<Option<u32>>,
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
            chunk_class: Cell::new(None),
        }
    }

    /// Debug builds check that a record fits the chunks [`grow`] was built for. The class is
    /// only as large as the records known when `grow` was built, so a later, larger record would
    /// trap at run time.
    fn check_chunk_class(&self, record: u32) {
        debug_assert!(
            self.chunk_class.get().is_none_or(|class| record <= class),
            "a {record}-byte record is above the chunk class: build `grow` after every layout \
             and the globals image"
        );
    }

    /// The largest record a push asks for: a layout's record or the globals image.
    pub fn largest_record(&self, saved_globals: &[ValType]) -> Result<u32, RuntimeError> {
        let mut largest = record_bytes(saved_globals)?;
        for layout in &self.layouts {
            largest = largest.max(record_bytes(layout)?);
        }
        Ok(largest)
    }

    /// The save and restore helpers of a layout, created on first use. A layout with a
    /// reference is an error: a record can't hold one.
    pub fn layout_helpers(&mut self, layout: &[ValType]) -> Result<(u32, u32), RuntimeError> {
        payload_bytes(layout)?;
        let key = signature_key(layout, &[])?;
        let index = match self.layout_index.get(&key) {
            Some(index) => *index,
            None => {
                self.check_chunk_class(record_bytes(layout)?);
                let index = self.layouts.len() as u32;
                self.layouts.push(Vec::from(layout));
                self.layout_index.insert(key, index);
                index
            }
        };
        let save = self.functions.layout_helper(index);
        Ok((save, save + 1))
    }

    pub fn mark(&self) -> SharedMark {
        SharedMark {
            types: self.types.added.len(),
            layouts: self.layouts.len(),
        }
    }

    /// Forgets every type and layout added since `mark`.
    pub fn rollback(&mut self, mark: SharedMark) {
        self.types.truncate(mark.types);
        self.layouts.truncate(mark.layouts);
        let end = mark.layouts as u32;
        self.layout_index.retain(|_, index| *index < end);
    }

    /// The first function after every layout helper so far: the first resume body, once every
    /// layout exists.
    pub fn after_layouts(&self) -> u32 {
        self.functions.layout_helper(self.layouts.len() as u32)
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

pub fn store(ty: ValType, offset: u32) -> Result<Instruction<'static>, RuntimeError> {
    let arg = memarg(offset);
    Ok(match ty {
        ValType::I32 => Instruction::I32Store(arg),
        ValType::I64 => Instruction::I64Store(arg),
        ValType::F32 => Instruction::F32Store(arg),
        ValType::F64 => Instruction::F64Store(arg),
        ValType::V128 => Instruction::V128Store(arg),
        ValType::Ref(_) => return Err(RuntimeError::Unrecordable(ty)),
    })
}

pub fn load(ty: ValType, offset: u32) -> Result<Instruction<'static>, RuntimeError> {
    let arg = memarg(offset);
    Ok(match ty {
        ValType::I32 => Instruction::I32Load(arg),
        ValType::I64 => Instruction::I64Load(arg),
        ValType::F32 => Instruction::F32Load(arg),
        ValType::F64 => Instruction::F64Load(arg),
        ValType::V128 => Instruction::V128Load(arg),
        ValType::Ref(_) => return Err(RuntimeError::Unrecordable(ty)),
    })
}

/// Bytes a value takes in a record.
pub fn value_bytes(ty: ValType) -> Result<u32, RuntimeError> {
    match ty {
        ValType::I32 | ValType::F32 => Ok(4),
        ValType::I64 | ValType::F64 => Ok(8),
        ValType::V128 => Ok(16),
        ValType::Ref(_) => Err(RuntimeError::Unrecordable(ty)),
    }
}

pub fn payload_bytes(layout: &[ValType]) -> Result<u32, RuntimeError> {
    layout.iter().map(|ty| value_bytes(*ty)).sum()
}

/// A whole record: the payload and the trailer.
pub fn record_bytes(layout: &[ValType]) -> Result<u32, RuntimeError> {
    Ok(payload_bytes(layout)? + record::TRAILER_BYTES)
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
) -> Result<(), RuntimeError> {
    let payload = payload_bytes(layout)?;
    let size = payload + record::TRAILER_BYTES;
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
        return Ok(());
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
        Instruction::I32Store(memarg(payload + record::SITE_ID)),
        Instruction::LocalGet(pointer),
        function_id.get(),
        Instruction::I32Store(memarg(payload + record::FUNCTION_ID)),
    ]);
    Ok(())
}

/// Emits a pop of one record into `pointer`, trapping unless the mode is REWIND, a whole record
/// lies above the chunk header, and its function ID matches.
pub fn pop_record(
    code: &mut Vec<Instruction<'static>>,
    shared: &Shared,
    layout: &[ValType],
    pointer: u32,
    function_id: Value,
) -> Result<(), RuntimeError> {
    let payload = payload_bytes(layout)?;
    let size = payload + record::TRAILER_BYTES;
    let globals = &shared.globals;
    if shared.levers.record_helpers {
        code.extend([
            function_id.get(),
            Instruction::I32Const(size as i32),
            Instruction::Call(shared.functions.pop),
            Instruction::LocalSet(pointer),
        ]);
        return Ok(());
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
        Instruction::I32Load(memarg(payload + record::FUNCTION_ID)),
        function_id.get(),
        Instruction::I32Ne,
    ]);
    trap_if(code);
    pop_chunk_if_empty(code, shared);
    Ok(())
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

/// A generated function body. Every local the generated code declares is an `i32`.
fn function(i32_locals: u32, code: Vec<Instruction<'static>>) -> Function {
    let mut function = Function::new([(i32_locals, wasm_encoder::ValType::I32)]);
    for instruction in &code {
        function.instruction(instruction);
    }
    function.instruction(&Instruction::End);
    function
}

/// A Wasm page.
pub const PAGE_SHIFT: u32 = 16;
pub const PAGE_BYTES: u32 = 1 << PAGE_SHIFT;
/// What `memory.grow` returns when it refuses to grow.
pub const MEMORY_GROW_FAILED: i32 = -1;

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
        Instruction::I32Const(abi::suspend::RESUMED as i32),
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
        Instruction::I32Const(u32::MAX as i32),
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
        Instruction::I32Const(abi::suspend::CAPTURING as i32),
    ]);
    function(0, code)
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
) -> Result<Function, RuntimeError> {
    let g = &shared.globals;
    let pointer = params.len() as u32;
    let types: Vec<ValType> = saved_globals.iter().map(|(_, ty)| *ty).collect();
    let payload = payload_bytes(&types)?;
    let size = payload + record::TRAILER_BYTES;
    shared.check_chunk_class(size);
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
        Instruction::I32Load(memarg(payload + record::FUNCTION_ID)),
        Instruction::I32Const(record::GLOBALS_IMAGE_MARKER as i32),
        Instruction::I32Ne,
        Instruction::LocalGet(pointer),
        Instruction::I32Load(memarg(payload + record::SITE_ID)),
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
            load(ty, offset)?,
            Instruction::GlobalSet(global),
        ]);
        offset += value_bytes(ty)?;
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
            store(ty, offset)?,
        ]);
        offset += value_bytes(ty)?;
    }
    code.extend([
        Instruction::LocalGet(pointer),
        Instruction::I32Const(payload as i32),
        Instruction::I32Store(memarg(payload + record::SITE_ID)),
        Instruction::LocalGet(pointer),
        Instruction::I32Const(record::GLOBALS_IMAGE_MARKER as i32),
        Instruction::I32Store(memarg(payload + record::FUNCTION_ID)),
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
    for ty in results {
        code.push(zero(*ty)?);
    }
    Ok(function(1, code))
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
    function(1, code)
}

pub fn getter(global: u32) -> Function {
    function(0, vec![Instruction::GlobalGet(global)])
}

/// Pages in each grown chunk of a module whose largest record is `largest_record` bytes: room
/// for the chunk header, the record and one header's slack, so a chunk that ends at the top of
/// the address space can give up its last 16 bytes and keep `base + capacity` from wrapping.
pub fn chunk_pages(largest_record: u32) -> u32 {
    (largest_record + 2 * chunk::BYTES).div_ceil(PAGE_BYTES)
}

/// `grow(need)`: makes the current chunk a fresh one.
///
/// Every chunk it makes has one size, [`chunk_pages`] of `largest_record`, the largest record
/// any push in the module asks for. Any spare chunk therefore fits any record, so it takes the
/// spare list's head and grows memory only when the list is empty: loop-free, and memory stays
/// flat once the deepest fork's chunks exist. A refused growth sets FAILED. A `need` above
/// `largest_record` breaks the pass's own sizing and traps.
pub fn grow(shared: &Shared, largest_record: u32) -> Function {
    debug_assert!(
        shared
            .largest_record(&[])
            .is_ok_and(|layouts| layouts <= largest_record),
        "a layout's record is above the chunk class of {largest_record} bytes"
    );
    shared.chunk_class.set(Some(largest_record));
    let g = &shared.globals;
    let pages = chunk_pages(largest_record);
    let (need, base, capacity) = (0, 1, 2);
    let mut code = vec![
        Instruction::LocalGet(need),
        Instruction::I32Const(largest_record as i32),
        Instruction::I32GtU,
    ];
    trap_if(&mut code);
    code.extend([
        Instruction::Block(BlockType::Empty),
        Instruction::GlobalGet(g.arena),
        Instruction::I32Load(memarg(header::SPARE_HEAD)),
        Instruction::LocalTee(base),
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(g.arena),
        Instruction::LocalGet(base),
        Instruction::I32Load(memarg(chunk::NEXT_SPARE)),
        Instruction::I32Store(memarg(header::SPARE_HEAD)),
        Instruction::LocalGet(base),
        Instruction::I32Load(memarg(chunk::CAPACITY)),
        Instruction::LocalSet(capacity),
        Instruction::Br(1),
        Instruction::End,
        Instruction::I32Const(pages as i32),
        Instruction::MemoryGrow(0),
        Instruction::LocalTee(base),
        Instruction::I32Const(MEMORY_GROW_FAILED),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(Mode::Failed.value() as i32),
        Instruction::GlobalSet(g.mode),
        Instruction::Return,
        Instruction::End,
        Instruction::LocalGet(base),
        Instruction::I32Const(PAGE_SHIFT as i32),
        Instruction::I32Shl,
        Instruction::LocalTee(base),
        Instruction::I32Const((pages << PAGE_SHIFT) as i32),
        Instruction::LocalTee(capacity),
        Instruction::I32Add,
        Instruction::I32Eqz,
        Instruction::If(BlockType::Empty),
        Instruction::LocalGet(capacity),
        Instruction::I32Const(chunk::BYTES as i32),
        Instruction::I32Sub,
        Instruction::LocalSet(capacity),
        Instruction::End,
        Instruction::End,
    ]);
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
    function(2, code)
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
    function(1, code)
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
        Instruction::I32Store(memarg(record::SITE_ID)),
        Instruction::LocalGet(size),
        Instruction::LocalGet(function_id),
        Instruction::I32Store(memarg(record::FUNCTION_ID)),
        Instruction::LocalGet(pointer),
    ]);
    function(1, code)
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
        Instruction::I32Const(record::TRAILER_BYTES as i32),
        Instruction::I32Sub,
        Instruction::I32Load(memarg(record::FUNCTION_ID)),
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
    function(1, code)
}

/// `save_L(site, values…, function ID)`: pushes one record of layout L.
pub fn save_helper(shared: &Shared, layout: &[ValType]) -> Result<Function, RuntimeError> {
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
    )?;
    let mut offset = 0;
    for (index, ty) in layout.iter().enumerate() {
        code.extend([
            Instruction::LocalGet(pointer),
            Instruction::LocalGet(index as u32 + 1),
            store(*ty, offset)?,
        ]);
        offset += value_bytes(*ty)?;
    }
    code.push(Instruction::End);
    Ok(function(1, code))
}

/// `restore_L(function ID) -> (values…, site)`: pops one record of layout L.
pub fn restore_helper(shared: &Shared, layout: &[ValType]) -> Result<Function, RuntimeError> {
    let (function_id, pointer) = (0, 1);
    let mut code = Vec::new();
    pop_record(
        &mut code,
        shared,
        layout,
        pointer,
        Value::Local(function_id),
    )?;
    let mut offset = 0;
    for ty in layout {
        code.extend([Instruction::LocalGet(pointer), load(*ty, offset)?]);
        offset += value_bytes(*ty)?;
    }
    code.extend([
        Instruction::LocalGet(pointer),
        Instruction::I32Load(memarg(offset + record::SITE_ID)),
    ]);
    Ok(function(1, code))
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

    fn shared(levers: Levers) -> Shared {
        let functions = PassFunctions::after(10, &levers);
        let types = TypeTable::new(0, core::iter::empty()).expect("types");
        Shared::new(levers, PassGlobals::after(0), functions, types)
    }

    /// A signature the module already has keeps its index; a new one is added once.
    #[test]
    fn type_table_reuses_and_adds_signatures() {
        let existing = [(0, vec![I32], vec![]), (1, vec![I32, I32], vec![I32])];
        let mut table = TypeTable::new(2, existing.into_iter()).expect("types");
        assert_eq!(table.index(&[I32, I32], &[I32]), Ok(1));
        assert_eq!(table.index(&[I64], &[F64]), Ok(2));
        assert_eq!(table.index(&[], &[I32]), Ok(3));
        assert_eq!(table.index(&[I64], &[F64]), Ok(2));
        assert_eq!(table.added, [(vec![I64], vec![F64]), (vec![], vec![I32])]);
    }

    /// Layouts are numbered in first-use order, and each has a save then a restore helper.
    #[test]
    fn layout_helpers_are_shared_by_layout() {
        let mut shared = shared(Levers::default());
        let layouts = shared.functions.layouts;
        let first = shared.layout_helpers(&[I32, I64]);
        let second = shared.layout_helpers(&[I64]);
        assert_eq!(first, Ok((layouts, layouts + 1)));
        assert_eq!(second, Ok((layouts + 2, layouts + 3)));
        assert_eq!(shared.after_layouts(), layouts + 4);
        assert_eq!(shared.layout_helpers(&[I32, I64]), first);
        assert_eq!(shared.layouts.len(), 2);
    }

    /// A chunk holds its header, the largest record and one header's slack.
    #[test]
    fn chunks_fit_the_largest_record() {
        let slack = 2 * chunk::BYTES;
        assert_eq!(chunk_pages(252), 1);
        assert_eq!(chunk_pages(PAGE_BYTES - slack), 1);
        assert_eq!(chunk_pages(PAGE_BYTES - slack + 1), 2);
        assert_eq!(chunk_pages(MAX_RECORD_BYTES), 17);
    }

    /// `grow` fixes the chunk size, so a layout registered after it must still fit its chunks.
    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "chunk class")]
    fn a_layout_registered_after_growth_must_fit_its_chunks() {
        let mut shared = shared(Levers::default());
        shared.layout_helpers(&[I32]).expect("layout");
        let class = shared.largest_record(&[]).expect("records");
        grow(&shared, class);
        let _ = shared.layout_helpers(&[I64, I64]);
    }

    /// The oracle tells a trap in generated code from a program trap by this prefix.
    #[test]
    fn every_generated_name_has_the_prefix() {
        let names = FUNCTION_NAMES
            .iter()
            .chain(&RECORD_HELPER_NAMES)
            .chain(&GLOBAL_NAMES);
        let helpers = [SAVE_HELPER_PREFIX, RESTORE_HELPER_PREFIX];
        for name in names.chain(&helpers) {
            assert!(name.starts_with(GENERATED_PREFIX), "{name}");
        }
    }

    /// A record never holds a reference: every path that would store or load one is an error,
    /// never an `i32` access.
    #[test]
    fn references_are_unrecordable() {
        let funcref = ValType::FUNCREF;
        let unrecordable = Err(RuntimeError::Unrecordable(funcref));
        assert_eq!(value_bytes(funcref), unrecordable);
        assert_eq!(payload_bytes(&[I32, funcref]), unrecordable);
        assert_eq!(record_bytes(&[funcref]), unrecordable);
        assert_eq!(store(funcref, 0).map(|_| ()), unrecordable.map(|_| ()));
        assert_eq!(load(funcref, 0).map(|_| ()), unrecordable.map(|_| ()));
        for levers in [
            Levers {
                record_helpers: true,
            },
            Levers {
                record_helpers: false,
            },
        ] {
            let mut shared = shared(levers);
            assert_eq!(
                shared.layout_helpers(&[I64, funcref]),
                Err(RuntimeError::Unrecordable(funcref))
            );
            assert!(shared.layouts.is_empty());
            let error = Err(RuntimeError::Unrecordable(funcref));
            assert_eq!(save_helper(&shared, &[funcref]).map(|_| ()), error);
            assert_eq!(restore_helper(&shared, &[funcref]).map(|_| ()), error);
            let root = root(&shared, 0, None, &[], &[], &[(0, I32), (1, funcref)]);
            assert_eq!(root.map(|_| ()), error);
        }
        assert!(
            zero(funcref).is_ok(),
            "a reference result still has a typed zero"
        );
    }
}
