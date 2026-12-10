//! The fork-profile admission verifier (S4 §4.2).
//!
//! It admits what LLVM and `wasm-opt -Oz` emit for wasi-sdk and rustc programs, and rejects
//! everything else by name. Every rejection names its rule, the function index and name when
//! one applies, and the byte offset. There is no warning mode.
//!
//! Module-wide rules are checked while the module is scanned. Rules that depend on the closure
//! (`call_ref` and tail calls inside it, reference values live across a site) are checked while
//! closure functions are analyzed. The routing rule of §4.2 ("a forward jump into a construct
//! that structured routing cannot reach") is checked on the construct tree: a `catch` clause
//! that names a loop holding a site, and a loop with parameters that holds a site.
//!
//! A module that imports `wafflify.suspend` is one the pass will rewrite, so it must also give
//! the pass what it needs: a memory for the arena, a defined `_start` to wrap, a suspend import
//! that only direct calls use, ABI export names of its own, and records within
//! [`crate::runtime::MAX_RECORD_BYTES`].

use alloc::string::String;
use alloc::vec::Vec;
use core::fmt;
use wasmparser::{HeapType, Operator, RefType, ValType};

/// The most rejections one analysis records. Hostile input can't grow the list without bound.
pub const MAX_REJECTIONS: usize = 256;

/// A named admission rule. A module that fails validation or exceeds a limit is an
/// [`AnalyzeError`](crate::AnalyzeError), not a rejection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rule {
    /// The module has a start section.
    StartSection,
    /// Legacy exception handling: `try`, `catch`, `catch_all`, `delegate`, `rethrow`.
    LegacyExceptions,
    /// A GC opcode or type, or a typed function reference.
    Gc,
    /// A stack-switching opcode or type.
    StackSwitching,
    /// An atomic opcode or a shared table.
    Threads,
    /// A 64-bit memory or table.
    Memory64,
    /// More than one memory.
    MultiMemory,
    /// A shared memory. The threaded-image delta admits it.
    SharedMemory,
    /// A passive data segment. The threaded-image delta admits it.
    PassiveData,
    /// `table.set`, `table.grow`, `table.fill`, `table.copy` or `table.init`.
    TableMutation,
    /// An imported table.
    ImportedTable,
    /// An exported table, which the host could `Table.set`.
    ExportedTable,
    /// An active element segment or a table initializer that reads an imported global, so the
    /// host chooses a table entry.
    HostTableEntry,
    /// A table whose elements are not `funcref`.
    NonFuncrefTable,
    /// An imported mutable global.
    ImportedMutableGlobal,
    /// A mutable global of reference type, which the root wrapper cannot save.
    MutableReferenceGlobal,
    /// An opcode or type from a proposal outside the admitted set.
    UnadmittedFeature,
    /// `call_ref` or `return_call_ref` in a closure function.
    CallRefInClosure,
    /// `return_call` or `return_call_indirect` in a closure function.
    TailCallInClosure,
    /// An `exnref`, `funcref` or `externref` value live across a site.
    ReferenceLiveAcrossSite,
    /// More than one `wafflify.suspend` import, a wrong signature, or an unknown intrinsic.
    SuspendImport,
    /// A `wafflify.*` import left in the pass's output, or an input export that takes one of
    /// the pass's ABI export names.
    IntrinsicAfterPass,
    /// A site or construct that structured routing can't reach: a `catch` clause naming a loop
    /// that holds a site, or a loop with parameters on a route.
    Unroutable,
    /// A module that imports `wafflify.suspend` has no memory for the arena.
    NoMemory,
    /// A module that imports `wafflify.suspend` exports no defined function as `_start` for the
    /// root wrapper.
    MissingRoot,
    /// `wafflify.suspend` used other than by a direct call: placed in a table by an element
    /// segment or a table initializer, held by a global, exported, or named by `ref.func`.
    SuspendReferenced,
    /// A record over [`crate::runtime::MAX_RECORD_BYTES`]: the globals image here, and a
    /// frame's full layout in the transform.
    RecordTooLarge,
}

