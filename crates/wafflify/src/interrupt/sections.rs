//! The module: each section copied, or rewritten in the TypeScript rewriter's encoding, in the
//! standard section order.

use super::code::{self, Context, Prologue, op};
use super::{
    FATAL_IMPORT, HOST_MODULE, InterruptError, InterruptOptions, InterruptStats, Policy, Profile,
    WAIT32_IMPORT, WAIT64_IMPORT,
};
use super::{signatures, types};
use crate::functions::FunctionMap;
use crate::hints::{self, FunctionHints};
use alloc::format;
use alloc::vec::Vec;
use core::ops::Range;
use wasm_encoder::{Encode, Section};
use wasmparser::{BinaryReader, FunctionBody, MemoryType, RefType, TypeRef, ValType};

/// Section ids.
mod id {
    pub const CUSTOM: u8 = 0;
    pub const TYPE: u8 = 1;
    pub const IMPORT: u8 = 2;
    pub const FUNCTION: u8 = 3;
    pub const TABLE: u8 = 4;
    pub const MEMORY: u8 = 5;
    pub const GLOBAL: u8 = 6;
    pub const EXPORT: u8 = 7;
    pub const START: u8 = 8;
    pub const ELEMENT: u8 = 9;
    pub const CODE: u8 = 10;
    pub const DATA: u8 = 11;
    pub const DATA_COUNT: u8 = 12;
    pub const TAG: u8 = 13;
    /// One past the largest id.
    pub const SLOTS: usize = 14;
}

/// The order sections are written in.
const ORDER: [u8; 13] = [
    id::TYPE,
    id::IMPORT,
    id::FUNCTION,
    id::TABLE,
    id::MEMORY,
    id::TAG,
    id::GLOBAL,
    id::EXPORT,
    id::START,
    id::ELEMENT,
    id::DATA_COUNT,
    id::CODE,
    id::DATA,
];

const HEADER_BYTES: usize = 8;
const FUNC_TYPE: u8 = 0x60;
const I32: u8 = 0x7f;
const I64: u8 = 0x7e;
const MUTABLE: u8 = 1;
/// External kinds, in imports and exports; exports past the tag kind are refused.
const KIND_FUNCTION: u8 = 0;
const KIND_TABLE: u8 = 1;
const KIND_GLOBAL: u8 = 3;
const KIND_TAG: u8 = 4;
/// The one memory a supervised thread imports, shared and with a maximum.
const ENV_MODULE: &str = "env";
const MEMORY_IMPORT: &str = "memory";
/// Element segment flags: bit 0 passive or declarative, bit 1 explicit table (or declarative
/// when passive), bit 2 expressions.
const ELEMENT_PASSIVE: u32 = 1;
const ELEMENT_TABLE: u32 = 2;
const ELEMENT_EXPRESSIONS: u32 = 4;
const ELEMENT_FLAGS_LAST: u32 = 7;
const ELEMENT_KIND_FUNCREF: u8 = 0;
/// Data segment flags: active in memory 0, passive, active with a memory index.
const DATA_PASSIVE: u32 = 1;
const DATA_ACTIVE_MEMORY: u32 = 2;
/// Linking metadata the pass refuses rather than drops.
const LINKING: &str = "linking";
const DYLINK: &str = "dylink";
const DYLINK_PREFIX: &str = "dylink.";
const RELOC_PREFIX: &str = "reloc.";
/// Parameters of the supervised wait imports, and the local that holds a wait's result.
const WAIT_PARAMETERS: u32 = 4;

/// The input's sections, by id.
struct Input<'a> {
    bytes: &'a [u8],
    ranges: [Option<Range<usize>>; id::SLOTS],
}

