//! The projected size of the fork transform (S4 §7 G4 "Size"), before any transform code exists.
//!
//! Each item below is the code §4.4–§4.6 says the pass emits, written out as instruction
//! templates and measured by encoding them with `wasm-encoder`, so every index, depth and
//! constant gets its real LEB128 width. The templates are the byte model:
//!
//! | Item | Per | Code |
//! |---|---|---|
//! | post-call check | site | `global.get $mode; if; i32.const k; local.set $site; br $capture; end` |
//! | split call | site | `block $after (type)`, `block $rw`, `br $after`, two `end`s, typed zeros and a second copy of the call. An indirect site adds `local.tee $idx`, `local.get $idx` and the pre-call check `local.get $idx; call $validate_T`. |
//! | capture epilogue | function | `block $trap`, `block $capture`, `block $body (result R*)`, `end; return; end`, then CAPTURE (bounds check, `$t = $top`, one store per U(F) local, the trailer, `$top` bump, typed zero results, `return`), FAILED (typed zeros, `return`), `end; unreachable` |
//! | entry restore | function | `global.get $mode; if`, REWIND check, the pop with its read-side bounds check, function ID check, `$site` load, one load per U(F) local, the eager chunk move. The `if` is shared with the body's first routing check. |
//! | routing check | merged group | `global.get $mode; if; local.get $site; i32.const base; i32.sub; br_table …; end` with one entry per site in the group's range, each at its relative depth, minus the header of the check merged with the entry |
//! | route block | nested target | `block; end` (a site's two blocks are in its split call, a routed `if`'s in its trampolines) |
//! | `if` trampoline | routed `if` | condition to a local and back, a join block, the NORMAL `br` over the trampolines; per routed arm a block, `i32.const`, `local.set`, `br`. The arm blocks are the `if`'s route targets. |
//! | normalization spill | value | `local.set; local.get`, for values beneath a site, outer values and parameters of constructs with a site, catch payloads, and the results of a site with values beneath it |
//! | catch guard | catch landing | `global.get $mode; if; unreachable; end` |
//! | locals | function | one declaration group for the i32 temporaries and i32 spills, one per other spill type, and the growth of the group count |
//! | body size | function | growth of the body's size prefix |
//! | block types | multi-value site or function | a `[] -> R*` type entry for each `$after` or `$body` block with more than one result, never shared |
//! | module | module | six pass globals and the ABI global, four exports, the root wrapper (a save and a restore per mutable numeric global), the leaf, the growth and pop helpers, one validator per indirect call type, three function types, the table-slot-to-function-ID map (4 bytes per slot) when there are indirect sites, and the growth of the grown sections' count and size prefixes |
//!
//! U(F) holds the function's own locals live across a site (§4.4 step 3), the `$idx` local when
//! the function has an indirect site, and the spill locals live across a site: values beneath a
//! site, and outer values of every construct with a site around it. Spill locals are coalesced
//! by type.
//!
//! The projection is an upper bound on this table: a site ID constant is sized at the function's
//! largest ID, a spill local index at the function's last spill local, a multi-value block type
//! index at five bytes, every multi-value block type gets its own entry, and the removed
//! `wafflify.suspend` import is not credited. It assumes the push and pop are inlined in every
//! closure function, as §4.4 steps 5 and 6 specify; shared helpers would be smaller.

use crate::abi::{self, Mode, header, record};
use crate::module::{Callee, REFERENCED_FUNCTIONS};
use crate::shape::{CAPTURE_LABEL, Check, Normalization, Spills};
use alloc::borrow::Cow;
use alloc::vec::Vec;
use wasm_encoder::{BlockType, Encode, Instruction, MemArg, MemArgTarget};
use wasmparser::ValType;

/// Bytes per item, summed over the closure.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Projection {
    pub post_call_checks: u64,
    pub split_calls: u64,
    pub capture_epilogues: u64,
    pub entry_restores: u64,
    pub routing_checks: u64,
    pub route_blocks: u64,
    pub if_trampolines: u64,
    pub normalization_spills: u64,
    pub catch_guards: u64,
    pub locals: u64,
    pub body_size_prefixes: u64,
    pub block_types: u64,
    pub module: u64,
}

