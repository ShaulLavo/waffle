//! Hand-instrumented programs for the round-trip oracle, built without the transform.
//!
//! Each program comes in two forms:
//! - **plain:** what the transform reads. It calls `wafflify.suspend`, which the oracle's host
//!   answers with 1.
//! - **instrumented:** written by hand against the §4.6 ABI. Each frame checks the mode after
//!   every call that can reach the leaf, captures through its layout's save helper, and on
//!   REWIND restores its locals through the restore helper and re-enters the call it was in.
//!
//! The instrumented form declares every generated function and global as a stub, in the order
//! [`PassFunctions`] and [`PassGlobals`] give them, and names them as the pass does, so the
//! hand-written bodies can call them and the oracle can tell a trap in them from a program trap.
//! [`build`] then replaces each stub's body with the code [`wafflify::runtime`]
//! generates: the leaf, the root wrapper, the ABI exports, arena chunk management, and the
//! record and layout helpers.

#![allow(dead_code)]

use wafflify::abi;
use wafflify::runtime::{self, Levers, PassFunctions, PassGlobals, Shared, TypeTable};
use wasm_encoder::{CodeSection, RawSection};
use wasmparser::{KnownCustom, Name, Parser, Payload, ValType};

/// The arena every fixture passes to the leaf.
pub const ARENA: u32 = 1024;

/// The pass's globals as stubs, named from [`runtime::GLOBAL_NAMES`]: the mutable ones, then the
/// immutable ABI revision.
fn global_stubs() -> String {
    let (abi_global, mutable) = runtime::GLOBAL_NAMES.split_last().expect("globals");
    let mut stubs: Vec<String> = mutable
        .iter()
        .map(|name| format!("(global ${name} (mut i32) (i32.const 0))"))
        .collect();
    let revision = abi::ABI_REVISION;
    stubs.push(format!("(global ${abi_global} i32 (i32.const {revision}))"));
    stubs.join("\n    ")
}

/// Signatures of the fixed functions, in [`PassFunctions::names`] order. `_start` takes and
/// returns nothing in every fixture.
const FIXED_SIGNATURES: [&str; 9] = [
    "(param i32 i32) (result i32)",
    "",
    "(param i32)",
    "(result i32)",
    "(result i32)",
    "(param i32)",
    "",
    "(param i32 i32 i32) (result i32)",
    "(param i32 i32) (result i32)",
];

const ABI_EXPORTS: &str = r#"
    (export "_start" (func $__wafflify_root))
    (export "__wafflify_state" (func $__wafflify_state))
    (export "__wafflify_arena" (func $__wafflify_arena))
    (export "__wafflify_rewind" (func $__wafflify_rewind))
    (export "__wafflify_abi" (global $__wafflify_abi))"#;

/// A program in both forms.
pub struct Program {
    /// Module fields shared by both forms: memory, globals.
    pub prelude: String,
    pub plain: String,
    pub instrumented: String,
    /// The save and restore layouts the instrumented form uses: layout `i` has helpers
    /// `$__wafflify_save_i` and `$__wafflify_restore_i`.
    pub layouts: Vec<Vec<ValType>>,
    /// The globals the root wrapper saves and restores, by index and type.
    pub saved_globals: Vec<(u32, ValType)>,
    /// The largest record the instrumented form pushes through `$__wafflify_push` directly,
    /// outside any layout; 0 when it pushes none.
    pub raw_record_bytes: u32,
    /// The instrumented form imports `wafflify.suspend` too, as a stand-in pass that leaves
    /// some calls on it, for the host to answer.
    pub host_suspend: bool,
}

pub struct Built {
    pub plain: Vec<u8>,
    pub instrumented: Vec<u8>,
}

fn wat(ty: ValType) -> &'static str {
    match ty {
        ValType::I32 => "i32",
        ValType::I64 => "i64",
        ValType::F32 => "f32",
        ValType::F64 => "f64",
        ValType::V128 => "v128",
        ValType::Ref(_) => panic!("records hold no references"),
    }
}

fn list(kind: &str, types: &[ValType]) -> String {
    if types.is_empty() {
        return String::new();
    }
    let types: Vec<&str> = types.iter().map(|ty| wat(*ty)).collect();
    format!("({kind} {})", types.join(" "))
}