impl<'a> Input<'a> {
    fn read(bytes: &'a [u8]) -> Result<Input<'a>, InterruptError> {
        let mut reader = BinaryReader::new(bytes, 0);
        reader.read_bytes(HEADER_BYTES)?;
        let mut ranges: [Option<Range<usize>>; id::SLOTS] = Default::default();
        while !reader.eof() {
            let section = reader.read_u8()?;
            let length = reader.read_var_u32()? as usize;
            let start = reader.original_position() as usize;
            let data = reader.read_bytes(length)?;
            if section == id::CUSTOM {
                refuse_linking(data)?;
                continue;
            }
            let slot = ranges
                .get_mut(section as usize)
                .ok_or_else(|| InterruptError::new(format!("unsupported section {section}")))?;
            *slot = Some(start..start + length);
        }
        Ok(Input { bytes, ranges })
    }

    fn range(&self, section: u8) -> Option<Range<usize>> {
        self.ranges[section as usize].clone()
    }

    /// A reader over the section's contents, at its absolute position; an absent section reads
    /// as an empty vector.
    fn reader(&self, section: u8) -> BinaryReader<'a> {
        match self.range(section) {
            Some(range) => BinaryReader::new(&self.bytes[range.clone()], range.start as u64),
            None => BinaryReader::new(&[0], 0),
        }
    }

    fn data(&self, section: u8) -> Option<&'a [u8]> {
        self.range(section).map(|range| &self.bytes[range])
    }
}

fn refuse_linking(data: &[u8]) -> Result<(), InterruptError> {
    let name = BinaryReader::new(data, 0).read_string()?;
    let linking = name == LINKING
        || name == DYLINK
        || name.starts_with(DYLINK_PREFIX)
        || name.starts_with(RELOC_PREFIX);
    if linking {
        return Err(InterruptError::new(format!(
            "linker metadata {name} is unsupported"
        )));
    }
    Ok(())
}

/// The output's sections, by id: rewritten, or the input's.
struct Output {
    rewritten: [Option<Vec<u8>>; id::SLOTS],
}

impl Output {
    fn set(&mut self, section: u8, data: Vec<u8>) {
        self.rewritten[section as usize] = Some(data);
    }

    fn finish(self, input: &Input<'_>, hints: &[FunctionHints]) -> Vec<u8> {
        let mut out = Vec::with_capacity(input.bytes.len() + 256);
        out.extend_from_slice(&input.bytes[..HEADER_BYTES]);
        for section in ORDER {
            let data = match &self.rewritten[section as usize] {
                Some(data) => data.as_slice(),
                None => match input.data(section) {
                    Some(data) => data,
                    None => continue,
                },
            };
            if section == id::CODE && !hints.is_empty() {
                hints::section(hints).append_to(&mut out);
            }
            out.push(section);
            data.len().encode(&mut out);
            out.extend_from_slice(data);
        }
        out
    }
}

/// A vector's count, re-encoded, then the rest of the section `reader` is in.
fn recount(reader: &BinaryReader<'_>, count: u32) -> Result<Vec<u8>, InterruptError> {
    let mut rest = reader.clone();
    let mut out = Vec::new();
    count.encode(&mut out);
    out.extend_from_slice(rest.read_bytes(rest.bytes_remaining())?);
    Ok(out)
}

struct Signature {
    params: Vec<ValType>,
    results: Vec<ValType>,
}

fn value_types(reader: &mut BinaryReader<'_>) -> Result<Vec<ValType>, InterruptError> {
    let count = reader.read_var_u32()?;
    (0..count).map(|_| types::value_type(reader)).collect()
}

fn signatures(input: &Input<'_>) -> Result<Vec<Signature>, InterruptError> {
    let mut reader = input.reader(id::TYPE);
    let count = reader.read_var_u32()?;
    let mut types = Vec::with_capacity(count as usize);
    for _ in 0..count {
        if reader.read_u8()? != FUNC_TYPE {
            return Err(InterruptError::new(
                "unsupported GC recursive/subtype definition",
            ));
        }
        let params = value_types(&mut reader)?;
        let results = value_types(&mut reader)?;
        types.push(Signature { params, results });
    }
    Ok(types)
}