impl Rule {
    pub const fn name(self) -> &'static str {
        match self {
            Rule::StartSection => "start-section",
            Rule::LegacyExceptions => "legacy-exceptions",
            Rule::Gc => "gc",
            Rule::StackSwitching => "stack-switching",
            Rule::Threads => "threads",
            Rule::Memory64 => "memory64",
            Rule::MultiMemory => "multi-memory",
            Rule::SharedMemory => "shared-memory",
            Rule::PassiveData => "passive-data",
            Rule::TableMutation => "table-mutation",
            Rule::ImportedTable => "imported-table",
            Rule::ExportedTable => "exported-table",
            Rule::HostTableEntry => "host-table-entry",
            Rule::NonFuncrefTable => "non-funcref-table",
            Rule::ImportedMutableGlobal => "imported-mutable-global",
            Rule::MutableReferenceGlobal => "mutable-reference-global",
            Rule::UnadmittedFeature => "unadmitted-feature",
            Rule::CallRefInClosure => "call-ref-in-closure",
            Rule::TailCallInClosure => "tail-call-in-closure",
            Rule::ReferenceLiveAcrossSite => "reference-live-across-site",
            Rule::SuspendImport => "suspend-import",
            Rule::IntrinsicAfterPass => "intrinsic-after-pass",
            Rule::Unroutable => "unroutable",
            Rule::NoMemory => "no-memory",
            Rule::MissingRoot => "missing-root",
            Rule::SuspendReferenced => "suspend-referenced",
            Rule::RecordTooLarge => "record-too-large",
        }
    }
}

/// One rejection: the rule, what matched, where.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rejection {
    pub rule: Rule,
    pub detail: String,
    /// The function index, for a rule that matched inside a function.
    pub function: Option<u32>,
    /// The function's name from the name section, filled in once the module is scanned.
    pub function_name: Option<String>,
    /// Byte offset in the input.
    pub offset: u64,
}

impl fmt::Display for Rejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.rule.name(), self.detail)?;
        if let Some(index) = self.function {
            write!(f, " in function {index}")?;
        }
        if let Some(name) = &self.function_name {
            write!(f, " `{name}`")?;
        }
        write!(f, " at offset {:#x}", self.offset)
    }
}

/// Which side of the pass a module is on. The intrinsic rules differ.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    /// A module before the pass: at most one `wafflify.suspend`, nothing else from `wafflify`.
    Input,
    /// The pass's output: no `wafflify.*` import at all.
    Output,
}

/// Collects rejections up to [`MAX_REJECTIONS`].
#[derive(Debug, Default)]
pub struct Admission {
    rejections: Vec<Rejection>,
    dropped: usize,
}

impl Admission {
    pub fn reject(&mut self, rule: Rule, detail: String, function: Option<u32>, offset: u64) {
        if self.rejections.len() >= MAX_REJECTIONS {
            self.dropped += 1;
            return;
        }
        self.rejections.push(Rejection {
            rule,
            detail,
            function,
            function_name: None,
            offset,
        });
    }

    pub fn rejections(&self) -> &[Rejection] {
        &self.rejections
    }

    /// Rejections past [`MAX_REJECTIONS`] that were counted but not kept.
    pub fn dropped(&self) -> usize {
        self.dropped
    }

    pub fn is_admitted(&self) -> bool {
        self.rejections.is_empty()
    }

    pub(crate) fn name_functions(&mut self, name: impl Fn(u32) -> Option<String>) {
        for rejection in &mut self.rejections {
            rejection.function_name = rejection.function.and_then(&name);
        }
    }
}

/// The proposal an operator comes from, named as wasmparser groups its operators. A proposal
/// wasmparser adds later fails to compile here, so an upgrade can't admit it silently.
#[allow(non_camel_case_types)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proposal {
    mvp,
    sign_extension,
    saturating_float_to_int,
    bulk_memory,
    reference_types,
    tail_call,
    memory_control,
    threads,
    simd,
    relaxed_simd,
    exceptions,
    legacy_exceptions,
    shared_everything_threads,
    function_references,
    stack_switching,
    wide_arithmetic,
    acquire_release_atomics,
    gc,
    custom_descriptors,
}