impl Projection {
    pub fn total(&self) -> u64 {
        self.post_call_checks
            + self.split_calls
            + self.capture_epilogues
            + self.entry_restores
            + self.routing_checks
            + self.route_blocks
            + self.if_trampolines
            + self.normalization_spills
            + self.catch_guards
            + self.locals
            + self.body_size_prefixes
            + self.block_types
            + self.module
    }
}

impl core::ops::AddAssign for Projection {
    fn add_assign(&mut self, other: Projection) {
        self.post_call_checks += other.post_call_checks;
        self.split_calls += other.split_calls;
        self.capture_epilogues += other.capture_epilogues;
        self.entry_restores += other.entry_restores;
        self.routing_checks += other.routing_checks;
        self.route_blocks += other.route_blocks;
        self.if_trampolines += other.if_trampolines;
        self.normalization_spills += other.normalization_spills;
        self.catch_guards += other.catch_guards;
        self.locals += other.locals;
        self.body_size_prefixes += other.body_size_prefixes;
        self.block_types += other.block_types;
        self.module += other.module;
    }
}

/// Index spaces the pass appends to. Pass globals and functions come after the module's own.
#[derive(Clone, Copy, Debug)]
pub struct Indices {
    pub globals: u32,
    pub functions: u32,
    pub types: u32,
}

impl Indices {
    fn global(&self, slot: PassGlobal) -> u32 {
        self.globals + slot as u32
    }

    fn function(&self, slot: PassFunction) -> u32 {
        self.functions + slot as u32
    }
}

/// Globals the pass appends: the mode, the arena top, the current chunk's base and limit, the
/// `$started` flag and the arena address. The exported ABI global comes after them.
#[derive(Clone, Copy)]
enum PassGlobal {
    Mode,
    Top,
    ChunkBase,
    ChunkLimit,
    Started,
    Arena,
}

/// Pass globals plus the exported ABI global.
const NEW_GLOBALS: u64 = 7;

/// Functions the pass appends, in order: the growth and pop helpers, then one validator per
/// indirect call type. The root wrapper, leaf and the three exports follow; no projected code
/// calls them by index.
#[derive(Clone, Copy)]
enum PassFunction {
    Grow,
    PopChunk,
    Validators,
}

/// The widest LEB128 a type index can take: a new multi-value block type is sized at it.
const MULTI_VALUE_TYPE_INDEX_BYTES: u64 = 5;
/// Bytes of one table-slot-to-function-ID map entry.
const MAP_ENTRY_BYTES: u64 = 4;
/// A WebAssembly page is `1 << PAGE_SHIFT` bytes.
const PAGE_SHIFT: i32 = 16;
/// What `memory.grow` returns when it refuses to grow.
const MEMORY_GROW_FAILED: i32 = -1;
/// Sections the pass grows: type, function, global, export, code and data.
const GROWN_SECTIONS: u64 = 6;
/// A section's count and size prefixes are LEB128 `u32`s of one to five bytes, so each grows by
/// at most four.
const PREFIX_GROWTH: u64 = 2 * 4;

/// One site, as the model needs it.
pub struct SiteModel {
    pub indirect: bool,
    pub call_bytes: u32,
    pub zero_bytes: u32,
    /// The call returns more than one value, so `$after` needs a new block type.
    pub multi_value: bool,
    /// Number of results, for the block type entry.
    pub results: u32,
    pub post_check_depth: u32,
}

/// One closure function, as the model needs it.
pub struct FunctionModel<'a> {
    pub function_id: u32,
    pub locals: u32,
    /// Local declaration groups in the original body.
    pub local_groups: u32,
    pub body_bytes: u32,
    pub results: &'a [ValType],
    /// Index and type of each local in U(F), the pass's temporaries included.
    pub saved: &'a [(u32, ValType)],
    pub spills: Spills,
    pub sites: &'a [SiteModel],
    /// The first site ID in this function; IDs are dense in depth-first order.
    pub first_site: u32,
    pub checks: &'a [Check],
    pub nested_targets: u32,
    pub routed_ifs: u32,
    pub routed_if_arms: u32,
    pub normalization: Normalization,
    pub catch_landings: u32,
}