/// The type section with the fatal check's type, the supervised waits' and, for an imported
/// start function, the wrapper's.
fn type_section(
    input: &Input<'_>,
    profile: Profile,
    start_wrapper: bool,
) -> Result<Vec<u8>, InterruptError> {
    let supervised = profile == Profile::Supervised;
    let mut reader = input.reader(id::TYPE);
    let count = reader.read_var_u32()?;
    let extra = profile.added_imports() + u32::from(start_wrapper);
    let mut out = recount(&reader, count + extra)?;
    out.extend([FUNC_TYPE, 0, 1, I32]);
    if supervised {
        out.extend([FUNC_TYPE, 4, I32, I32, I64, I32, 1, I32]);
        out.extend([FUNC_TYPE, 4, I32, I64, I64, I32, 1, I32]);
    }
    if start_wrapper {
        out.extend([FUNC_TYPE, 0, 0]);
    }
    Ok(out)
}

/// What the import section declares.
#[derive(Default)]
struct Imports {
    count: u32,
    functions: u32,
    memories: u32,
    shared_env_memories: u32,
    globals: u32,
}

/// Reads the import section in order, checking each import where the rewriter does: a
/// `runtime_proc` import by name and signature, then a table's or global's type.
fn imports(input: &Input<'_>, types: &[Signature]) -> Result<Imports, InterruptError> {
    let mut reader = input.reader(id::IMPORT);
    let mut summary = Imports {
        count: reader.read_var_u32()?,
        ..Imports::default()
    };
    for _ in 0..summary.count {
        let module = reader.read_string()?;
        let name = reader.read_string()?;
        let ty = import_type(&mut reader, module == HOST_MODULE)?;
        if module == HOST_MODULE {
            host_import(name, ty, types)?;
        }
        match ty {
            TypeRef::Func(_) | TypeRef::FuncExact(_) => summary.functions += 1,
            TypeRef::Memory(memory) => {
                summary.memories += 1;
                summary.shared_env_memories += u32::from(shared_env(module, name, memory));
            }
            TypeRef::Global(_) => summary.globals += 1,
            TypeRef::Table(_) | TypeRef::Tag(_) => {}
        }
    }
    Ok(summary)
}

/// An import's kind and type; a table's or global's type is checked first, except on a
/// `runtime_proc` import, which must be a function.
fn import_type(reader: &mut BinaryReader<'_>, host: bool) -> Result<TypeRef, InterruptError> {
    let mut ty = reader.clone();
    let kind = ty.read_u8()?;
    match kind {
        _ if host => {}
        KIND_TABLE => types::reference_type(&ty)?,
        KIND_GLOBAL => {
            types::value_type(&mut ty)?;
        }
        _ => {}
    }
    Ok(reader.read()?)
}

fn shared_env(module: &str, name: &str, memory: MemoryType) -> bool {
    let limits = memory.shared && memory.maximum.is_some() && !memory.memory64;
    module == ENV_MODULE && name == MEMORY_IMPORT && limits
}

/// Each table's reference type.
fn tables(input: &Input<'_>) -> Result<(), InterruptError> {
    let mut reader = input.reader(id::TABLE);
    for _ in 0..reader.read_var_u32()? {
        types::reference_type(&reader)?;
        reader.read::<wasmparser::Table<'_>>()?;
    }
    Ok(())
}

/// A `runtime_proc` import must be a function the host provides, with its exact signature.
fn host_import(name: &str, ty: TypeRef, types: &[Signature]) -> Result<(), InterruptError> {
    let TypeRef::Func(index) = ty else {
        return Err(InterruptError::new(format!(
            "{HOST_MODULE}.{name} must be a function import"
        )));
    };
    let expected = signatures::runtime_proc(name)
        .filter(|_| name != FATAL_IMPORT)
        .ok_or_else(|| InterruptError::new(format!("unsupported {HOST_MODULE} import {name}")))?;
    let matches = types.get(index as usize).is_some_and(|actual| {
        actual.params == expected.params && actual.results == expected.results
    });
    if !matches {
        return Err(InterruptError::new(format!(
            "invalid {HOST_MODULE}.{name} signature"
        )));
    }
    Ok(())
}