/// The generated functions as stubs, in [`PassFunctions`] order: the fixed ones by their names,
/// then each layout's save and restore helper.
fn function_stubs(levers: &Levers, layouts: &[Vec<ValType>]) -> String {
    let fixed = PassFunctions::after(0, levers).names(levers);
    let names = fixed.map(|(_, name)| name).zip(FIXED_SIGNATURES);
    let mut stubs: Vec<String> = names
        .map(|(name, signature)| format!("(func ${name} {signature} unreachable)"))
        .collect();
    for (index, layout) in layouts.iter().enumerate() {
        let save = list("param", &runtime::save_signature(layout));
        let restore = list("result", &runtime::restore_results(layout));
        let (save_name, restore_name) =
            (runtime::SAVE_HELPER_PREFIX, runtime::RESTORE_HELPER_PREFIX);
        stubs.push(format!("(func ${save_name}{index} {save} unreachable)"));
        stubs.push(format!(
            "(func ${restore_name}{index} (param i32) {restore} unreachable)"
        ));
    }
    stubs.join("\n    ")
}

fn parse(text: &str) -> Vec<u8> {
    wat::parse_str(text).unwrap_or_else(|error| panic!("fixture does not parse: {error}\n{text}"))
}

/// Function names, counts of functions and globals, from a module `wat` produced.
struct Index {
    names: Vec<(u32, String)>,
    imported: u32,
    functions: u32,
    globals: u32,
}

fn index(bytes: &[u8]) -> Index {
    let mut index = Index {
        names: Vec::new(),
        imported: 0,
        functions: 0,
        globals: 0,
    };
    for payload in Parser::new(0).parse_all(bytes) {
        match payload.expect("fixture parses") {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    match import.expect("import").ty {
                        wasmparser::TypeRef::Func(_) => index.imported += 1,
                        wasmparser::TypeRef::Global(_) => index.globals += 1,
                        _ => {}
                    }
                }
            }
            Payload::FunctionSection(reader) => index.functions = reader.count(),
            Payload::GlobalSection(reader) => index.globals += reader.count(),
            Payload::CustomSection(reader) => {
                let KnownCustom::Name(names) = reader.as_known() else {
                    continue;
                };
                for name in names.into_iter().flatten() {
                    let Name::Function(map) = name else { continue };
                    for naming in map.into_iter().flatten() {
                        index.names.push((naming.index, naming.name.to_owned()));
                    }
                }
            }
            _ => {}
        }
    }
    index.functions += index.imported;
    index
}

fn function(index: &Index, name: &str) -> u32 {
    index
        .names
        .iter()
        .find(|(_, candidate)| candidate == name)
        .unwrap_or_else(|| panic!("no function named {name}"))
        .0
}

fn slice(bytes: &[u8], range: core::ops::Range<u64>) -> &[u8] {
    &bytes[range.start as usize..range.end as usize]
}

/// Replaces the stub bodies with the generated code.
fn splice(bytes: &[u8], generated: &[(u32, wasm_encoder::Function)], imported: u32) -> Vec<u8> {
    let mut out = wasm_encoder::Module::new();
    let mut code: Option<CodeSection> = None;
    let mut defined = 0;
    for payload in Parser::new(0).parse_all(bytes) {
        let payload = payload.expect("fixture parses");
        match &payload {
            Payload::CodeSectionStart { .. } => {
                code = Some(CodeSection::new());
                continue;
            }
            Payload::CodeSectionEntry(body) => {
                let function = imported + defined;
                defined += 1;
                let section = code.as_mut().expect("code section");
                match generated.iter().find(|(index, _)| *index == function) {
                    Some((_, body)) => section.function(body),
                    None => section.raw(slice(bytes, body.range())),
                };
                continue;
            }
            _ => {}
        }
        if let Some(section) = code.take() {
            out.section(&section);
        }
        if let Some((id, range)) = payload.as_section() {
            out.section(&RawSection {
                id,
                data: slice(bytes, range),
            });
        }
    }
    out.finish()
}