fn encoded(instructions: &[Instruction<'_>]) -> u64 {
    let mut sink = Vec::new();
    for instruction in instructions {
        instruction.encode(&mut sink);
    }
    sink.len() as u64
}

fn leb(value: u64) -> u64 {
    let mut sink = Vec::new();
    value.encode(&mut sink);
    sink.len() as u64
}

/// LEB128 width of an index.
pub fn leb_bytes(value: u64) -> u32 {
    leb(value) as u32
}

/// Bytes of a second copy of a site's call instruction.
pub fn call_bytes(callee: Callee) -> u32 {
    let instruction = match callee {
        Callee::Direct(function) => Instruction::Call(function),
        Callee::Indirect { type_index, table } if table == REFERENCED_FUNCTIONS => {
            Instruction::CallRef(type_index)
        }
        Callee::Indirect { type_index, table } => Instruction::CallIndirect {
            type_index,
            table_index: table,
        },
    };
    encoded(&[instruction]) as u32
}

fn memarg(offset: u32) -> MemArg {
    MemArg {
        offset: u64::from(offset),
        align: 0,
        target: MemArgTarget::Memory(0),
        ordering: None,
    }
}

fn zero(ty: ValType) -> Instruction<'static> {
    match ty {
        ValType::I32 => Instruction::I32Const(0),
        ValType::I64 => Instruction::I64Const(0),
        ValType::F32 => Instruction::F32Const(0.0f32.into()),
        ValType::F64 => Instruction::F64Const(0.0f64.into()),
        ValType::V128 => Instruction::V128Const(0),
        ValType::Ref(_) => Instruction::RefNull(wasm_encoder::HeapType::FUNC),
    }
}

/// Bytes of the typed zeros for a value list.
pub fn zero_bytes(types: &[ValType]) -> u32 {
    let zeros: Vec<Instruction<'_>> = types.iter().map(|ty| zero(*ty)).collect();
    encoded(&zeros) as u32
}

fn store(ty: ValType, offset: u32) -> Instruction<'static> {
    let arg = memarg(offset);
    match ty {
        ValType::I64 => Instruction::I64Store(arg),
        ValType::F32 => Instruction::F32Store(arg),
        ValType::F64 => Instruction::F64Store(arg),
        ValType::V128 => Instruction::V128Store(arg),
        ValType::I32 | ValType::Ref(_) => Instruction::I32Store(arg),
    }
}

fn load(ty: ValType, offset: u32) -> Instruction<'static> {
    let arg = memarg(offset);
    match ty {
        ValType::I64 => Instruction::I64Load(arg),
        ValType::F32 => Instruction::F32Load(arg),
        ValType::F64 => Instruction::F64Load(arg),
        ValType::V128 => Instruction::V128Load(arg),
        ValType::I32 | ValType::Ref(_) => Instruction::I32Load(arg),
    }
}

/// Bytes a value of this type takes in a record.
pub fn value_bytes(ty: ValType) -> u32 {
    match ty {
        ValType::I32 | ValType::F32 | ValType::Ref(_) => 4,
        ValType::I64 | ValType::F64 => 8,
        ValType::V128 => 16,
    }
}

/// The pass's temporaries in one function: `$site`, `$t` (record pointer), `$idx`, `$cond` and
/// the spill locals, appended after the function's own locals. Spill locals are grouped by type
/// in [`crate::shape::Values::TYPES`] order.
pub struct Temporaries {
    site: u32,
    pointer: u32,
    index: u32,
    condition: u32,
    spill: u32,
}

/// The i32 temporaries before the spill locals: `$site`, `$t`, `$idx`, `$cond`.
const I32_TEMPORARIES: u32 = 4;

impl Temporaries {
    pub fn after(locals: u32) -> Temporaries {
        Temporaries {
            site: locals,
            pointer: locals + 1,
            index: locals + 2,
            condition: locals + 3,
            spill: locals + I32_TEMPORARIES,
        }
    }

    /// The temporaries in U(F): `$idx` when the function has an indirect site, and the spill
    /// locals live across a site. References never are, so their class is left out.
    pub fn saved(&self, indirect: bool, spills: &Spills) -> Vec<(u32, ValType)> {
        let mut saved = Vec::new();
        if indirect {
            saved.push((self.index, ValType::I32));
        }
        let mut start = self.spill;
        for ((ty, declared), (_, live)) in spills.declared.counts().zip(spills.live.counts()) {
            if !matches!(ty, ValType::Ref(_)) {
                saved.extend((start..start + live).map(|local| (local, ty)));
            }
            start += declared;
        }
        saved
    }

    /// The highest spill local index, which sizes every spill access.
    fn last_spill(&self, spills: &Spills) -> u32 {
        self.spill + spills.declared.len().saturating_sub(1)
    }
}