fn import_section(
    input: &Input<'_>,
    imports: &Imports,
    types: u32,
    profile: Profile,
) -> Result<Vec<u8>, InterruptError> {
    let mut reader = input.reader(id::IMPORT);
    reader.read_var_u32()?;
    let added = profile.added_imports();
    let mut out = recount(&reader, imports.count + added)?;
    let mut append = |name: &str, ty: u32| {
        HOST_MODULE.encode(&mut out);
        name.encode(&mut out);
        out.push(KIND_FUNCTION);
        ty.encode(&mut out);
    };
    append(FATAL_IMPORT, types);
    if profile == Profile::Supervised {
        append(WAIT32_IMPORT, types + 1);
        append(WAIT64_IMPORT, types + 2);
    }
    Ok(out)
}

/// The function section with the wait wrappers' and start wrapper's types appended, and the
/// number of defined functions.
fn function_section(
    input: &Input<'_>,
    output: &mut Output,
    added_types: &[u32],
) -> Result<u32, InterruptError> {
    let mut reader = input.reader(id::FUNCTION);
    let count = reader.read_var_u32()?;
    if added_types.is_empty() {
        return Ok(count);
    }
    let mut out = recount(&reader, count + added_types.len() as u32)?;
    for ty in added_types {
        ty.encode(&mut out);
    }
    output.set(id::FUNCTION, out);
    Ok(count)
}

fn memories(input: &Input<'_>, imports: &Imports, supervised: bool) -> Result<(), InterruptError> {
    let defined = input.reader(id::MEMORY).read_var_u32()?;
    if imports.memories + defined > 1 {
        return Err(InterruptError::new("multi-memory is unsupported"));
    }
    if supervised && (imports.shared_env_memories != 1 || defined != 0) {
        return Err(InterruptError::new(
            "supervised threads require one imported shared env.memory with a maximum",
        ));
    }
    Ok(())
}

/// The global section with the countdown appended, and its number of defined globals.
fn global_section(
    input: &Input<'_>,
    context: &Context,
    interval: u32,
    stats: &mut InterruptStats,
) -> Result<Vec<u8>, InterruptError> {
    let mut reader = input.reader(id::GLOBAL);
    let count = reader.read_var_u32()?;
    let mut out = Vec::new();
    (count + 1).encode(&mut out);
    for _ in 0..count {
        let start = reader.original_position() as usize;
        types::value_type(&mut reader.clone())?;
        reader.read::<wasmparser::GlobalType>()?;
        let end = reader.original_position() as usize;
        out.extend_from_slice(&input.bytes[start..end]);
        code::expression(input.bytes, &mut reader, &mut out, context, stats)?;
    }
    out.extend([I32, MUTABLE, op::I32_CONST]);
    (interval as i32).encode(&mut out);
    out.push(op::END);
    Ok(out)
}

fn export_section(input: &Input<'_>, context: &Context) -> Result<Option<Vec<u8>>, InterruptError> {
    if input.range(id::EXPORT).is_none() {
        return Ok(None);
    }
    let mut reader = input.reader(id::EXPORT);
    let count = reader.read_var_u32()?;
    let mut out = Vec::new();
    count.encode(&mut out);
    for _ in 0..count {
        let start = reader.original_position() as usize;
        reader.skip_string()?;
        let kind = reader.read_u8()?;
        if kind > KIND_TAG {
            return Err(InterruptError::new("unsupported export kind"));
        }
        let end = reader.original_position() as usize;
        out.extend_from_slice(&input.bytes[start..end]);
        let index = reader.read_var_u32()?;
        let index = match kind {
            KIND_FUNCTION => context.shifted(index),
            _ => index,
        };
        index.encode(&mut out);
    }
    Ok(Some(out))
}

