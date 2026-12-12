//! One scan over the module: validation of every section, the module-wide admission rules, and
//! the facts the closure and the per-function analysis need.
//!
//! Function bodies are kept unvalidated here, together with what wasmparser needs to validate
//! them later. Each body is validated exactly once, in [`crate::analysis`], so closure functions
//! can be analyzed in the same walk that validates them.

use crate::abi;
use crate::admit::{self, Admission, OperatorClass, Rule, Side};
use crate::runtime;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use core::ops::Range;
use wasmparser::types::{CoreTypeId, Types};
use wasmparser::{
    CompositeInnerType, ConstExpr, DataKind, ElementItems, ElementKind, ExternalKind,
    FuncToValidate, FunctionBody, KnownCustom, Name, Operator, Parser, Payload, RefType, TableInit,
    TypeRef, ValType, ValidPayload, Validator, ValidatorResources, WasmFeatures,
};

/// The largest input the tool reads: the same 48 MiB as the largest module the runtime's
/// admitted store keeps (`packages/waffle/interrupt/admitted-store.ts`), so the tool's memory can
/// be sized from it.
pub const MAX_INPUT_BYTES: usize = 48 * 1024 * 1024;

/// A pseudo-table for `call_ref`: every function a `ref.func`, an initializer or an element
/// segment names, and every exported function, since the host can pass an export back as a
/// `funcref`.
pub const REFERENCED_FUNCTIONS: u32 = u32::MAX;

#[derive(Debug)]
pub struct ScanError {
    pub message: String,
    pub offset: u64,
}

impl From<wasmparser::BinaryReaderError> for ScanError {
    fn from(error: wasmparser::BinaryReaderError) -> Self {
        ScanError {
            message: String::from(error.message()),
            offset: error.offset(),
        }
    }
}

/// How a call names its callee.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Callee {
    Direct(u32),
    /// `call_indirect` (or its tail form) through a table, by the call's type index.
    Indirect {
        type_index: u32,
        table: u32,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct Call {
    pub callee: Callee,
    pub offset: u64,
}

/// A function body waiting for validation.
pub struct PendingBody<'a> {
    pub body: FunctionBody<'a>,
    pub validate: FuncToValidate<ValidatorResources>,
}

pub struct ImportedFunction<'a> {
    pub module: &'a str,
    pub name: &'a str,
}

pub struct Module<'a> {
    pub types: Types,
    /// Imported functions, in function index order.
    pub imports: Vec<ImportedFunction<'a>>,
    /// Input function index of the defined `_start` export, when present.
    pub root: Option<u32>,
    /// Number of defined functions.
    pub defined: u32,
    /// Declared type index of every function, imported and defined.
    pub function_types: Vec<u32>,
    pub names: BTreeMap<u32, &'a str>,
    pub bodies: Vec<PendingBody<'a>>,
    /// Calls per defined function, in body order.
    pub calls: Vec<Vec<Call>>,
    /// Function indices placed in each table by its initializer and by active element segments.
    pub table_members: Vec<Vec<u32>>,
    /// Initial size of each table.
    pub table_sizes: Vec<u64>,
    /// The candidates of `call_ref`: see [`REFERENCED_FUNCTIONS`].
    pub referenced: Vec<u32>,
    /// Number of globals, imported and defined.
    pub globals: u32,
    /// Types of defined mutable numeric globals, which the root wrapper saves.
    pub saved_globals: Vec<ValType>,
    /// Number of types in the type section.
    pub type_count: u32,
    pub code_section: Range<u64>,
    pub module_bytes: usize,
    pub admission: Admission,
}

impl Module<'_> {
    pub fn imported_functions(&self) -> u32 {
        self.imports.len() as u32
    }

    pub fn function_count(&self) -> u32 {
        self.imported_functions() + self.defined
    }

    pub fn name(&self, function: u32) -> Option<&str> {
        self.names.get(&function).copied()
    }

    /// The canonical type at a type index, or `None` if the index is out of range. Bodies are
    /// read before they are validated, so their indices are checked, never trusted.
    pub fn type_id(&self, index: u32) -> Option<CoreTypeId> {
        let types = self.types.as_ref();
        (index < types.core_type_count_in_module()).then(|| types.core_type_at_in_module(index))
    }

    /// The canonical type of a function, or `None` if the index is out of range.
    pub fn function_type_id(&self, function: u32) -> Option<CoreTypeId> {
        let types = self.types.as_ref();
        (function < types.function_count()).then(|| types.core_function_at(function))
    }

    /// The canonical type of a tag, or `None` if the index is out of range.
    pub fn tag_type_id(&self, tag: u32) -> Option<CoreTypeId> {
        let types = self.types.as_ref();
        (tag < types.tag_count()).then(|| types.tag_at(tag))
    }
}