pub fn function(model: &FunctionModel<'_>, indices: &Indices) -> Projection {
    let mode = indices.global(PassGlobal::Mode);
    let temps = Temporaries::after(model.locals);
    let last_site = model.first_site + model.sites.len().saturating_sub(1) as u32;
    let mut projection = Projection::default();

    for (offset, site) in model.sites.iter().enumerate() {
        let site_id = model.first_site + offset as u32;
        let depth = site.post_check_depth.saturating_sub(CAPTURE_LABEL);
        projection.post_call_checks += encoded(&[
            Instruction::GlobalGet(mode),
            Instruction::If(BlockType::Empty),
            Instruction::I32Const(site_id as i32),
            Instruction::LocalSet(temps.site),
            Instruction::Br(depth),
            Instruction::End,
        ]);
        projection.split_calls += split_call(site, &temps, indices);
    }

    let saved_bytes: u32 = model.saved.iter().map(|(_, ty)| value_bytes(*ty)).sum();
    projection.block_types = model
        .sites
        .iter()
        .filter(|site| site.multi_value)
        .map(|site| block_type_entry(site.results))
        .sum();
    if model.results.len() > 1 {
        projection.block_types += block_type_entry(model.results.len() as u32);
    }
    projection.capture_epilogues = capture_epilogue(model, &temps, indices, saved_bytes);
    projection.entry_restores = entry_restore(model, &temps, indices, saved_bytes);

    let header = encoded(&[
        Instruction::GlobalGet(mode),
        Instruction::If(BlockType::Empty),
        Instruction::End,
    ]);
    let checks: u64 = model
        .checks
        .iter()
        .map(|check| routing_check(check, last_site, &temps, mode))
        .sum();
    projection.routing_checks =
        checks.saturating_sub(if model.checks.is_empty() { 0 } else { header });

    projection.route_blocks = u64::from(model.nested_targets)
        * encoded(&[Instruction::Block(BlockType::Empty), Instruction::End]);
    projection.if_trampolines = trampolines(model, &temps);
    let spills = model.normalization.beneath_values
        + model.normalization.outer_values
        + model.normalization.param_values
        + model.normalization.payload_values
        + model.normalization.result_values;
    let spill = temps.last_spill(&model.spills);
    projection.normalization_spills =
        u64::from(spills) * encoded(&[Instruction::LocalSet(spill), Instruction::LocalGet(spill)]);
    projection.catch_guards = u64::from(model.catch_landings)
        * encoded(&[
            Instruction::GlobalGet(mode),
            Instruction::If(BlockType::Empty),
            Instruction::Unreachable,
            Instruction::End,
        ]);
    projection.locals = local_declarations(model);

    let body = u64::from(model.body_bytes);
    projection.body_size_prefixes = leb(body + projection.total()) - leb(body);
    projection
}

/// A `[] -> R*` function type entry: the form byte, an empty parameter vector, the result count
/// and one byte per result type.
fn block_type_entry(results: u32) -> u64 {
    2 + leb(u64::from(results)) + u64::from(results)
}

/// Declaration groups the pass adds: the i32 temporaries with the i32 spill locals, then one
/// group per other spill type. Each group is a count and a type byte.
fn local_declarations(model: &FunctionModel<'_>) -> u64 {
    let declared = model.spills.declared;
    let mut groups = 0;
    let mut bytes = 0;
    for (ty, count) in declared.counts() {
        let count = match ty {
            ValType::I32 => count + I32_TEMPORARIES,
            _ => count,
        };
        if count == 0 {
            continue;
        }
        groups += 1;
        bytes += leb(u64::from(count)) + 1;
    }
    let old = u64::from(model.local_groups);
    bytes + leb(old + groups) - leb(old)
}

fn split_call(site: &SiteModel, temps: &Temporaries, indices: &Indices) -> u64 {
    let after_type = if site.multi_value {
        MULTI_VALUE_TYPE_INDEX_BYTES
    } else {
        1
    };
    let blocks = 1 + after_type + encoded(&[Instruction::Block(BlockType::Empty)]);
    let control = encoded(&[Instruction::Br(1), Instruction::End, Instruction::End]);
    let rewind_call = u64::from(site.zero_bytes) + u64::from(site.call_bytes);
    let mut bytes = blocks + control + rewind_call;
    if site.indirect {
        bytes += encoded(&[
            Instruction::LocalTee(temps.index),
            Instruction::LocalGet(temps.index),
            Instruction::LocalGet(temps.index),
            Instruction::Call(indices.function(PassFunction::Validators)),
        ]);
    }
    bytes
}