fn element_section(
    input: &Input<'_>,
    context: &Context,
    stats: &mut InterruptStats,
) -> Result<Option<Vec<u8>>, InterruptError> {
    if input.range(id::ELEMENT).is_none() {
        return Ok(None);
    }
    let mut reader = input.reader(id::ELEMENT);
    let count = reader.read_var_u32()?;
    let mut out = Vec::new();
    count.encode(&mut out);
    for _ in 0..count {
        element_segment(input.bytes, &mut reader, &mut out, context, stats)?;
    }
    Ok(Some(out))
}

fn element_segment(
    bytes: &[u8],
    reader: &mut BinaryReader<'_>,
    out: &mut Vec<u8>,
    context: &Context,
    stats: &mut InterruptStats,
) -> Result<(), InterruptError> {
    let flags = reader.read_var_u32()?;
    if flags > ELEMENT_FLAGS_LAST {
        return Err(InterruptError::new("unsupported element segment flags"));
    }
    flags.encode(out);
    let active = flags & ELEMENT_PASSIVE == 0;
    let expressions = flags & ELEMENT_EXPRESSIONS != 0;
    if active && flags & ELEMENT_TABLE != 0 {
        reader.read_var_u32()?.encode(out);
    }
    if active {
        code::expression(bytes, reader, out, context, stats)?;
    }
    let explicit_kind = flags & (ELEMENT_PASSIVE | ELEMENT_TABLE) != 0;
    if explicit_kind && !expressions {
        if reader.read_u8()? != ELEMENT_KIND_FUNCREF {
            return Err(InterruptError::new("unsupported element kind"));
        }
        out.push(ELEMENT_KIND_FUNCREF);
    }
    if explicit_kind && expressions {
        let start = reader.original_position() as usize;
        types::reference_type(reader)?;
        reader.read::<RefType>()?;
        out.extend_from_slice(&bytes[start..reader.original_position() as usize]);
    }
    let items = reader.read_var_u32()?;
    items.encode(out);
    for _ in 0..items {
        if expressions {
            code::expression(bytes, reader, out, context, stats)?;
            continue;
        }
        context.shifted(reader.read_var_u32()?).encode(out);
    }
    Ok(())
}

fn data_section(
    input: &Input<'_>,
    context: &Context,
    stats: &mut InterruptStats,
) -> Result<Option<Vec<u8>>, InterruptError> {
    if input.range(id::DATA).is_none() {
        return Ok(None);
    }
    let mut reader = input.reader(id::DATA);
    let count = reader.read_var_u32()?;
    let mut out = Vec::new();
    count.encode(&mut out);
    for _ in 0..count {
        let flags = reader.read_var_u32()?;
        if flags > DATA_ACTIVE_MEMORY {
            return Err(InterruptError::new("unsupported data segment flags"));
        }
        flags.encode(&mut out);
        if flags == DATA_ACTIVE_MEMORY {
            if reader.read_var_u32()? != 0 {
                return Err(InterruptError::new("multi-memory is unsupported"));
            }
            0u32.encode(&mut out);
        }
        if flags != DATA_PASSIVE {
            code::expression(input.bytes, &mut reader, &mut out, context, stats)?;
        }
        let length = reader.read_var_u32()?;
        length.encode(&mut out);
        out.extend_from_slice(reader.read_bytes(length as usize)?);
    }
    Ok(Some(out))
}

fn start_function(input: &Input<'_>) -> Result<Option<u32>, InterruptError> {
    if input.range(id::START).is_none() {
        return Ok(None);
    }
    Ok(Some(input.reader(id::START).read_var_u32()?))
}

