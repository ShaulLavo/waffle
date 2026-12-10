//! `wafflify`: the native driver for the wafflify core.
//!
//! - `wafflify report <in.wasm> --json [--leaf <import-or-function>] [--hot <function>]` prints
//!   admission, the fork closure and the projected cost of the transform for one module.
//! - `wafflify transform <in.wasm> -o <out.wasm> --json [--no-layout-helpers]
//!   [--record-helpers] [--union-saves]` runs the fork continuation transform and prints what it
//!   did.
//! - `wafflify abi --json` prints the fork continuation ABI constants.

use serde_json::{Value, json};
use std::process::ExitCode;
use wafflify::abi::{self, Mode};
use wafflify::project::Projection;
use wafflify::shape::{Distribution, LoopRows, Normalization};
use wafflify::{
    Analysis, AnalyzeOptions, ClosureRow, HotFunction, MAX_INPUT_BYTES, TransformOptions,
};

const USAGE: &str = "usage:
  wafflify report <in.wasm> --json [--leaf <module.name | function>] [--hot <function>]
  wafflify transform <in.wasm> -o <out.wasm> --json [--no-layout-helpers] [--record-helpers] [--union-saves]
  wafflify abi --json";

/// How the saved sets are computed, printed with them so the numbers aren't read as exact.
const SAVED_SET_APPROXIMATION: &str = "U(F) is the union, over a function's sites, of the locals \
     live after the site, from backward liveness over the function's control-flow graph. Parameters \
     count as locals. A call inside a try_table gets an edge to every enclosing catch target, not \
     only the handlers its exception could reach. A function past the solver's limits counts every \
     local as live. U(F) also holds the pass's $idx local when the function has an indirect \
     site, and the spill locals live across a site: values beneath a site and outer values of the \
     constructs with a site around it, coalesced by type. Bytes are 4 per i32 and f32, 8 per i64 \
     and f64 and 16 per v128.";

struct ReportArgs {
    input: String,
    options: AnalyzeOptions,
}

struct TransformArgs {
    input: String,
    output: String,
    options: TransformOptions,
}

enum Command {
    Report(ReportArgs),
    Transform(TransformArgs),
    Abi,
}

fn parse_transform(rest: &[String]) -> Result<Command, String> {
    let mut json = false;
    let mut input = None;
    let mut output = None;
    let mut options = TransformOptions::default();
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--json" => json = true,
            "-o" => output = Some(rest.next().ok_or("-o needs a path")?.clone()),
            "--no-layout-helpers" => options.levers.layout_helpers = false,
            "--record-helpers" => options.levers.record_helpers = true,
            "--union-saves" => options.levers.site_saves = false,
            flag if flag.starts_with('-') => return Err(format!("unknown flag {flag}")),
            path if input.is_none() => input = Some(path.to_owned()),
            extra => return Err(format!("unexpected argument {extra}")),
        }
    }
    if !json {
        return Err("only --json output is supported".into());
    }
    Ok(Command::Transform(TransformArgs {
        input: input.ok_or("transform needs an input module")?,
        output: output.ok_or("transform needs -o <out.wasm>")?,
        options,
    }))
}

