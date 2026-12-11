//! `wafflify`: the native driver for the wafflify core.
//!
//! - `wafflify report <in.wasm> --json [--leaf <import-or-function>]` prints admission and the
//!   fork closure for one module and, when the leaf is the `wafflify.suspend` import (the
//!   default), the transform's stats.
//! - `wafflify transform <in.wasm> -o <out.wasm> --json [--no-record-helpers]
//!   [--split-copies-above <bytes>] [--outline-above <bytes>] [--compact-captures-up-to <bytes>]
//!   [--allow-over-cutoff]` runs the
//!   fork continuation transform and prints what it did. It fails, writing nothing, when a body
//!   breaks the optimizing tier's cutoff rules (`cutoffBreaches`), unless `--allow-over-cutoff`
//!   asks for the module anyway, as when measuring thresholds.
//! - `wafflify process <in.wasm> -o <out.wasm> --json [--profile <name>] [--interval <n>]
//!   [--policy <name>]` and the transform's flags runs the whole pipeline a guest goes through:
//!   the fork transform when the module imports `wafflify.suspend`, then interrupt
//!   instrumentation. It applies the transform's cutoff rules to the instrumented module: it
//!   fails when the transform breaks them or when instrumentation pushes a body over the cutoff,
//!   and allows a body that was already over it before instrumentation. `--receipt <out.json>`
//!   also writes the prepared program's receipt (S4 §8.4); it takes the production interval,
//!   policy, levers, split and outline thresholds and compact-capture limit only.
//! - `wafflify abi --json` prints the fork continuation ABI constants.

// `stats_json` is one `json!` literal with more fields than the default limit expands.
#![recursion_limit = "256"]

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::process::ExitCode;
use wafflify::abi::{self, Mode};
use wafflify::interrupt::{self, InterruptOptions, InterruptStats, Policy, Profile};
use wafflify::{
    Analysis, AnalyzeOptions, ClosureRow, MAX_INPUT_BYTES, OPTIMIZING_TIER_MAX_BODY_BYTES,
    ProcessOptions, Processed, TransformOptions, TransformStats,
};

const USAGE: &str = "usage:
  wafflify report <in.wasm> --json [--leaf <module.name | function>]
  wafflify transform <in.wasm> -o <out.wasm> --json [--no-record-helpers]
                     [--split-copies-above <bytes>] [--outline-above <bytes>]
                     [--compact-captures-up-to <bytes>] [--allow-over-cutoff]
  wafflify process <in.wasm> -o <out.wasm> --json [--receipt <out.json>]
    [--profile ordinary|supervised-thread] [--interval <n>] [--policy countdown|entry]
    [--no-record-helpers] [--split-copies-above <bytes>] [--outline-above <bytes>]
    [--compact-captures-up-to <bytes>] [--allow-over-cutoff]
  wafflify abi --json";

struct ReportArgs {
    input: String,
    options: AnalyzeOptions,
}

/// What `transform` and `process` share: the module in and out, the transform's options and
/// the cutoff gate.
struct TransformArgs {
    input: String,
    output: String,
    options: TransformOptions,
    /// Write the module even when a body breaks the cutoff rules.
    allow_over_cutoff: bool,
}

struct ProcessArgs {
    module: TransformArgs,
    interrupt: InterruptOptions,
    receipt: Option<String>,
}

enum Command {
    Report(ReportArgs),
    Transform(TransformArgs),
    Process(ProcessArgs),
    Abi,
}

fn parse_process(rest: &[String]) -> Result<Command, String> {
    let mut interrupt = InterruptOptions::default();
    let mut receipt = None;
    let module = parse_module("process", rest, &mut |flag, value| {
        if flag != "--receipt" {
            return interrupt_flag(&mut interrupt, flag, value);
        }
        receipt = Some(value.ok_or("--receipt needs a path")?.clone());
        Ok(())
    })?;
    if receipt.is_some() && !production(&module.options, &interrupt) {
        return Err(
            "--receipt takes the production interval, policy, levers, split and outline \
                    thresholds and compact-capture limit only"
                .into(),
        );
    }
    Ok(Command::Process(ProcessArgs {
        module,
        interrupt,
        receipt,
    }))
}