fn capture_epilogue(
    model: &FunctionModel<'_>,
    temps: &Temporaries,
    indices: &Indices,
    saved: u32,
) -> u64 {
    let mode = indices.global(PassGlobal::Mode);
    let top = indices.global(PassGlobal::Top);
    let limit = indices.global(PassGlobal::ChunkLimit);
    let record = saved + record::TRAILER_BYTES;
    let results: Vec<Instruction<'_>> = model.results.iter().map(|ty| zero(*ty)).collect();
    let mut code = Vec::from([
        Instruction::Block(BlockType::Empty),
        Instruction::Block(BlockType::Empty),
        Instruction::Block(BlockType::Empty),
        Instruction::End,
        Instruction::Return,
        Instruction::End,
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Capture.value() as i32),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(top),
        Instruction::I32Const(record as i32),
        Instruction::I32Add,
        Instruction::GlobalGet(limit),
        Instruction::I32GtU,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(record as i32),
        Instruction::Call(indices.function(PassFunction::Grow)),
        Instruction::End,
        Instruction::GlobalGet(top),
        Instruction::LocalSet(temps.pointer),
    ]);
    let mut offset = 0;
    for &(local, ty) in model.saved {
        code.extend([
            Instruction::LocalGet(temps.pointer),
            Instruction::LocalGet(local),
            store(ty, offset),
        ]);
        offset += value_bytes(ty);
    }
    code.extend([
        Instruction::LocalGet(temps.pointer),
        Instruction::LocalGet(temps.site),
        store(ValType::I32, saved + record::SITE_ID),
        Instruction::LocalGet(temps.pointer),
        Instruction::I32Const(model.function_id as i32),
        store(ValType::I32, saved + record::FUNCTION_ID),
        Instruction::LocalGet(temps.pointer),
        Instruction::I32Const(record as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(top),
    ]);
    code.extend(results.iter().cloned());
    code.extend([
        Instruction::Return,
        Instruction::End,
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Failed.value() as i32),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
    ]);
    code.extend(results);
    code.extend([
        Instruction::Return,
        Instruction::End,
        Instruction::End,
        Instruction::Unreachable,
    ]);
    // The `$body` block's result type: one byte for none or one result, else a new type index.
    let body_type = if model.results.len() > 1 {
        MULTI_VALUE_TYPE_INDEX_BYTES
    } else {
        1
    };
    encoded(&code) - 1 + body_type
}

fn entry_restore(
    model: &FunctionModel<'_>,
    temps: &Temporaries,
    indices: &Indices,
    saved: u32,
) -> u64 {
    let mode = indices.global(PassGlobal::Mode);
    let top = indices.global(PassGlobal::Top);
    let chunk = indices.global(PassGlobal::ChunkBase);
    let record = saved + record::TRAILER_BYTES;
    let mut code = Vec::from([
        Instruction::GlobalGet(mode),
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Rewind.value() as i32),
        Instruction::I32Ne,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::GlobalGet(top),
        Instruction::I32Const(record as i32),
        Instruction::I32Sub,
        Instruction::LocalTee(temps.pointer),
        Instruction::GlobalGet(chunk),
        Instruction::I32Const(abi::chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::I32LtU,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::LocalGet(temps.pointer),
        Instruction::GlobalSet(top),
        Instruction::LocalGet(temps.pointer),
        load(ValType::I32, saved + record::FUNCTION_ID),
        Instruction::I32Const(model.function_id as i32),
        Instruction::I32Ne,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::LocalGet(temps.pointer),
        load(ValType::I32, saved + record::SITE_ID),
        Instruction::LocalSet(temps.site),
    ]);
    let mut offset = 0;
    for &(local, ty) in model.saved {
        code.extend([
            Instruction::LocalGet(temps.pointer),
            load(ty, offset),
            Instruction::LocalSet(local),
        ]);
        offset += value_bytes(ty);
    }
    code.extend([
        Instruction::GlobalGet(top),
        Instruction::GlobalGet(chunk),
        Instruction::I32Const(abi::chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::Call(indices.function(PassFunction::PopChunk)),
        Instruction::End,
        Instruction::End,
    ]);
    encoded(&code)
}

fn routing_check(check: &Check, last_site: u32, temps: &Temporaries, mode: u32) -> u64 {
    encoded(&[
        Instruction::GlobalGet(mode),
        Instruction::If(BlockType::Empty),
        Instruction::LocalGet(temps.site),
        Instruction::I32Const(last_site as i32),
        Instruction::I32Sub,
        Instruction::BrTable(Cow::Borrowed(&check.entries), check.default),
        Instruction::End,
    ])
}

fn trampolines(model: &FunctionModel<'_>, temps: &Temporaries) -> u64 {
    let per_if = encoded(&[
        Instruction::LocalSet(temps.condition),
        Instruction::LocalGet(temps.condition),
        Instruction::Block(BlockType::Empty),
        Instruction::End,
        Instruction::Br(1),
    ]);
    let per_arm = encoded(&[
        Instruction::Block(BlockType::Empty),
        Instruction::End,
        Instruction::I32Const(1),
        Instruction::LocalSet(temps.condition),
        Instruction::Br(1),
    ]);
    u64::from(model.routed_ifs) * per_if + u64::from(model.routed_if_arms) * per_arm
}

/// Module-level code and data the pass adds once.
pub struct ModuleModel<'a> {
    pub saved_globals: &'a [ValType],
    pub indirect_types: u32,
    pub table_slots: u64,
}