/// `local.get 0..3; call $host; local.tee 4; i32.const 0; i32.lt_s; if; unreachable; end;
/// local.get 4`: a negative host result traps.
fn wait_wrapper(host: u32) -> Vec<u8> {
    let mut body = alloc::vec![1, 1, I32];
    for index in 0..WAIT_PARAMETERS {
        body.push(op::LOCAL_GET);
        index.encode(&mut body);
    }
    body.push(op::CALL);
    host.encode(&mut body);
    body.extend([op::LOCAL_TEE, WAIT_PARAMETERS as u8, op::I32_CONST, 0]);
    body.extend([op::I32_LT_S, op::IF, op::VOID, op::UNREACHABLE, op::END]);
    body.extend([op::LOCAL_GET, WAIT_PARAMETERS as u8, op::END]);
    body
}

/// The imported start function's wrapper: the host check, then the call.
fn start_wrapper(fatal: u32, target: u32) -> Vec<u8> {
    let mut body = alloc::vec![0];
    body.extend(code::host_check(fatal));
    body.push(op::CALL);
    target.encode(&mut body);
    body.push(op::END);
    body
}

struct CodeInput<'c> {
    function_count: u32,
    defined_start: Option<u32>,
    imported_start: Option<u32>,
    policy: Policy,
    hints: &'c [FunctionHints],
}

fn push_body(out: &mut Vec<u8>, body: &[u8]) {
    body.len().encode(out);
    out.extend_from_slice(body);
}

/// The rewritten code section, and the hints moved with their functions.
struct Code {
    section: Vec<u8>,
    hints: Vec<FunctionHints>,
}

fn code_section(
    input: &Input<'_>,
    context: &Context,
    code_input: &CodeInput<'_>,
    stats: &mut InterruptStats,
) -> Result<Option<Code>, InterruptError> {
    let supervised = context.waits.is_some();
    let added = u32::from(supervised) * 2 + u32::from(code_input.imported_start.is_some());
    if input.range(id::CODE).is_none() && added == 0 {
        return match code_input.hints.first() {
            Some(hint) => Err(bodiless(hint)),
            None => Ok(None),
        };
    }
    let mut reader = input.reader(id::CODE);
    let bodies = reader.read_var_u32()?;
    if bodies != code_input.function_count {
        return Err(InterruptError::new("function/code count mismatch"));
    }
    let fatal = context.imported_functions;
    let entry = match code_input.policy {
        Policy::Entry => code::host_check(fatal),
        Policy::Countdown => context.checkpoint.clone(),
    };
    let start_gate = code::host_check(fatal);
    let mut pending = code_input.hints;
    let mut moved = Vec::new();
    let mut out = Vec::with_capacity(input.range(id::CODE).map_or(0, |range| range.len()));
    (bodies + added).encode(&mut out);
    let mut body = Vec::new();
    for index in 0..bodies {
        let size = reader.read_var_u32()? as usize;
        let start = reader.original_position();
        let data = reader.read_bytes(size)?;
        let function = FunctionBody::new(BinaryReader::new(data, start));
        let input_index = context.imported_functions + index;
        let hints = take_hints(&mut pending, input_index);
        let prologue = Prologue {
            start_gate: (code_input.defined_start == Some(index)).then_some(start_gate.as_slice()),
            entry: &entry,
        };
        body.clear();
        let function_hints = code::body(
            input.bytes,
            &function,
            &mut body,
            context,
            prologue,
            hints,
            stats,
        )?;
        push_body(&mut out, &body);
        stats.functions += 1;
        if hints.is_some() {
            moved.push(FunctionHints {
                function: context.shifted(input_index),
                hints: function_hints,
            });
        }
    }
    if let Some(hint) = pending.first() {
        return Err(bodiless(hint));
    }
    if supervised {
        // The host waits follow the fatal check's import.
        push_body(&mut out, &wait_wrapper(fatal + 1));
        push_body(&mut out, &wait_wrapper(fatal + 2));
    }
    if let Some(target) = code_input.imported_start {
        push_body(&mut out, &start_wrapper(fatal, target));
    }
    Ok(Some(Code {
        section: out,
        hints: moved,
    }))
}