/// Whether `process` runs with the production options under its profile: the only options a
/// receipt records.
fn production(transform: &TransformOptions, interrupt: &InterruptOptions) -> bool {
    let production = InterruptOptions {
        profile: interrupt.profile,
        ..InterruptOptions::default()
    };
    *transform == TransformOptions::default() && *interrupt == production
}

/// One of `process`'s interrupt flags, with the argument after it.
fn interrupt_flag(
    options: &mut InterruptOptions,
    flag: &str,
    value: Option<&String>,
) -> Result<(), String> {
    let value = || value.ok_or(format!("{flag} needs a value"));
    match flag {
        "--profile" => {
            let name = value()?;
            options.profile = Profile::from_name(name).ok_or(format!("unknown profile {name}"))?;
        }
        "--policy" => {
            let name = value()?;
            options.policy = Policy::from_name(name).ok_or(format!("unknown policy {name}"))?;
        }
        "--interval" => {
            let interval = value()?;
            options.interval = interval
                .parse()
                .map_err(|_| format!("--interval {interval} is not a number"))?;
        }
        _ => return Err(format!("unknown flag {flag}")),
    }
    Ok(())
}

/// A byte-count flag's value.
fn byte_count(flag: &str, value: Option<&String>) -> Result<u32, String> {
    let bytes = value.ok_or(format!("{flag} needs a byte count"))?;
    bytes
        .parse()
        .map_err(|_| format!("{flag}: {bytes} is not a byte count"))
}

fn parse_transform(rest: &[String]) -> Result<Command, String> {
    let module = parse_module("transform", rest, &mut |flag, _| {
        Err(format!("unknown flag {flag}"))
    })?;
    Ok(Command::Transform(module))
}

/// Takes a flag `transform` doesn't know, with the argument after it.
type OtherFlag<'a> = dyn FnMut(&str, Option<&String>) -> Result<(), String> + 'a;

/// The arguments `transform` and `process` share. `other` takes any other flag, with the
/// argument after it.
fn parse_module(
    command: &str,
    rest: &[String],
    other: &mut OtherFlag,
) -> Result<TransformArgs, String> {
    let mut json = false;
    let mut input = None;
    let mut output = None;
    let mut options = TransformOptions::default();
    let mut allow_over_cutoff = false;
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--json" => json = true,
            "-o" => output = Some(rest.next().ok_or("-o needs a path")?.clone()),
            "--no-record-helpers" => options.levers.record_helpers = false,
            "--allow-over-cutoff" => allow_over_cutoff = true,
            "--split-copies-above" => {
                options.split_copies_above = byte_count("--split-copies-above", rest.next())?;
            }
            "--outline-above" => {
                options.outline_above = byte_count("--outline-above", rest.next())?;
            }
            "--compact-captures-up-to" => {
                options.compact_captures_up_to =
                    byte_count("--compact-captures-up-to", rest.next())?;
            }
            flag if flag.starts_with('-') => other(flag, rest.next())?,
            path if input.is_none() => input = Some(path.to_owned()),
            extra => return Err(format!("unexpected argument {extra}")),
        }
    }
    if !json {
        return Err("only --json output is supported".into());
    }
    Ok(TransformArgs {
        input: input.ok_or(format!("{command} needs an input module"))?,
        output: output.ok_or(format!("{command} needs -o <out.wasm>"))?,
        options,
        allow_over_cutoff,
    })
}