/// Every feature, so that validation accepts what admission then rejects by name.
fn features() -> WasmFeatures {
    WasmFeatures::all()
}

pub fn scan(bytes: &[u8], side: Side) -> Result<Module<'_>, ScanError> {
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(ScanError {
            message: format!(
                "input of {} bytes exceeds the {MAX_INPUT_BYTES}-byte limit",
                bytes.len()
            ),
            offset: 0,
        });
    }
    let mut scanner = Scanner {
        validator: Validator::new_with_features(features()),
        side,
        suspend_imports: 0,
        imports: Vec::new(),
        function_types: Vec::new(),
        names: BTreeMap::new(),
        bodies: Vec::new(),
        calls: Vec::new(),
        table_members: Vec::new(),
        table_sizes: Vec::new(),
        referenced: Vec::new(),
        globals: 0,
        global_functions: Vec::new(),
        saved_globals: Vec::new(),
        type_count: 0,
        code_section: 0..0,
        admission: Admission::default(),
        types: None,
        memories: 0,
        suspend: None,
        root: None,
    };
    for payload in Parser::new(0).parse_all(bytes) {
        scanner.payload(payload?)?;
    }
    let Some(types) = scanner.types.take() else {
        return Err(ScanError {
            message: String::from("module has no end"),
            offset: bytes.len() as u64,
        });
    };
    for members in &mut scanner.table_members {
        members.sort_unstable();
        members.dedup();
    }
    scanner.referenced.sort_unstable();
    scanner.referenced.dedup();
    scanner.pass_requirements();
    let defined = scanner.bodies.len() as u32;
    Ok(Module {
        types,
        imports: scanner.imports,
        root: scanner.root,
        defined,
        function_types: scanner.function_types,
        names: scanner.names,
        bodies: scanner.bodies,
        calls: scanner.calls,
        table_members: scanner.table_members,
        table_sizes: scanner.table_sizes,
        referenced: scanner.referenced,
        globals: scanner.globals,
        saved_globals: scanner.saved_globals,
        type_count: scanner.type_count,
        code_section: scanner.code_section,
        module_bytes: bytes.len(),
        admission: scanner.admission,
    })
}

struct Scanner<'a> {
    validator: Validator,
    side: Side,
    suspend_imports: u32,
    imports: Vec<ImportedFunction<'a>>,
    function_types: Vec<u32>,
    names: BTreeMap<u32, &'a str>,
    bodies: Vec<PendingBody<'a>>,
    calls: Vec<Vec<Call>>,
    table_members: Vec<Vec<u32>>,
    table_sizes: Vec<u64>,
    referenced: Vec<u32>,
    globals: u32,
    /// Per global: the functions its initializer names, or `None` when the host chooses it.
    global_functions: Vec<Option<Vec<u32>>>,
    saved_globals: Vec<ValType>,
    type_count: u32,
    code_section: Range<u64>,
    admission: Admission,
    types: Option<Types>,
    memories: u32,
    /// The input's `wafflify.suspend` import: its function index and byte offset.
    suspend: Option<(u32, u64)>,
    root: Option<u32>,
}

