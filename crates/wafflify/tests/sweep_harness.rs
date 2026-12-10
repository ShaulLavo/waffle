//! The fuzz sweep's generator and comparison loop, driven by stand-in passes.
//!
//! Forking inside generated code needs the transform, so these passes leave the generated
//! code's sites on the host's `suspend`. They check that the sweep prepares runnable programs,
//! compares a faithful pass's output with the reference on both resume paths, reports a pass
//! that changes behavior, and counts rejections by rule. One of them captures for real at the
//! harness's `entry`, so captures, rewinds and mirrored chunk growth run on every case.

mod oracle;
mod sweep;

use sweep::fork_at_entry::ForkAtEntry;
use sweep::{Applied, Pass, Sweep};
use wafflify::abi;
use wasm_encoder::reencode::{Error, Reencode, RoundtripReencoder};
use wasm_encoder::{
    CodeSection, ExportKind, ExportSection, Function, FunctionSection, Instruction, RawSection,
    TypeSection,
};
use wasmparser::{Parser, Payload};

const CASES: u64 = 200;

/// Adds the ABI exports to a module without changing its code: `__wafflify_state` is always
/// NORMAL, so the oracle never sees a capture. With `suspend_returns`, calls to the intrinsic
/// go to a function that calls it and returns that value instead.
struct AbiOnly {
    suspend_returns: Option<i32>,
}

/// Points calls to the intrinsic at `to`.
struct Redirect {
    to: Option<u32>,
}

impl Reencode for Redirect {
    type Error = std::convert::Infallible;

    fn function_index(&mut self, function: u32) -> Result<u32, Error<Self::Error>> {
        Ok(match self.to {
            Some(to) if function == sweep::SUSPEND => to,
            _ => function,
        })
    }
}

fn counts(wasm: &[u8]) -> (u32, u32) {
    let (mut types, mut functions) = (0, 0);
    for payload in Parser::new(0).parse_all(wasm) {
        match payload.expect("prepared module parses") {
            Payload::TypeSection(reader) => {
                for group in reader {
                    types += group.expect("type").types().len() as u32;
                }
            }
            Payload::ImportSection(reader) => {
                functions += reader
                    .into_imports()
                    .filter(|import| {
                        matches!(
                            import.as_ref().map(|import| import.ty),
                            Ok(wasmparser::TypeRef::Func(_))
                        )
                    })
                    .count() as u32
            }
            Payload::FunctionSection(reader) => functions += reader.count(),
            _ => {}
        }
    }
    (types, functions)
}

/// A stand-in for the intrinsic that still calls it, so the host sees every call, and returns
/// `value` instead of the host's answer.
fn answers(value: i32) -> Function {
    let mut function = Function::new([]);
    for instruction in [
        Instruction::LocalGet(0),
        Instruction::LocalGet(1),
        Instruction::Call(sweep::SUSPEND),
        Instruction::Drop,
        Instruction::I32Const(value),
        Instruction::End,
    ] {
        function.instruction(&instruction);
    }
    function
}

impl AbiOnly {
    /// Generated functions with their signatures: `state`, `arena`, `rewind`, then the
    /// stand-in for the intrinsic.
    fn added(
        &self,
    ) -> Vec<(
        &'static [wasm_encoder::ValType],
        &'static [wasm_encoder::ValType],
        Function,
    )> {
        use wasm_encoder::ValType::I32;
        let constant = |value: i32| {
            let mut function = Function::new([]);
            function.instruction(&Instruction::I32Const(value));
            function.instruction(&Instruction::End);
            function
        };
        let mut trap = Function::new([]);
        trap.instruction(&Instruction::Unreachable);
        trap.instruction(&Instruction::End);
        let mut added: Vec<(&[_], &[_], Function)> = vec![
            (&[], &[I32], constant(abi::Mode::Normal.value() as i32)),
            (&[], &[I32], constant(0)),
            (&[I32], &[], trap),
        ];
        if let Some(value) = self.suspend_returns {
            added.push((&[I32, I32], &[I32], answers(value)));
        }
        added
    }

    fn rewrite(&self, wasm: &[u8]) -> Vec<u8> {
        let (types, functions) = counts(wasm);
        let added = self.added();
        let mut redirect = Redirect {
            to: self.suspend_returns.map(|_| functions + 3),
        };
        let mut out = wasm_encoder::Module::new();
        let mut code: Option<CodeSection> = None;
        for payload in Parser::new(0).parse_all(wasm) {
            let payload = payload.expect("prepared module parses");
            match payload {
                Payload::TypeSection(reader) => {
                    let mut section = TypeSection::new();
                    RoundtripReencoder
                        .parse_type_section(&mut section, reader)
                        .expect("types");
                    for (params, results, _) in &added {
                        section
                            .ty()
                            .function(params.iter().copied(), results.iter().copied());
                    }
                    out.section(&section);
                }
                Payload::FunctionSection(reader) => {
                    let mut section = FunctionSection::new();
                    RoundtripReencoder
                        .parse_function_section(&mut section, reader)
                        .expect("functions");
                    for offset in 0..added.len() as u32 {
                        section.function(types + offset);
                    }
                    out.section(&section);
                }
                Payload::ExportSection(reader) => {
                    let mut section = ExportSection::new();
                    RoundtripReencoder
                        .parse_export_section(&mut section, reader)
                        .expect("exports");
                    let names = [abi::STATE_EXPORT, abi::ARENA_EXPORT, abi::REWIND_EXPORT];
                    for (offset, name) in names.into_iter().enumerate() {
                        section.export(name, ExportKind::Func, functions + offset as u32);
                    }
                    out.section(&section);
                }
                Payload::CodeSectionStart { .. } => code = Some(CodeSection::new()),
                Payload::CodeSectionEntry(body) => {
                    let section = code.as_mut().expect("code section");
                    redirect.parse_function_body(section, body).expect("body");
                }
                other => {
                    if let Some(mut section) = code.take() {
                        for (_, _, body) in &added {
                            section.function(body);
                        }
                        out.section(&section);
                    }
                    if let Some((id, range)) = other.as_section() {
                        let data = &wasm[range.start as usize..range.end as usize];
                        out.section(&RawSection { id, data });
                    }
                }
            }
        }
        out.finish()
    }
}