fn bodiless(hint: &FunctionHints) -> InterruptError {
    InterruptError::new(format!(
        "branch hints for function {}, which has no body",
        hint.function
    ))
}

/// The hints for `function`, if the next ones are for it. Hints must come in function order.
fn take_hints<'h>(pending: &mut &'h [FunctionHints], function: u32) -> Option<&'h FunctionHints> {
    let (first, rest) = pending.split_first()?;
    if first.function != function {
        return None;
    }
    *pending = rest;
    Some(first)
}

/// Rewrites the module, and returns it with what the pass did.
pub(super) fn rewrite(
    bytes: &[u8],
    options: &InterruptOptions,
    hints: &[FunctionHints],
) -> Result<(Vec<u8>, InterruptStats, FunctionMap), InterruptError> {
    let supervised = options.profile == Profile::Supervised;
    let added_imports = options.profile.added_imports();
    let input = Input::read(bytes)?;
    let mut output = Output {
        rewritten: Default::default(),
    };
    let mut stats = InterruptStats::default();
    let start = start_function(&input)?;
    let types = signatures(&input)?;
    let type_count = types.len() as u32;
    let imports = imports(&input, &types)?;
    let imported_start = start.filter(|index| *index < imports.functions);
    let defined_start = start
        .filter(|index| *index >= imports.functions)
        .map(|index| index - imports.functions);
    let types_out = type_section(&input, options.profile, imported_start.is_some())?;
    output.set(id::TYPE, types_out);
    let imports_out = import_section(&input, &imports, type_count, options.profile)?;
    output.set(id::IMPORT, imports_out);
    // The added types follow the input's, one per added import, then the start wrapper's.
    let void_type = type_count + added_imports;
    let mut added_types = Vec::new();
    if supervised {
        added_types.extend([type_count + 1, type_count + 2]);
    }
    if imported_start.is_some() {
        added_types.push(void_type);
    }
    let function_count = function_section(&input, &mut output, &added_types)?;
    tables(&input)?;
    memories(&input, &imports, supervised)?;
    let defined_globals = input.reader(id::GLOBAL).read_var_u32()?;
    // The added functions follow the defined ones: the wait wrappers, then the start wrapper.
    let first_added = imports.functions + added_imports + function_count;
    let waits = supervised.then_some([first_added, first_added + 1]);
    let start_wrapper = imported_start.map(|_| first_added + 2 * u32::from(supervised));
    let context = Context {
        imported_functions: imports.functions,
        added_imports,
        waits,
        checkpoint: code::checkpoint(
            imports.globals + defined_globals,
            imports.functions,
            options.interval,
        ),
    };
    stats.checkpoint_bytes = context.checkpoint.len() as u32;
    let globals = global_section(&input, &context, options.interval, &mut stats)?;
    output.set(id::GLOBAL, globals);
    if let Some(exports) = export_section(&input, &context)? {
        output.set(id::EXPORT, exports);
    }
    if let Some(start) = start {
        let mut out = Vec::new();
        start_wrapper
            .unwrap_or_else(|| context.shifted(start))
            .encode(&mut out);
        output.set(id::START, out);
    }
    if let Some(elements) = element_section(&input, &context, &mut stats)? {
        output.set(id::ELEMENT, elements);
    }
    let code_input = CodeInput {
        function_count,
        defined_start,
        imported_start,
        policy: options.policy,
        hints,
    };
    let mut moved = Vec::new();
    if let Some(code) = code_section(&input, &context, &code_input, &mut stats)? {
        output.set(id::CODE, code.section);
        moved = code.hints;
    }
    if let Some(data) = data_section(&input, &context, &mut stats)? {
        output.set(id::DATA, data);
    }
    stats.branch_hints = hints::count(&moved);
    let functions = FunctionMap::shifted(imports.functions, function_count, added_imports);
    Ok((output.finish(&input, &moved), stats, functions))
}