fn parse(args: &[String]) -> Result<Command, String> {
    let (command, rest) = args.split_first().ok_or("missing command")?;
    if command == "transform" {
        return parse_transform(rest);
    }
    let mut json = false;
    let mut input = None;
    let mut leaf = None;
    let mut hot = None;
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--json" => json = true,
            "--leaf" => leaf = Some(rest.next().ok_or("--leaf needs a value")?.clone()),
            "--hot" => hot = Some(rest.next().ok_or("--hot needs a value")?.clone()),
            flag if flag.starts_with("--") => return Err(format!("unknown flag {flag}")),
            path if input.is_none() => input = Some(path.to_owned()),
            extra => return Err(format!("unexpected argument {extra}")),
        }
    }
    if !json {
        return Err("only --json output is supported".into());
    }
    match command.as_str() {
        "abi" if input.is_none() && leaf.is_none() && hot.is_none() => Ok(Command::Abi),
        "abi" => Err("abi takes no arguments besides --json".into()),
        "report" => {
            let input = input.ok_or("report needs an input module")?;
            let options = AnalyzeOptions::input(leaf, hot);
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
    Ok(report_json(&args.input, &analysis))
}

fn transform(args: &TransformArgs) -> Result<Value, String> {
    let bytes = read_input(&args.input)?;
    let transformed = wafflify::transform(&bytes, &args.options)
        .map_err(|error| format!("{}: {error}", args.input))?;
    std::fs::write(&args.output, &transformed.bytes)
        .map_err(|error| format!("{}: {error}", args.output))?;
    let stats = &transformed.stats;
    let levers = &args.options.levers;
    Ok(json!({
        "input": args.input,
        "output": args.output,
        "levers": {
            "layoutHelpers": levers.layout_helpers,
            "recordHelpers": levers.record_helpers,
            "siteSaves": levers.site_saves,
        },
        "inputBytes": stats.input_bytes,
        "outputBytes": stats.output_bytes,
        "inputCodeBytes": stats.input_code_bytes,
        "outputCodeBytes": stats.output_code_bytes,
        "closureFunctions": stats.closure_functions,
        "transformedFunctions": stats.transformed_functions,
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
    }))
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

fn normalization_json(counts: &Normalization) -> Value {
    json!({
        "values_beneath_sites": { "sites": counts.beneath_sites, "values": counts.beneath_values },
        "outer_values_of_constructs_with_sites": { "constructs": counts.outer_constructs, "values": counts.outer_values },
        "params_of_constructs_with_sites": { "constructs": counts.param_constructs, "values": counts.param_values },
        "catch_payloads_with_sites": { "landings": counts.payload_landings, "values": counts.payload_values },
        "results_of_sites_with_values_beneath": { "sites": counts.result_sites, "values": counts.result_values },
        "routed_ifs": counts.routed_ifs,
    })
}

fn percent(part: u64, whole: usize) -> Value {
    if whole == 0 {
        return Value::Null;
    }
    let tenths_of_basis_points = part * 100_000 / whole as u64;
    json!(tenths_of_basis_points as f64 / 1000.0)
}

fn projection_json(projection: &Projection, analysis: &Analysis) -> Value {
    let total = projection.total();
    json!({
        "model": "upper bound on encoded instruction templates, push and pop inlined per function; see crates/wafflify/src/project.rs",
        "items": {
            "post_call_checks": projection.post_call_checks,
            "split_calls": projection.split_calls,
            "capture_epilogues": projection.capture_epilogues,
            "entry_restores": projection.entry_restores,
            "routing_checks": projection.routing_checks,
            "route_blocks": projection.route_blocks,
            "if_trampolines": projection.if_trampolines,
            "normalization_spills": projection.normalization_spills,
            "catch_guards": projection.catch_guards,
            "locals": projection.locals,
            "body_size_prefixes": projection.body_size_prefixes,
            "block_types": projection.block_types,
            "module": projection.module,
        },
        "total_bytes": total,
        "percent_of_module": percent(total, analysis.module_bytes),
        "percent_of_code_section": percent(total, analysis.code_section_bytes),
    })
}

fn distribution(rows: &Distribution) -> Value {
    json!({ "min": rows.min, "median": rows.median, "max": rows.max })
}

fn loop_json(rows: &LoopRows) -> Value {
    json!({
        "offset": rows.offset,
        "sites": rows.sites,
        "code_between_loop_and_case_chain": rows.dispatch_checks > 1,
        "checks_per_iteration": {
            "before_dispatch": rows.dispatch_checks,
            "to_site": distribution(&rows.to_site),
            "to_site_unmerged": distribution(&rows.to_site_unmerged),
        },
    })
}

fn hot_json(hot: &HotFunction) -> Value {
    json!({
        "function": hot.function,
        "name": hot.name,
        "selected_by": if hot.selected_by_name { "name" } else { "largest" },
        "body_bytes": hot.body_bytes,
        "sites": hot.sites,
        "saved_bytes": hot.saved_bytes,
        "routing_checks": hot.checks,
        "max_block_depth_before": hot.max_depth_before,
        "max_block_depth_after": hot.max_depth_after,
        "hottest_loop": hot.hottest_loop.as_ref().map(loop_json),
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
    let saved = &analysis.saved;
    let routing = &analysis.routing;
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
        "normalization": normalization_json(&analysis.normalization),
        "saved_sets": {
            "approximation": SAVED_SET_APPROXIMATION,
            "total_bytes": saved.total_bytes,
            "total_locals": saved.total_locals,
            "median_bytes": saved.median_bytes,
            "p90_bytes": saved.p90_bytes,
            "max_bytes": saved.max_bytes,
            "max_function": saved.max_function,
            "all_live_functions": saved.all_live_functions,
            "solver": { "work": saved.solve_work, "peak_words": saved.solve_peak_words },
        },
        "routing": {
            "checks": routing.checks,
            "unmerged_checks": routing.unmerged_checks,
            "nested_targets": routing.nested_targets,
            "routed_ifs": routing.routed_ifs,
            "routed_if_arms": routing.routed_if_arms,
            "catch_landings": routing.catch_landings,
        },
        "max_block_depth_after": { "depth": analysis.max_depth_after, "function": analysis.max_depth_function },
        "projection": projection_json(&analysis.projection, analysis),
        "hot": analysis.hot.as_ref().map(hot_json),
    })
}

fn abi_json() -> Value {
    let modes: serde_json::Map<String, Value> = Mode::ALL
        .iter()
        .map(|mode| (mode.name().to_owned(), json!(mode.value())))
        .collect();
    json!({
        "abi_revision": abi::ABI_REVISION,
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