impl Proposal {
    pub fn of(op: &Operator<'_>) -> Option<Proposal> {
        macro_rules! define_proposal {
            ($( @$proposal:ident $op:ident $({ $($arg:ident: $argty:ty),* })? => $visit:ident ($($ann:tt)*))*) => {
                match op {
                    $( Operator::$op { .. } => Some(Proposal::$proposal), )*
                    _ => None,
                }
            };
        }
        wasmparser::for_each_operator!(define_proposal)
    }

    pub fn name(self) -> &'static str {
        macro_rules! names {
            ($($variant:ident)*) => {
                match self { $(Proposal::$variant => stringify!($variant),)* }
            };
        }
        names!(mvp sign_extension saturating_float_to_int bulk_memory reference_types tail_call
            memory_control threads simd relaxed_simd exceptions legacy_exceptions
            shared_everything_threads function_references stack_switching wide_arithmetic
            acquire_release_atomics gc custom_descriptors)
    }
}

/// What the module-wide operator rules decide for one operator.
pub enum OperatorClass {
    Admitted,
    /// Admitted outside the closure; rejected with this rule inside it.
    ClosureOnly(Rule),
    Rejected(Rule, &'static str),
}

/// The module-wide rule for an operator, wherever it appears.
pub fn classify(op: &Operator<'_>) -> OperatorClass {
    match op {
        Operator::TableSet { .. }
        | Operator::TableGrow { .. }
        | Operator::TableFill { .. }
        | Operator::TableCopy { .. }
        | Operator::TableInit { .. } => {
            return OperatorClass::Rejected(Rule::TableMutation, "table mutation");
        }
        // `table.init` is rejected, so no element segment is ever in use and dropping one is a no-op.
        Operator::ElemDrop { .. } => return OperatorClass::Admitted,
        Operator::CallRef { .. } | Operator::ReturnCallRef { .. } => {
            return OperatorClass::ClosureOnly(Rule::CallRefInClosure);
        }
        Operator::ReturnCall { .. } | Operator::ReturnCallIndirect { .. } => {
            return OperatorClass::ClosureOnly(Rule::TailCallInClosure);
        }
        _ => {}
    }
    let Some(proposal) = Proposal::of(op) else {
        return OperatorClass::Rejected(Rule::UnadmittedFeature, "unknown operator");
    };
    let rule = match proposal {
        Proposal::mvp
        | Proposal::sign_extension
        | Proposal::saturating_float_to_int
        | Proposal::bulk_memory
        | Proposal::reference_types
        | Proposal::simd
        | Proposal::exceptions => return OperatorClass::Admitted,
        Proposal::legacy_exceptions => Rule::LegacyExceptions,
        Proposal::gc | Proposal::function_references | Proposal::custom_descriptors => Rule::Gc,
        Proposal::stack_switching => Rule::StackSwitching,
        Proposal::threads
        | Proposal::shared_everything_threads
        | Proposal::acquire_release_atomics => Rule::Threads,
        Proposal::tail_call
        | Proposal::memory_control
        | Proposal::relaxed_simd
        | Proposal::wide_arithmetic => Rule::UnadmittedFeature,
    };
    OperatorClass::Rejected(rule, proposal.name())
}

/// Whether a value type is admitted in signatures, locals and globals. Typed and GC references
/// are not; the three abstract nullable references LLVM uses are.
pub fn value_type_admitted(ty: ValType) -> bool {
    match ty {
        ValType::I32 | ValType::I64 | ValType::F32 | ValType::F64 | ValType::V128 => true,
        ValType::Ref(reference) => reference_admitted(reference),
    }
}

fn reference_admitted(reference: RefType) -> bool {
    if !reference.is_nullable() {
        return false;
    }
    matches!(
        reference.heap_type(),
        HeapType::Abstract { shared: false, ty }
            if matches!(ty, wasmparser::AbstractHeapType::Func
                | wasmparser::AbstractHeapType::Extern
                | wasmparser::AbstractHeapType::Exn)
    )
}

/// Whether a value type is a reference, which may not be live across a site.
pub fn is_reference(ty: ValType) -> bool {
    matches!(ty, ValType::Ref(_))
}