fn parse(args: &[String]) -> Result<Command, String> {
    let (command, rest) = args.split_first().ok_or("missing command")?;
    if command == "transform" {
        return parse_transform(rest);
    }
    if command == "process" {
        return parse_process(rest);
    }
    let mut json = false;
    let mut input = None;
    let mut leaf = None;
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--json" => json = true,
            "--leaf" => leaf = Some(rest.next().ok_or("--leaf needs a value")?.clone()),
            flag if flag.starts_with("--") => return Err(format!("unknown flag {flag}")),
            path if input.is_none() => input = Some(path.to_owned()),
            extra => return Err(format!("unexpected argument {extra}")),
        }
    }
    if !json {
        return Err("only --json output is supported".into());
    }
    match command.as_str() {
        "abi" if input.is_none() && leaf.is_none() => Ok(Command::Abi),
        "abi" => Err("abi takes no arguments besides --json".into()),
        "report" => {
            let input = input.ok_or("report needs an input module")?;
            let options = AnalyzeOptions::input(leaf);
            Ok(Command::Report(ReportArgs { input, options }))
        }
        other => Err(format!("unknown command {other}")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = match parse(&args) {
        Ok(command) => command,
        Err(message) => {
            eprintln!("wafflify: {message}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let output = match command {
        Command::Abi => Ok(abi_json()),
        Command::Report(args) => report(&args),
        Command::Transform(args) => transform(&args),
        Command::Process(args) => process(&args),
    };
    match output {
        Ok(value) => {
            println!("{value:#}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("wafflify: {message}");
            ExitCode::FAILURE
        }
    }
}

fn read_input(path: &str) -> Result<Vec<u8>, String> {
    let length = std::fs::metadata(path)
        .map_err(|error| format!("{path}: {error}"))?
        .len();
    if length > MAX_INPUT_BYTES as u64 {
        return Err(format!(
            "{path}: {length} bytes is over the {MAX_INPUT_BYTES}-byte input limit"
        ));
    }
    std::fs::read(path).map_err(|error| format!("{path}: {error}"))
}

fn report(args: &ReportArgs) -> Result<Value, String> {
    let bytes = read_input(&args.input)?;
    let analysis = wafflify::analyze(&bytes, &args.options)
        .map_err(|error| format!("{}: {error}", args.input))?;
    let mut value = report_json(&args.input, &analysis);
    value["transform"] = report_transform(&bytes, &analysis);
    Ok(value)
}

/// The transform's own stats when the leaf resolves to the `wafflify.suspend` import, which is
/// the only leaf the transform takes, and the module is admitted; its error when it refuses the
/// module.
fn report_transform(bytes: &[u8], analysis: &Analysis) -> Value {
    if !analysis.leaf_is_suspend() || !analysis.rejections.is_empty() {
        return Value::Null;
    }
    let options = TransformOptions::default();
    match wafflify::transform(bytes, &options) {
        Ok(transformed) => stats_json(&transformed.stats, &options),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

fn transform(args: &TransformArgs) -> Result<Value, String> {
    let bytes = read_input(&args.input)?;
    let transformed = wafflify::transform(&bytes, &args.options)
        .map_err(|error| format!("{}: {error}", args.input))?;
    let stats = &transformed.stats;
    let largest = format!(
        "largest rewind body {} bytes, largest normal body {} bytes",
        stats.largest_rewind_body_bytes, stats.largest_normal_body_bytes
    );
    cutoff_gate(args, stats.cutoff_breaches, &largest)?;
    std::fs::write(&args.output, &transformed.bytes)
        .map_err(|error| format!("{}: {error}", args.output))?;
    let mut value = stats_json(stats, &args.options);
    value["input"] = json!(args.input);
    value["output"] = json!(args.output);
    Ok(value)
}

fn process(args: &ProcessArgs) -> Result<Value, String> {
    let module = &args.module;
    let bytes = read_input(&module.input)?;
    let options = ProcessOptions {
        transform: module.options,
        interrupt: args.interrupt,
    };
    let processed = wafflify::process(&bytes, &options)
        .map_err(|error| format!("{}: {error}", module.input))?;
    let largest = format!("largest body {} bytes", processed.largest_body_bytes);
    cutoff_gate(module, processed.cutoff_breaches, &largest)?;
    std::fs::write(&module.output, &processed.bytes)
        .map_err(|error| format!("{}: {error}", module.output))?;
    if let Some(path) = &args.receipt {
        let receipt = receipt_json(&bytes, &processed, args.interrupt.profile);
        std::fs::write(path, receipt.to_string()).map_err(|error| format!("{path}: {error}"))?;
    }
    Ok(json!({
        "input": module.input,
        "output": module.output,
        "inputBytes": bytes.len(),
        "outputBytes": processed.bytes.len(),
        "largestBodyBytes": processed.largest_body_bytes,
        "cutoffBreaches": processed.cutoff_breaches,
        "sizingPasses": processed.sizing_passes,
        "functionsOverTarget": processed.functions_over_target,
        "fork": processed.fork.as_ref().map(|stats| stats_json(stats, &module.options)),
        "interrupt": interrupt_json(&processed.interrupt, &args.interrupt),
    }))
}

/// What a prepared program carries (S4 §8.4): the tool revision that prepared it, its source and
/// output by size and SHA-256, the interrupt profile, the fork profile when the transform ran, and
/// where each output function came from, as `[output, source, count]` runs of function indices.
fn receipt_json(source: &[u8], processed: &Processed, profile: Profile) -> Value {
    let runs: Vec<[u32; 3]> = processed
        .functions
        .runs()
        .iter()
        .map(|run| [run.output, run.source, run.count])
        .collect();
    json!({
        "revision": wafflify::REVISION,
        "source": identity_json(source),
        "output": identity_json(&processed.bytes),
        "profile": profile.name(),
        "fork": processed.fork.as_ref().map(|_| abi::FORK_PROFILE),
        "functions": runs,
    })
}

fn identity_json(bytes: &[u8]) -> Value {
    let digest = Sha256::digest(bytes);
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    json!({ "bytes": bytes.len(), "sha256": hex })
}

fn interrupt_json(stats: &InterruptStats, options: &InterruptOptions) -> Value {
    json!({
        "rewriterRevision": interrupt::REWRITER_REVISION,
        "profile": options.profile.name(),
        "interval": options.interval,
        "policy": options.policy.name(),
        "functions": stats.functions,
        "loops": stats.loops,
        "waits": stats.waits,
        "branchHints": stats.branch_hints,
    })
}

/// Refuses a module with `breaches` bodies that break the optimizing tier's cutoff rules, unless
/// the arguments allow it. `largest` names the largest bodies.
fn cutoff_gate(args: &TransformArgs, breaches: u32, largest: &str) -> Result<(), String> {
    if breaches == 0 || args.allow_over_cutoff {
        return Ok(());
    }
    Err(format!(
        "{}: {breaches} bodies over the {OPTIMIZING_TIER_MAX_BODY_BYTES}-byte optimizing-tier \
         cutoff break its rules ({largest}); --allow-over-cutoff writes the module anyway",
        args.input,
    ))
}

fn stats_json(stats: &TransformStats, options: &TransformOptions) -> Value {
    json!({
        "levers": {
            "recordHelpers": options.levers.record_helpers,
        },
        "splitCopiesAbove": options.split_copies_above,
        "outlineAbove": options.outline_above,
        "compactCapturesUpTo": options.compact_captures_up_to,
        "inputBytes": stats.input_bytes,
        "outputBytes": stats.output_bytes,
        "inputCodeBytes": stats.input_code_bytes,
        "outputCodeBytes": stats.output_code_bytes,
        "closureFunctions": stats.closure_functions,
        "transformedFunctions": stats.transformed_functions,
        "compactFunctions": stats.compact_functions,
        "allLiveFunctions": stats.all_live_functions,
        "sites": stats.sites,
        "indirectSites": stats.indirect_sites,
        "checks": stats.checks,
        "layouts": stats.layouts,
        "originalBodyBytes": stats.original_body_bytes,
        "transformedBodyBytes": stats.transformed_body_bytes,
        "copyBytes": stats.copy_bytes,
        "copyBodyBytes": stats.copy_body_bytes,
        "copyBase": stats.copy_base,
        "copyCount": stats.copy_count,
        "copyTable": stats.copy_table,
        "layoutHelperBytes": stats.layout_helper_bytes,
        "recordHelperBytes": stats.record_helper_bytes,
        "runtimeBytes": stats.runtime_bytes,
        "maxRecordBytes": stats.max_record_bytes,
        "globalsImageBytes": stats.globals_image_bytes,
        "branchHints": stats.branch_hints,
        "branchHintBytes": stats.branch_hint_bytes,
        "splitCopies": stats.split_copies,
        "resumeBase": stats.resume_base,
        "resumeBytes": stats.resume_bytes,
        "outlinedFunctions": stats.outlined_functions,
        "outlinedBytes": stats.outlined_bytes,
        "normalOutlinedFunctions": stats.normal_outlined_functions,
        "normalOutlinedBytes": stats.normal_outlined_bytes,
        "largestRewindBodyBytes": stats.largest_rewind_body_bytes,
        "rewindBodiesOverCutoff": stats.rewind_bodies_over_cutoff,
        "largestNormalBodyBytes": stats.largest_normal_body_bytes,
        "normalBodiesOverCutoff": stats.normal_bodies_over_cutoff,
        "inputBodiesOverCutoff": stats.input_bodies_over_cutoff,
        "cutoffBreaches": stats.cutoff_breaches,
        "wideBodiesOverCutoff": stats.wide_bodies_over_cutoff,
    })
}

fn closure_row(row: &ClosureRow) -> Value {
    json!({
        "functions": row.functions,
        "sites": {
            "direct": row.sites.direct,
            "indirect": row.sites.indirect,
            "total": row.sites.direct + row.sites.indirect,
            "left_alone": row.sites.left_alone,
        },
    })
}

fn report_json(input: &str, analysis: &Analysis) -> Value {
    let rejections: Vec<Value> = analysis
        .rejections
        .iter()
        .map(|rejection| {
            json!({
                "rule": rejection.rule.name(),
                "detail": rejection.detail,
                "function": rejection.function,
                "function_name": rejection.function_name,
                "offset": rejection.offset,
            })
        })
        .collect();
    let liveness = &analysis.liveness;
    json!({
        "input": input,
        "module_bytes": analysis.module_bytes,
        "code_section_bytes": analysis.code_section_bytes,
        "functions": { "imported": analysis.imported_functions, "defined": analysis.defined_functions },
        "leaf": analysis.leaf.as_ref().map(|leaf| json!({ "function": leaf.function, "name": leaf.name })),
        "admitted": analysis.rejections.is_empty(),
        "rejections": rejections,
        "dropped_rejections": analysis.dropped_rejections,
        "closure": {
            "asyncify": closure_row(&analysis.asyncify),
            "type_index": closure_row(&analysis.type_index),
            "canonical": closure_row(&analysis.canonical),
        },
        "liveness": {
            "all_live_functions": liveness.all_live_functions,
            "solver": { "work": liveness.solve_work, "peak_words": liveness.solve_peak_words },
        },
    })
}

fn abi_json() -> Value {
    let modes: serde_json::Map<String, Value> = Mode::ALL
        .iter()
        .map(|mode| (mode.name().to_owned(), json!(mode.value())))
        .collect();
    json!({
        "abi_revision": abi::ABI_REVISION,
        "fork_profile": abi::FORK_PROFILE,
        "imports": {
            "intrinsic_module": abi::INTRINSIC_MODULE,
            "suspend": abi::SUSPEND_IMPORT,
            "host_module": abi::HOST_MODULE,
            "fork_reserve": abi::FORK_RESERVE_IMPORT,
            "fork_resume": abi::FORK_RESUME_IMPORT,
        },
        "exports": {
            "root": abi::ROOT_EXPORT,
            "state": abi::STATE_EXPORT,
            "arena": abi::ARENA_EXPORT,
            "rewind": abi::REWIND_EXPORT,
            "abi_global": abi::ABI_GLOBAL_EXPORT,
        },
        "modes": modes,
        "arena_magic": abi::ARENA_MAGIC,
        "header": {
            "magic": abi::header::MAGIC,
            "abi_revision": abi::header::ABI_REVISION,
            "generation": abi::header::GENERATION,
            "first_chunk_base": abi::header::FIRST_CHUNK_BASE,
            "first_chunk_capacity": abi::header::FIRST_CHUNK_CAPACITY,
            "top": abi::header::TOP,
            "top_chunk_base": abi::header::TOP_CHUNK_BASE,
            "spare_head": abi::header::SPARE_HEAD,
            "bytes": abi::header::BYTES,
        },
        "chunk": {
            "previous_base": abi::chunk::PREVIOUS_BASE,
            "previous_top": abi::chunk::PREVIOUS_TOP,
            "capacity": abi::chunk::CAPACITY,
            "next_spare": abi::chunk::NEXT_SPARE,
            "bytes": abi::chunk::BYTES,
        },
        "record": {
            "trailer_bytes": abi::record::TRAILER_BYTES,
            "globals_image_marker": abi::record::GLOBALS_IMAGE_MARKER,
        },
        "static_arena": { "bytes": abi::STATIC_ARENA_BYTES, "align": abi::STATIC_ARENA_ALIGN },
    })
}