pub fn module(model: &ModuleModel<'_>, indices: &Indices) -> u64 {
    let global = encoded(&[Instruction::I32Const(0), Instruction::End]) + 2;
    let globals = NEW_GLOBALS * global;
    let exports: u64 = [
        abi::STATE_EXPORT,
        abi::ARENA_EXPORT,
        abi::REWIND_EXPORT,
        abi::ABI_GLOBAL_EXPORT,
    ]
    .iter()
    .map(|name| leb(name.len() as u64) + name.len() as u64 + 1 + leb(u64::from(indices.functions)))
    .sum();
    let functions = [
        root_wrapper(model.saved_globals, indices),
        leaf(indices),
        grow_helper(indices),
        pop_chunk_helper(indices),
        encoded(&[
            Instruction::GlobalGet(indices.global(PassGlobal::Mode)),
            Instruction::End,
        ]),
        encoded(&[
            Instruction::GlobalGet(indices.global(PassGlobal::Arena)),
            Instruction::End,
        ]),
        rewind_export(indices),
    ];
    let validators = u64::from(model.indirect_types) * validator(indices);
    // Each new function: a function section entry, a body size prefix and an empty locals vector.
    let new_functions = functions.len() as u64 + u64::from(model.indirect_types);
    let framing = new_functions * (leb(u64::from(indices.types)) + 2 + 1);
    let types = 3 * 5;
    let map = if model.indirect_types > 0 {
        model.table_slots * MAP_ENTRY_BYTES + 8
    } else {
        0
    };
    let prefixes = GROWN_SECTIONS * PREFIX_GROWTH;
    globals
        + exports
        + functions.iter().sum::<u64>()
        + validators
        + framing
        + types
        + map
        + prefixes
}

fn root_wrapper(saved_globals: &[ValType], indices: &Indices) -> u64 {
    let mode = indices.global(PassGlobal::Mode);
    let top = indices.global(PassGlobal::Top);
    let pointer = 0;
    let mut per_global = 0;
    for (index, ty) in saved_globals.iter().enumerate() {
        per_global += encoded(&[
            Instruction::LocalGet(pointer),
            Instruction::GlobalGet(index as u32),
            store(*ty, 0),
            Instruction::LocalGet(pointer),
            load(*ty, 0),
            Instruction::GlobalSet(index as u32),
        ]);
    }
    let fixed = encoded(&[
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Rewind.value() as i32),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(top),
        Instruction::I32Const(record::TRAILER_BYTES as i32),
        Instruction::I32Sub,
        Instruction::LocalTee(pointer),
        Instruction::I32Load(memarg(record::FUNCTION_ID)),
        Instruction::I32Const(record::GLOBALS_IMAGE_MARKER as i32),
        Instruction::I32Ne,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::End,
        Instruction::I32Const(1),
        Instruction::GlobalSet(indices.global(PassGlobal::Started)),
        Instruction::Call(indices.functions),
        Instruction::GlobalGet(mode),
        Instruction::I32Eqz,
        Instruction::BrIf(0),
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Capture.value() as i32),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(top),
        Instruction::LocalSet(pointer),
        Instruction::GlobalGet(indices.global(PassGlobal::Arena)),
        Instruction::GlobalGet(top),
        Instruction::I32Store(memarg(header::TOP)),
        Instruction::GlobalGet(indices.global(PassGlobal::Arena)),
        Instruction::GlobalGet(indices.global(PassGlobal::ChunkBase)),
        Instruction::I32Store(memarg(header::TOP_CHUNK_BASE)),
        Instruction::I32Const(Mode::Captured.value() as i32),
        Instruction::GlobalSet(mode),
        Instruction::Return,
        Instruction::End,
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Failed.value() as i32),
        Instruction::I32Eq,
        Instruction::BrIf(0),
        Instruction::Unreachable,
        Instruction::End,
    ]);
    fixed + per_global
}