impl<'a> Scanner<'a> {
    fn payload(&mut self, payload: Payload<'a>) -> Result<(), ScanError> {
        match self.validator.payload(&payload)? {
            ValidPayload::Func(validate, body) => {
                self.function_body(&body)?;
                self.bodies.push(PendingBody { body, validate });
                return Ok(());
            }
            ValidPayload::End(types) => {
                self.types = Some(types);
                return Ok(());
            }
            ValidPayload::Parser(_) => {
                return Err(ScanError {
                    message: String::from("nested modules and components are not admitted"),
                    offset: 0,
                });
            }
            ValidPayload::Ok => {}
        }
        match payload {
            Payload::TypeSection(reader) => self.type_section(reader),
            Payload::ImportSection(reader) => self.import_section(reader),
            Payload::FunctionSection(reader) => {
                for type_index in reader {
                    self.function_types.push(type_index?);
                }
                Ok(())
            }
            Payload::TableSection(reader) => self.table_section(reader),
            Payload::MemorySection(reader) => self.memory_section(reader),
            Payload::GlobalSection(reader) => self.global_section(reader),
            Payload::ExportSection(reader) => self.export_section(reader),
            Payload::StartSection { range, .. } => {
                self.reject(
                    Rule::StartSection,
                    String::from("start section"),
                    range.start,
                );
                Ok(())
            }
            Payload::ElementSection(reader) => self.element_section(reader),
            Payload::DataSection(reader) => self.data_section(reader),
            Payload::CodeSectionStart {
                unchecked_range, ..
            } => {
                self.code_section = unchecked_range;
                Ok(())
            }
            Payload::CustomSection(reader) => {
                if let KnownCustom::Name(names) = reader.as_known() {
                    self.name_section(names);
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn reject(&mut self, rule: Rule, detail: String, offset: u64) {
        self.admission.reject(rule, detail, None, offset);
    }

    fn type_section(&mut self, reader: wasmparser::TypeSectionReader<'a>) -> Result<(), ScanError> {
        for group in reader.into_iter_with_offsets() {
            let (offset, group) = group?;
            for sub in group.types() {
                self.type_count += 1;
                self.sub_type(sub, offset);
            }
        }
        Ok(())
    }

    fn sub_type(&mut self, sub: &wasmparser::SubType, offset: u64) {
        // `call_indirect` matches subtypes at run time, and the closure matches type identity.
        if !sub.supertype_idxs.is_empty() {
            return self.reject(
                Rule::Gc,
                String::from("type with a declared supertype"),
                offset,
            );
        }
        let composite = &sub.composite_type;
        let func = match &composite.inner {
            CompositeInnerType::Func(func)
                if !composite.shared && composite.descriptor_idx.is_none() =>
            {
                func
            }
            CompositeInnerType::Cont(_) => {
                return self.reject(
                    Rule::StackSwitching,
                    String::from("continuation type"),
                    offset,
                );
            }
            _ => {
                return self.reject(
                    Rule::Gc,
                    String::from("non-function or shared type"),
                    offset,
                );
            }
        };
        let typed = func
            .params()
            .iter()
            .chain(func.results())
            .any(|ty| !admit::value_type_admitted(*ty));
        if typed {
            self.reject(
                Rule::Gc,
                String::from("typed reference in a function signature"),
                offset,
            );
        }
    }

    fn import_section(
        &mut self,
        reader: wasmparser::ImportSectionReader<'a>,
    ) -> Result<(), ScanError> {
        for import in reader.into_imports_with_offsets() {
            let (offset, import) = import?;
            match import.ty {
                TypeRef::Func(type_index) | TypeRef::FuncExact(type_index) => {
                    self.intrinsic(import.module, import.name, type_index, offset);
                    self.function_types.push(type_index);
                    self.imports.push(ImportedFunction {
                        module: import.module,
                        name: import.name,
                    });
                }
                TypeRef::Table(table) => {
                    self.reject(
                        Rule::ImportedTable,
                        format!("{}.{}", import.module, import.name),
                        offset,
                    );
                    self.table(table, offset);
                }
                TypeRef::Memory(memory) => self.memory(memory, offset),
                TypeRef::Global(global) => {
                    self.globals += 1;
                    self.global_functions.push(None);
                    if global.mutable {
                        let detail = format!("{}.{}", import.module, import.name);
                        self.reject(Rule::ImportedMutableGlobal, detail, offset);
                    }
                }
                TypeRef::Tag(_) => {}
            }
        }
        Ok(())
    }

    /// The `wafflify.*` intrinsic rules. The signature is checked against the type section.
    fn intrinsic(&mut self, module: &str, name: &str, type_index: u32, offset: u64) {
        if module != abi::INTRINSIC_MODULE {
            return;
        }
        if self.side == Side::Output {
            return self.reject(Rule::IntrinsicAfterPass, format!("{module}.{name}"), offset);
        }
        if name != abi::SUSPEND_IMPORT {
            return self.reject(
                Rule::SuspendImport,
                format!("unknown intrinsic {module}.{name}"),
                offset,
            );
        }
        self.suspend_imports += 1;
        if self.suspend.is_none() {
            self.suspend = Some((self.imports.len() as u32, offset));
        }
        if self.suspend_imports > 1 {
            self.reject(
                Rule::SuspendImport,
                String::from("more than one wafflify.suspend import"),
                offset,
            );
        }
        if !self.suspend_signature(type_index) {
            self.reject(
                Rule::SuspendImport,
                String::from("wafflify.suspend must be (i32, i32) -> i32"),
                offset,
            );
        }
    }

    fn suspend_signature(&self, type_index: u32) -> bool {
        let types = self.validator.types(0);
        let Some(types) = types else { return false };
        if type_index >= types.core_type_count_in_module() {
            return false;
        }
        let id = types.core_type_at_in_module(type_index);
        let CompositeInnerType::Func(func) = &types[id].composite_type.inner else {
            return false;
        };
        func.params() == [ValType::I32, ValType::I32] && func.results() == [ValType::I32]
    }

    fn table(&mut self, table: wasmparser::TableType, offset: u64) {
        if table.table64 {
            self.reject(Rule::Memory64, String::from("64-bit table"), offset);
        }
        if table.shared {
            self.reject(Rule::Threads, String::from("shared table"), offset);
        }
        if table.element_type != RefType::FUNCREF {
            self.reject(
                Rule::NonFuncrefTable,
                format!("{:?} table", table.element_type),
                offset,
            );
        }
        self.table_members.push(Vec::new());
        self.table_sizes.push(table.initial);
    }

    fn table_section(
        &mut self,
        reader: wasmparser::TableSectionReader<'a>,
    ) -> Result<(), ScanError> {
        for table in reader.into_iter_with_offsets() {
            let (offset, table) = table?;
            self.table(table.ty, offset);
            let TableInit::Expr(init) = table.init else {
                continue;
            };
            let index = self.table_members.len() - 1;
            let entry = self.constant_functions(&init)?;
            self.place(index, Vec::from([entry]), offset);
        }
        Ok(())
    }

    fn memory(&mut self, memory: wasmparser::MemoryType, offset: u64) {
        self.memories += 1;
        if self.memories > 1 {
            self.reject(Rule::MultiMemory, String::from("second memory"), offset);
        }
        if memory.memory64 {
            self.reject(Rule::Memory64, String::from("64-bit memory"), offset);
        }
        if memory.shared {
            self.reject(Rule::SharedMemory, String::from("shared memory"), offset);
        }
        if memory.page_size_log2.is_some() {
            self.reject(
                Rule::UnadmittedFeature,
                String::from("custom page size"),
                offset,
            );
        }
    }

    fn memory_section(
        &mut self,
        reader: wasmparser::MemorySectionReader<'a>,
    ) -> Result<(), ScanError> {
        for memory in reader.into_iter_with_offsets() {
            let (offset, memory) = memory?;
            self.memory(memory, offset);
        }
        Ok(())
    }

    fn global_section(
        &mut self,
        reader: wasmparser::GlobalSectionReader<'a>,
    ) -> Result<(), ScanError> {
        for global in reader.into_iter_with_offsets() {
            let (offset, global) = global?;
            self.globals += 1;
            let functions = self.constant_functions(&global.init_expr)?;
            if let Some(functions) = &functions {
                self.referenced.extend_from_slice(functions);
            }
            self.global_functions.push(functions);
            let ty = global.ty.content_type;
            if !admit::value_type_admitted(ty) {
                self.reject(Rule::Gc, String::from("typed reference global"), offset);
            }
            if !global.ty.mutable {
                continue;
            }
            if admit::is_reference(ty) {
                self.reject(
                    Rule::MutableReferenceGlobal,
                    format!("mutable {ty} global"),
                    offset,
                );
                continue;
            }
            self.saved_globals.push(ty);
        }
        Ok(())
    }

    fn export_section(
        &mut self,
        reader: wasmparser::ExportSectionReader<'a>,
    ) -> Result<(), ScanError> {
        for export in reader.into_iter_with_offsets() {
            let (offset, export) = export?;
            match export.kind {
                ExternalKind::Table => {
                    self.reject(Rule::ExportedTable, String::from(export.name), offset);
                }
                ExternalKind::Func | ExternalKind::FuncExact => {
                    self.referenced.push(export.index);
                    let defined = export.index >= self.imports.len() as u32;
                    if defined && export.name == abi::ROOT_EXPORT {
                        self.root = Some(export.index);
                    }
                }
                _ => {}
            }
            // Imports come first, so the suspend import is known here.
            if self.suspend.is_some() && abi::PASS_EXPORTS.contains(&export.name) {
                let detail = format!("the input already exports `{}`", export.name);
                self.reject(Rule::IntrinsicAfterPass, detail, offset);
            }
        }
        Ok(())
    }

    fn element_section(
        &mut self,
        reader: wasmparser::ElementSectionReader<'a>,
    ) -> Result<(), ScanError> {
        for element in reader.into_iter_with_offsets() {
            let (offset, element) = element?;
            let entries = self.element_entries(element.items)?;
            match element.kind {
                ElementKind::Active { table_index, .. } => {
                    self.place(table_index.unwrap_or(0) as usize, entries, offset);
                }
                // Passive segments reach a table only through `table.init`, which is rejected.
                ElementKind::Passive | ElementKind::Declared => {
                    self.referenced
                        .extend(entries.into_iter().flatten().flatten());
                }
            }
        }
        Ok(())
    }

    /// The functions each entry of a segment can hold, `None` for an entry the host chooses.
    fn element_entries(&self, items: ElementItems<'a>) -> Result<Vec<Option<Vec<u32>>>, ScanError> {
        match items {
            ElementItems::Functions(items) => items
                .into_iter()
                .map(|item| Ok(Some(Vec::from([item?]))))
                .collect(),
            ElementItems::Expressions(_, items) => items
                .into_iter()
                .map(|item| self.constant_functions(&item?))
                .collect(),
        }
    }

    /// Places an active segment's or a table initializer's entries in a table. An entry the
    /// host chooses, through an imported global, is rejected: the closure can't see it.
    fn place(&mut self, table: usize, entries: Vec<Option<Vec<u32>>>, offset: u64) {
        for entry in entries {
            let Some(functions) = entry else {
                self.reject(
                    Rule::HostTableEntry,
                    String::from("table entry read from an imported global"),
                    offset,
                );
                continue;
            };
            self.referenced.extend_from_slice(&functions);
            if let Some(members) = self.table_members.get_mut(table) {
                members.extend(functions);
            }
        }
    }

    /// The functions a constant expression can produce: its `ref.func`s and the functions of
    /// the globals it reads. `None` when it reads a global the host chooses.
    fn constant_functions(&self, expr: &ConstExpr<'_>) -> Result<Option<Vec<u32>>, ScanError> {
        let mut functions = Vec::new();
        let mut reader = expr.get_operators_reader();
        while !reader.eof() {
            match reader.read()? {
                Operator::RefFunc { function_index } => functions.push(function_index),
                Operator::GlobalGet { global_index } => {
                    let global = self.global_functions.get(global_index as usize);
                    let Some(Some(read)) = global else {
                        return Ok(None);
                    };
                    functions.extend_from_slice(read);
                }
                _ => {}
            }
        }
        Ok(Some(functions))
    }

    fn data_section(&mut self, reader: wasmparser::DataSectionReader<'a>) -> Result<(), ScanError> {
        for data in reader {
            let data = data?;
            if matches!(data.kind, DataKind::Passive) {
                self.reject(
                    Rule::PassiveData,
                    String::from("passive data segment"),
                    data.range.start,
                );
            }
        }
        Ok(())
    }

    fn name_section(&mut self, reader: wasmparser::NameSectionReader<'a>) {
        // A malformed name section only costs names; it never affects admission.
        for subsection in reader.into_iter().flatten() {
            let Name::Function(map) = subsection else {
                continue;
            };
            for naming in map.into_iter().flatten() {
                self.names.insert(naming.index, naming.name);
            }
        }
    }

    /// What the pass needs from a module it will rewrite: one that imports `wafflify.suspend`.
    fn pass_requirements(&mut self) {
        let Some((suspend, offset)) = self.suspend else {
            return;
        };
        if self.memories == 0 {
            self.reject(
                Rule::NoMemory,
                String::from("no memory for the arena"),
                offset,
            );
        }
        if self.root.is_none() {
            let detail = format!("no defined function exported as `{}`", abi::ROOT_EXPORT);
            self.reject(Rule::MissingRoot, detail, offset);
        }
        if self.referenced.binary_search(&suspend).is_ok() {
            let detail = format!(
                "{}.{} used other than by a call: an element segment, a table initializer, a \
                 global, an export or ref.func",
                abi::INTRINSIC_MODULE,
                abi::SUSPEND_IMPORT
            );
            self.reject(Rule::SuspendReferenced, detail, offset);
        }
        match runtime::record_bytes(&self.saved_globals) {
            Ok(image) if image > runtime::MAX_RECORD_BYTES => {
                let detail = format!("a {image}-byte globals image");
                self.reject(Rule::RecordTooLarge, detail, offset);
            }
            Ok(_) => {}
            // `global_section` keeps mutable references out of the image and rejects them.
            Err(error) => {
                let detail = format!("a globals image the pass can't record: {error:?}");
                self.reject(Rule::MutableReferenceGlobal, detail, offset);
            }
        }
    }

    /// Call edges and module-wide operator rules. Closure-only rules are checked later.
    fn function_body(&mut self, body: &FunctionBody<'a>) -> Result<(), ScanError> {
        let function = self.imports.len() as u32 + self.bodies.len() as u32;
        let mut calls = Vec::new();
        let mut reader = body.get_operators_reader()?;
        while !reader.eof() {
            let (op, offset) = reader.read_with_offset()?;
            self.check_indices(&op, offset)?;
            if let Some(callee) = callee(&op) {
                calls.push(Call { callee, offset });
            }
            if let Operator::RefFunc { function_index } = op {
                self.referenced.push(function_index);
            }
            if let OperatorClass::Rejected(rule, proposal) = admit::classify(&op) {
                self.admission
                    .reject(rule, String::from(proposal), Some(function), offset);
            }
        }
        self.calls.push(calls);
        Ok(())
    }

    /// Bodies are validated after the scan, so the indices the closure reads from them are
    /// checked here. An out-of-range index is an invalid module.
    fn check_indices(&self, op: &Operator<'_>, offset: u64) -> Result<(), ScanError> {
        let functions = self.function_types.len() as u32;
        let tables = self.table_members.len() as u32;
        let (kind, index, bound) = match *op {
            Operator::Call { function_index }
            | Operator::ReturnCall { function_index }
            | Operator::RefFunc { function_index } => ("function", function_index, functions),
            Operator::CallIndirect { table_index, .. }
            | Operator::ReturnCallIndirect { table_index, .. }
                if table_index >= tables =>
            {
                ("table", table_index, tables)
            }
            Operator::CallIndirect { type_index, .. }
            | Operator::ReturnCallIndirect { type_index, .. }
            | Operator::CallRef { type_index }
            | Operator::ReturnCallRef { type_index } => ("type", type_index, self.type_count),
            _ => return Ok(()),
        };
        if index < bound {
            return Ok(());
        }
        Err(ScanError {
            message: format!("{kind} index {index} out of range"),
            offset,
        })
    }
}

/// The callee of a call operator, if it is one.
pub fn callee(op: &Operator<'_>) -> Option<Callee> {
    match *op {
        Operator::Call { function_index } | Operator::ReturnCall { function_index } => {
            Some(Callee::Direct(function_index))
        }
        Operator::CallIndirect {
            type_index,
            table_index,
        }
        | Operator::ReturnCallIndirect {
            type_index,
            table_index,
        } => Some(Callee::Indirect {
            type_index,
            table: table_index,
        }),
        Operator::CallRef { type_index } | Operator::ReturnCallRef { type_index } => {
            Some(Callee::Indirect {
                type_index,
                table: REFERENCED_FUNCTIONS,
            })
        }
        _ => None,
    }
}
