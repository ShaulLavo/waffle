//! `process`: the fork transform, then interrupt instrumentation, as one pipeline (S4 §4.1,
//! §4.8).
//!
//! The sweep runs every generated program through `process` with a countdown of one, so a
//! checkpoint's host call runs at every function entry and loop header, rewind copies and
//! capture helpers included, and the processed program must still round-trip.

mod common;
mod oracle;
mod sweep;

use sweep::{Applied, Pass, Sweep};
use wafflify::interrupt::{self, InterruptOptions, Policy, Profile};
use wafflify::{ProcessError, ProcessOptions, TransformError, TransformOptions, process};
use wasmparser::{KnownCustom, Parser, Payload, TypeRef};

const DEFAULT_CASES: u64 = 300;

struct Process;

impl Pass for Process {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String> {
        let transforms = oracle::all_options();
        let options = ProcessOptions {
            transform: transforms[(case % transforms.len() as u64) as usize],
            interrupt: InterruptOptions {
                interval: 1,
                ..InterruptOptions::default()
            },
        };
        match process(wasm, &options) {
            Ok(processed) => {
                let fork = processed
                    .fork
                    .as_ref()
                    .ok_or("a fork module skipped the transform")?;
                if processed.interrupt.branch_hints != fork.branch_hints {
                    return Err(format!(
                        "{} of {} branch hints shipped",
                        processed.interrupt.branch_hints, fork.branch_hints
                    ));
                }
                let transformed = wafflify::transform(wasm, &options.transform)
                    .map_err(|error| error.to_string())?;
                check_sources(wasm, &options.transform, &processed)?;
                Ok(Applied::Output(with_names(
                    processed.bytes,
                    &transformed.bytes,
                )))
            }
            Err(ProcessError::Fork(TransformError::Rejected { rejections, .. })) => {
                let rules = rejections.iter().map(|rejection| rejection.rule.name());
                Ok(Applied::Rejected(rules.collect()))
            }
            // A generated feature outside the interrupt pass's list, such as an extended
            // constant expression.
            Err(ProcessError::Interrupt(_)) => Ok(Applied::Rejected(vec!["interrupt"])),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[test]
fn processed_programs_round_trip_under_constant_checkpoints() {
    let sweep = Sweep::from_env(DEFAULT_CASES);
    let tally = sweep::run(&Process, sweep);
    eprintln!(
        "process sweep: {} cases from seed {:#x}: {tally:?}",
        sweep.cases, sweep.seed
    );
    assert!(tally.mismatches.is_empty(), "{:?}", tally.mismatches);
    assert!(tally.forked > 0, "no case forked: {tally:?}");
}

/// The index map names each source definition once, each rewind copy and each resume body, and
/// every function it names carries its source's name in the transform's name section, a copy's
/// and a resume body's with their suffixes. The source is renamed first, every definition after its index, so no name is
/// missing; names don't change the transform's code. The interrupt pass adds one import, so the
/// transform's definitions sit one lower.
fn check_sources(
    source: &[u8],
    options: &TransformOptions,
    processed: &wafflify::Processed,
) -> Result<(), String> {
    let definitions = defined_functions(source);
    let named = renamed(source, definitions.clone());
    let transformed = wafflify::transform(&named, options).map_err(|error| error.to_string())?;
    let source_names = function_names(&named);
    let transformed_names = function_names(&transformed.bytes);
    let fork = processed.fork.as_ref().ok_or("no transform")?;
    let mut seen = std::collections::BTreeMap::<u32, u32>::new();
    for run in processed.functions.runs() {
        for offset in 0..run.count {
            let (output, from) = (run.output + offset, run.source + offset);
            *seen.entry(from).or_default() += 1;
            let name = source_names.get(&from);
            let named = transformed_names.get(&(output - 1));
            let suffixed = [
                wafflify::runtime::REWIND_COPY_SUFFIX,
                wafflify::runtime::RESUME_BODY_SUFFIX,
            ]
            .map(|suffix| name.map(|name| format!("{name}{suffix}")));
            if named != name && !suffixed.iter().any(|suffixed| named == suffixed.as_ref()) {
                return Err(format!(
                    "output function {output} maps to {from} ({name:?}) but is named {named:?}"
                ));
            }
        }
    }
    let mapped: u32 = seen.values().sum();
    if seen.keys().copied().ne(definitions.clone())
        || mapped != definitions.len() as u32 + fork.copy_count + fork.split_copies
    {
        return Err(format!(
            "the map covers {mapped} functions from {} sources, for {} definitions, {} copies \
             and {} resume bodies",
            seen.len(),
            definitions.len(),
            fork.copy_count,
            fork.split_copies
        ));
    }
    Ok(())
}

/// `module` without its name section, with one naming each definition `f<index>`.
fn renamed(module: &[u8], definitions: std::ops::Range<u32>) -> Vec<u8> {
    let mut out = wasm_encoder::Module::new();
    for payload in Parser::new(0).parse_all(module) {
        let payload = payload.unwrap();
        if let Payload::CustomSection(reader) = &payload
            && reader.name() == "name"
        {
            continue;
        }
        if let Some((id, range)) = payload.as_section() {
            out.section(&wasm_encoder::RawSection {
                id,
                data: &module[range.start as usize..range.end as usize],
            });
        }
    }
    let mut names = wasm_encoder::NameMap::new();
    for function in definitions {
        names.append(function, &format!("f{function}"));
    }
    let mut section = wasm_encoder::NameSection::new();
    section.functions(&names);
    out.section(&section);
    out.finish()
}

fn defined_functions(module: &[u8]) -> std::ops::Range<u32> {
    let imported = function_imports(module).len() as u32;
    let mut defined = 0;
    for payload in Parser::new(0).parse_all(module) {
        if let Payload::FunctionSection(reader) = payload.unwrap() {
            defined = reader.count();
        }
    }
    imported..imported + defined
}

fn function_names(module: &[u8]) -> std::collections::BTreeMap<u32, String> {
    let mut names = std::collections::BTreeMap::new();
    for payload in Parser::new(0).parse_all(module) {
        let Payload::CustomSection(reader) = payload.unwrap() else {
            continue;
        };
        let wasmparser::KnownCustom::Name(section) = reader.as_known() else {
            continue;
        };
        for subsection in section.into_iter().flatten() {
            let wasmparser::Name::Function(map) = subsection else {
                continue;
            };
            for naming in map.into_iter().flatten() {
                names.insert(naming.index, String::from(naming.name));
            }
        }
    }
    names
}

/// `processed` with the transform's function names, so the oracle can say which function
/// trapped. The interrupt pass drops custom sections and adds one function import, so the names
/// of defined functions move up by one.
fn with_names(mut processed: Vec<u8>, transformed: &[u8]) -> Vec<u8> {
    let imported = function_imports(transformed).len() as u32;
    let mut names = wasm_encoder::NameMap::new();
    for payload in Parser::new(0).parse_all(transformed) {
        let Payload::CustomSection(reader) = payload.unwrap() else {
            continue;
        };
        let wasmparser::KnownCustom::Name(section) = reader.as_known() else {
            continue;
        };
        for subsection in section.into_iter().flatten() {
            let wasmparser::Name::Function(map) = subsection else {
                continue;
            };
            for naming in map.into_iter().flatten() {
                let index = naming.index + u32::from(naming.index >= imported);
                names.append(index, naming.name);
            }
        }
    }
    let mut section = wasm_encoder::NameSection::new();
    section.functions(&names);
    wasm_encoder::Section::append_to(&section, &mut processed);
    processed
}

/// The function imports of `module`, as `module.name`.
fn function_imports(module: &[u8]) -> Vec<String> {
    let mut names = Vec::new();
    for payload in Parser::new(0).parse_all(module) {
        let Payload::ImportSection(reader) = payload.unwrap() else {
            continue;
        };
        for import in reader.into_imports() {
            let import = import.unwrap();
            if matches!(import.ty, TypeRef::Func(_)) {
                names.push(format!("{}.{}", import.module, import.name));
            }
        }
    }
    names
}

#[test]
fn a_fork_module_is_transformed_then_instrumented() {
    let wat = format!(
        r#"(module {}
            (memory (export "memory") 1)
            (func $work (result i32)
              (local i32)
              (loop $l (br_if $l (i32.lt_u (local.tee 0 (i32.add (local.get 0) (i32.const 1))) (i32.const 3))))
              (call $suspend (i32.const 1024) (i32.const 65536)))
            (func (export "_start") (drop (call $work))))"#,
        common::SUSPEND
    );
    let processed = process(&common::module(&wat), &ProcessOptions::default()).unwrap();
    let fork = processed.fork.expect("the module imports the intrinsic");
    assert!(fork.branch_hints > 0);
    assert_eq!(processed.interrupt.branch_hints, fork.branch_hints);
    // Every defined function takes an entry checkpoint: the program's, its rewind copies and the
    // transform's runtime alike (§4.8 item 3).
    let defined = Parser::new(0)
        .parse_all(&processed.bytes)
        .filter(|payload| matches!(payload, Ok(Payload::CodeSectionEntry(_))))
        .count() as u32;
    assert_eq!(processed.interrupt.functions, defined);
    assert_eq!(
        function_imports(&processed.bytes),
        [format!(
            "{}.{}",
            interrupt::HOST_MODULE,
            interrupt::FATAL_IMPORT
        )]
    );
}

#[test]
fn a_module_without_the_intrinsic_is_only_instrumented() {
    let module = common::module(r#"(module (func (export "_start") (loop)))"#);
    let options = ProcessOptions {
        interrupt: InterruptOptions {
            profile: Profile::Ordinary,
            interval: 7,
            policy: Policy::Entry,
        },
        ..ProcessOptions::default()
    };
    let processed = process(&module, &options).unwrap();
    assert!(processed.fork.is_none());
    let alone = interrupt::instrument(&module, &options.interrupt, &[]).unwrap();
    assert_eq!(processed.bytes, alone.bytes);
    assert_eq!(processed.interrupt.loops, 1);
}

/// The offsets in the module's branch hint section.
fn hint_offsets(module: &[u8]) -> Vec<u32> {
    let mut offsets = Vec::new();
    for payload in Parser::new(0).parse_all(module) {
        let Ok(Payload::CustomSection(reader)) = payload else {
            continue;
        };
        let KnownCustom::BranchHints(functions) = reader.as_known() else {
            continue;
        };
        for function in functions {
            for hint in function.unwrap().hints {
                offsets.push(hint.unwrap().func_offset);
            }
        }
    }
    offsets
}

#[test]
fn a_misplaced_hint_is_a_pass_bug() {
    let module = common::module(r#"(module (func (if (i32.const 1) (then))))"#);
    let hint = |offset| wafflify::FunctionHints {
        function: 0,
        hints: vec![wasm_encoder::BranchHint {
            branch_func_offset: offset,
            branch_hint_value: 0,
        }],
    };
    // The body is a local count, `i32.const 1` and then the `if`, at offset 3.
    let options = InterruptOptions::default();
    let moved = interrupt::instrument(&module, &options, &[hint(3)]).unwrap();
    assert_eq!(moved.stats.branch_hints, 1);
    // The entry checkpoint goes before `i32.const 1`, with the countdown as global 0 and the
    // host check as function 0: `global.get 0; i32.const 1; i32.sub; global.set 0; global.get 0;
    // i32.eqz; if; i32.const <interval>; global.set 0; call 0; if; unreachable; end; end`.
    let mut interval = Vec::new();
    wasm_encoder::Encode::encode(&(options.interval as i32), &mut interval);
    let checkpoint = 2 + 2 + 1 + 2 + 2 + 1 + 2 + 1 + interval.len() + 2 + 2 + 4 + 1;
    assert_eq!(hint_offsets(&moved.bytes), [3 + checkpoint as u32]);
    for offset in [1, 2, 4] {
        let error = interrupt::instrument(&module, &options, &[hint(offset)]).unwrap_err();
        assert!(
            error.reason.contains("does not name an if or br_if"),
            "{error}"
        );
    }
    let stray = wafflify::FunctionHints {
        function: 5,
        ..hint(3)
    };
    let error = interrupt::instrument(&module, &options, &[stray]).unwrap_err();
    assert!(error.reason.contains("no body"), "{error}");
}