fn leaf(indices: &Indices) -> u64 {
    let mode = indices.global(PassGlobal::Mode);
    let top = indices.global(PassGlobal::Top);
    let (arena, len) = (0, 1);
    let field = |offset: u32, value: Instruction<'static>| {
        [
            Instruction::LocalGet(arena),
            value,
            Instruction::I32Store(memarg(offset)),
        ]
    };
    let mut code = Vec::from([
        Instruction::GlobalGet(mode),
        Instruction::If(BlockType::Empty),
        Instruction::GlobalGet(top),
        Instruction::GlobalGet(indices.global(PassGlobal::ChunkBase)),
        Instruction::I32Const(abi::chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::I32Ne,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::I32Const(Mode::Normal.value() as i32),
        Instruction::GlobalSet(mode),
        Instruction::I32Const(1),
        Instruction::Return,
        Instruction::End,
        Instruction::LocalGet(len),
        Instruction::I32Const((header::BYTES + abi::chunk::BYTES) as i32),
        Instruction::I32LtU,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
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
    code.extend(field(
        header::FIRST_CHUNK_BASE,
        Instruction::LocalGet(arena),
    ));
    code.extend(field(
        header::FIRST_CHUNK_CAPACITY,
        Instruction::LocalGet(len),
    ));
    code.extend(field(
        header::BYTES + abi::chunk::CAPACITY,
        Instruction::LocalGet(len),
    ));
    code.extend([
        Instruction::End,
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::MAGIC)),
        Instruction::I32Const(abi::ARENA_MAGIC as i32),
        Instruction::I32Ne,
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::FIRST_CHUNK_BASE)),
        Instruction::LocalGet(arena),
        Instruction::I32Ne,
        Instruction::I32Or,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
    ]);
    code.extend(field(header::GENERATION, Instruction::I32Const(1)));
    code.extend([
        Instruction::LocalGet(arena),
        Instruction::GlobalSet(indices.global(PassGlobal::Arena)),
        Instruction::LocalGet(arena),
        Instruction::I32Const(header::BYTES as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(indices.global(PassGlobal::ChunkBase)),
        Instruction::LocalGet(arena),
        Instruction::LocalGet(len),
        Instruction::I32Add,
        Instruction::GlobalSet(indices.global(PassGlobal::ChunkLimit)),
        Instruction::GlobalGet(indices.global(PassGlobal::ChunkBase)),
        Instruction::I32Const(abi::chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(top),
        Instruction::I32Const(Mode::Capture.value() as i32),
        Instruction::GlobalSet(mode),
        Instruction::I32Const(0),
        Instruction::End,
    ]);
    encoded(&code)
}

fn grow_helper(indices: &Indices) -> u64 {
    let mode = indices.global(PassGlobal::Mode);
    let top = indices.global(PassGlobal::Top);
    let chunk = indices.global(PassGlobal::ChunkBase);
    let limit = indices.global(PassGlobal::ChunkLimit);
    let (bytes, base) = (0, 1);
    encoded(&[
        Instruction::LocalGet(bytes),
        Instruction::I32Const(abi::chunk::BYTES as i32 + (1 << PAGE_SHIFT) - 1),
        Instruction::I32Add,
        Instruction::I32Const(PAGE_SHIFT),
        Instruction::I32ShrU,
        Instruction::MemoryGrow(0),
        Instruction::LocalTee(base),
        Instruction::I32Const(MEMORY_GROW_FAILED),
        Instruction::I32Eq,
        Instruction::If(BlockType::Empty),
        Instruction::I32Const(Mode::Failed.value() as i32),
        Instruction::GlobalSet(mode),
        Instruction::Return,
        Instruction::End,
        Instruction::LocalGet(base),
        Instruction::I32Const(PAGE_SHIFT),
        Instruction::I32Shl,
        Instruction::LocalTee(base),
        Instruction::GlobalGet(chunk),
        Instruction::I32Store(memarg(abi::chunk::PREVIOUS_BASE)),
        Instruction::LocalGet(base),
        Instruction::GlobalGet(top),
        Instruction::I32Store(memarg(abi::chunk::PREVIOUS_TOP)),
        Instruction::LocalGet(base),
        Instruction::LocalGet(bytes),
        Instruction::I32Store(memarg(abi::chunk::CAPACITY)),
        Instruction::LocalGet(base),
        Instruction::GlobalSet(chunk),
        Instruction::LocalGet(base),
        Instruction::LocalGet(bytes),
        Instruction::I32Add,
        Instruction::GlobalSet(limit),
        Instruction::LocalGet(base),
        Instruction::I32Const(abi::chunk::BYTES as i32),
        Instruction::I32Add,
        Instruction::GlobalSet(top),
        Instruction::End,
    ])
}

fn pop_chunk_helper(indices: &Indices) -> u64 {
    let chunk = indices.global(PassGlobal::ChunkBase);
    encoded(&[
        Instruction::GlobalGet(chunk),
        Instruction::I32Load(memarg(abi::chunk::PREVIOUS_TOP)),
        Instruction::GlobalSet(indices.global(PassGlobal::Top)),
        Instruction::GlobalGet(chunk),
        Instruction::I32Load(memarg(abi::chunk::PREVIOUS_BASE)),
        Instruction::GlobalSet(chunk),
        Instruction::GlobalGet(chunk),
        Instruction::GlobalGet(chunk),
        Instruction::I32Load(memarg(abi::chunk::CAPACITY)),
        Instruction::I32Add,
        Instruction::GlobalSet(indices.global(PassGlobal::ChunkLimit)),
        Instruction::End,
    ])
}

fn rewind_export(indices: &Indices) -> u64 {
    let mode = indices.global(PassGlobal::Mode);
    let arena = 0;
    let check = |offset: u32, expected: u32| {
        [
            Instruction::LocalGet(arena),
            Instruction::I32Load(memarg(offset)),
            Instruction::I32Const(expected as i32),
            Instruction::I32Ne,
            Instruction::If(BlockType::Empty),
            Instruction::Unreachable,
            Instruction::End,
        ]
    };
    let mut code = Vec::from(check(header::MAGIC, abi::ARENA_MAGIC));
    code.extend(check(header::ABI_REVISION, abi::ABI_REVISION));
    code.extend([
        Instruction::GlobalGet(mode),
        Instruction::I32Const(Mode::Captured.value() as i32),
        Instruction::I32Ne,
        Instruction::GlobalGet(indices.global(PassGlobal::Started)),
        Instruction::I32And,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::LocalGet(arena),
        Instruction::GlobalSet(indices.global(PassGlobal::Arena)),
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::TOP)),
        Instruction::GlobalSet(indices.global(PassGlobal::Top)),
        Instruction::LocalGet(arena),
        Instruction::I32Load(memarg(header::TOP_CHUNK_BASE)),
        Instruction::GlobalSet(indices.global(PassGlobal::ChunkBase)),
        Instruction::I32Const(Mode::Rewind.value() as i32),
        Instruction::GlobalSet(mode),
        Instruction::End,
    ]);
    encoded(&code)
}

fn validator(indices: &Indices) -> u64 {
    let top = indices.global(PassGlobal::Top);
    encoded(&[
        Instruction::LocalGet(0),
        Instruction::I32Const(MAP_ENTRY_BYTES.trailing_zeros() as i32),
        Instruction::I32Shl,
        Instruction::I32Load(memarg(0)),
        Instruction::GlobalGet(top),
        Instruction::I32Const(record::TRAILER_BYTES as i32),
        Instruction::I32Sub,
        Instruction::I32Load(memarg(record::FUNCTION_ID)),
        Instruction::I32Ne,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
        Instruction::End,
    ])
}