/// Builds both forms of `program`, generating the runtime with `levers`.
pub fn build(program: &Program, levers: Levers) -> Built {
    let prelude = &program.prelude;
    let plain = parse(&format!(
        r#"(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "env" "log" (func $log (param i32)))
    (import "env" "log64" (func $log64 (param i64)))
    {prelude}
    {}
    (export "_start" (func $start)))"#,
        program.plain
    ));
    let stubs = function_stubs(&levers, &program.layouts);
    let globals = global_stubs();
    let suspend = if program.host_suspend {
        r#"(import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))"#
    } else {
        ""
    };
    let text = format!(
        r#"(module
    {suspend}
    (import "env" "log" (func $log (param i32)))
    (import "env" "log64" (func $log64 (param i64)))
    {prelude}
    {}
    {stubs}
    {globals}
    {ABI_EXPORTS})"#,
        program.instrumented
    );
    let stubbed = parse(&text);
    let index = index(&stubbed);
    // The layout helpers follow the fixed functions, so they start at the fixed count.
    let fixed = PassFunctions::after(0, &levers).layouts;
    let generated_count = fixed + 2 * program.layouts.len() as u32;
    let functions = PassFunctions::after(index.functions - generated_count, &levers);
    assert_eq!(function(&index, "__wafflify_leaf"), functions.leaf);
    let globals = PassGlobals::after(index.globals - runtime::GLOBAL_NAMES.len() as u32);
    let types = TypeTable::new(0, [].into_iter()).expect("types");
    let mut shared = Shared::new(levers, globals, functions, types);
    for layout in &program.layouts {
        shared.layout_helpers(layout).expect("a numeric layout");
    }
    let saved: Vec<ValType> = program.saved_globals.iter().map(|(_, ty)| *ty).collect();
    let largest_record = shared
        .largest_record(&saved)
        .expect("numeric records")
        .max(program.raw_record_bytes);
    let start = function(&index, "start");
    let mut bodies = vec![
        runtime::leaf(&shared),
        runtime::root(&shared, start, None, &[], &[], &program.saved_globals).expect("root"),
        runtime::rewind(&shared),
        runtime::getter(globals.mode),
        runtime::getter(globals.arena),
        runtime::grow(&shared, largest_record),
        runtime::pop_chunk(&shared),
    ];
    if levers.record_helpers {
        bodies.push(runtime::push(&shared));
        bodies.push(runtime::pop(&shared));
    }
    for layout in &program.layouts {
        bodies.push(runtime::save_helper(&shared, layout).expect("save helper"));
        bodies.push(runtime::restore_helper(&shared, layout).expect("restore helper"));
    }
    let generated: Vec<(u32, wasm_encoder::Function)> = bodies
        .into_iter()
        .enumerate()
        .map(|(offset, body)| (functions.leaf + offset as u32, body))
        .collect();
    let instrumented = splice(&stubbed, &generated, index.imported);
    wasmparser::Validator::new()
        .validate_all(&instrumented)
        .unwrap_or_else(|error| panic!("instrumented fixture is invalid: {error}"));
    Built {
        plain,
        instrumented,
    }
}

/// `$start` in both forms: each call is a site whose `i64` result is logged, followed by
/// `after`. The instrumented form routes a rewind to the call it was in with a `br_table` over
/// nested blocks, the shape a lowered `switch` takes, and saves no locals (layout 0, empty). An
/// unknown site ID takes the `br_table`'s default, which traps, as the transform's must.
pub fn start(calls: &[&str], after: &str) -> (String, String) {
    let plain = calls
        .iter()
        .map(|call| format!("{call} call $log64 {after}"))
        .collect::<Vec<_>>()
        .join("\n    ");
    let plain = format!("(func $start\n    {plain})");
    let count = calls.len();
    let mut text =
        String::from("(func $start (local $r i64)\n    block $done\n    block $unknown\n");
    for site in (0..count).rev() {
        text += &format!("    block $to{site}\n");
    }
    text += "    global.get $__wafflify_mode i32.const 2 i32.ne br_if $to0\n";
    text += &format!(
        "    i32.const 0 call ${}0 br_table",
        runtime::RESTORE_HELPER_PREFIX
    );
    for site in 0..count {
        text += &format!(" $to{site}");
    }
    text += " $unknown\n    end\n";
    let save = runtime::SAVE_HELPER_PREFIX;
    for (site, call) in calls.iter().enumerate() {
        text += &format!(
            "    {call} local.set $r
    global.get $__wafflify_mode
    if i32.const {site} i32.const 0 call ${save}0 return end
    local.get $r call $log64 {after}\n"
        );
        if site + 1 < count {
            text += "    end\n";
        }
    }
    text += "    br $done\n    end\n    unreachable\n    end\n  )";
    (plain, text)
}