impl Pass for AbiOnly {
    fn apply(&self, wasm: &[u8], _case: u64) -> Result<Applied, String> {
        Ok(Applied::Output(self.rewrite(wasm)))
    }

    fn suspends(&self) -> oracle::Suspends {
        oracle::Suspends::HostAnswered
    }
}

struct RejectAll;

impl Pass for RejectAll {
    fn apply(&self, _wasm: &[u8], _case: u64) -> Result<Applied, String> {
        Ok(Applied::Rejected(vec!["unroutable"]))
    }
}

fn sweep() -> Sweep {
    Sweep::from_env(CASES)
}

/// The sweep's variables take a decimal or `0x` hexadecimal number, and refuse anything else
/// instead of running with the defaults.
#[test]
fn sweep_variables_take_decimal_or_hex() {
    let vars = |cases: Option<&str>, seed: Option<&str>| {
        Sweep::from_vars(7, |name| match name {
            sweep::CASES_VAR => cases.map(String::from),
            sweep::SEED_VAR => seed.map(String::from),
            _ => None,
        })
    };
    let unset = vars(None, None).expect("defaults");
    assert_eq!((unset.cases, unset.seed), (7, sweep::DEFAULT_SEED));
    let set = vars(Some("40000"), Some("0xbeef")).expect("hex seed");
    assert_eq!((set.cases, set.seed), (40000, 0xbeef));
    assert_eq!(vars(None, Some("0XBEEF")).expect("upper case").seed, 0xbeef);
    assert_eq!(vars(None, Some("12345")).expect("decimal").seed, 12345);
    for bad in ["beef", "0x", "12a", "", "-1"] {
        let error = vars(None, Some(bad)).expect_err(bad);
        assert!(error.contains(sweep::SEED_VAR), "{error}");
    }
    let error = vars(Some("lots"), None).expect_err("cases");
    assert!(error.contains(sweep::CASES_VAR), "{error}");
}

#[test]
fn a_faithful_pass_matches_every_case() {
    let tally = sweep::run(
        &AbiOnly {
            suspend_returns: None,
        },
        sweep(),
    );
    assert!(
        tally.mismatches.is_empty(),
        "{:?}",
        tally.mismatches.first()
    );
    // Every prepared case ran: none was rejected, and a reference that couldn't finish was
    // compared by prefix.
    assert!(tally.compared > 0, "{tally:?}");
    assert!(tally.prefix > 0, "{tally:?}");
    assert_eq!(tally.compared + tally.prefix, tally.prepared, "{tally:?}");
    assert_eq!(tally.forked, 0);
    assert!(tally.local_logs > 0, "{tally:?}");
    assert!(tally.wrote_memory > 0, "{tally:?}");
}

/// A stand-in that captures for real at `entry`, before and after the root's first run: every
/// case round-trips on both resume paths, and over the smallest arena the captures grow
/// chunks, which the oracle mirrors in the reference.
#[test]
fn a_pass_that_forks_at_entry_matches_every_case() {
    let tally = sweep::run(&ForkAtEntry, sweep());
    assert!(
        tally.mismatches.is_empty(),
        "{:?}",
        tally.mismatches.first()
    );
    assert_eq!(tally.compared + tally.prefix, tally.prepared, "{tally:?}");
    assert_eq!(tally.forked, tally.compared, "{tally:?}");
    // A root that traps in its first run ends the case after one capture; others capture again
    // after the root has run.
    assert!(tally.forks > tally.compared, "{tally:?}");
    assert!(tally.mirrored > 0, "{tally:?}");
}

/// The intrinsic's resume value is 1. A pass that makes it 0 changes what the programs log,
/// though every call still reaches the host.
#[test]
fn a_pass_that_changes_behavior_is_reported() {
    let tally = sweep::run(
        &AbiOnly {
            suspend_returns: Some(0),
        },
        sweep(),
    );
    assert!(!tally.mismatches.is_empty(), "{tally:?}");
    for (case, mismatch) in &tally.mismatches {
        assert_eq!(mismatch.resume, oracle::Resume::SameInstance, "case {case}");
        assert!(
            mismatch.actual.logs.iter().any(|log| log == "i32 0"),
            "case {case}"
        );
    }
}

#[test]
fn rejections_are_counted_by_rule() {
    let tally = sweep::run(&RejectAll, sweep());
    // The generator config leaves nearly every case usable.
    assert!(tally.prepared * 10 >= sweep().cases * 9, "{tally:?}");
    assert_eq!(tally.rejected, tally.prepared);
    assert_eq!(tally.rules.get("unroutable"), Some(&tally.prepared));
    assert_eq!(tally.compared + tally.prefix, 0);
}
