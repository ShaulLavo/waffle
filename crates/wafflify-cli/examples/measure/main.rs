//! Native producer for tools/wafflify-measure.ts. No benchmark code in the guest pipeline.
mod loops;

use serde_json::json;
use std::fs;
use std::time::Instant;
use wafflify::{
    OPTIMIZING_TIER_MAX_BODY_BYTES, ProcessOptions, TransformStats, fork_transform, instrument,
};
use wasmparser::{Parser, Payload, TypeRef};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Bodies {
    imports: u32,
    sizes: Vec<usize>,
}

fn bodies(bytes: &[u8]) -> Result<Bodies> {
    let mut result = Bodies::default();
    for payload in Parser::new(0).parse_all(bytes) {
        match payload? {
            Payload::ImportSection(imports) => {
                let entries = imports
                    .into_imports()
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                result.imports = entries
                    .iter()
                    .filter(|i| matches!(i.ty, TypeRef::Func(_)))
                    .count() as u32;
            }
            Payload::CodeSectionEntry(body) => result.sizes.push(body.as_bytes().len()),
            _ => {}
        }
    }
    Ok(result)
}

// Instrumentation changes import counts and byte lengths but preserves defined body order.
// Layout helpers between copies and resumes and trailing normal regions are not rewind bodies.
fn rewind(index: u32, stats: &TransformStats) -> bool {
    (stats.copy_base..stats.copy_base + stats.copy_count).contains(&index)
        || (stats.resume_base..stats.resume_base + stats.split_copies + stats.outlined_functions)
            .contains(&index)
}

fn rewind_sizes(output: &Bodies, before: u32, stats: &TransformStats) -> (usize, usize) {
    let mut largest = 0;
    let mut breaches = 0;
    for (slot, &bytes) in output.sizes.iter().enumerate() {
        if !rewind(before + slot as u32, stats) {
            continue;
        }
        largest = largest.max(bytes);
        breaches += usize::from(bytes > OPTIMIZING_TIER_MAX_BODY_BYTES as usize);
    }
    (largest, breaches)
}

fn main() -> Result<()> {
    let [input, plain, candidate, raw]: [String; 4] = std::env::args()
        .skip(1)
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| "expected input.wasm plain.wasm transformed.wasm fork.wasm")?;
    let bytes = fs::read(input)?;
    let options = ProcessOptions::default();
    let started = Instant::now();
    let fork = fork_transform(&bytes, &options).map_err(|error| error.to_string())?;
    let transform_ms = started.elapsed().as_secs_f64() * 1000.;
    let output = instrument(&fork.bytes, &options.interrupt, &fork.hints)
        .map_err(|error| error.to_string())?;
    let plain_bytes = instrument(&bytes, &options.interrupt, &[])
        .map_err(|error| error.to_string())?
        .bytes;
    let before = bodies(&fork.bytes)?;
    let after = bodies(&output.bytes)?;
    let stats = &fork.stats;
    let (largest, breaches) = rewind_sizes(&after, before.imports, stats);
    let hot = loops::hot_functions(&bytes, &fork, before.imports)?;
    fs::write(plain, &plain_bytes)?;
    fs::write(candidate, &output.bytes)?;
    fs::write(raw, &fork.bytes)?;
    println!(
        "{}",
        json!({
            "revision": wafflify::REVISION, "transformMs": transform_ms,
            "plainFunctions": bodies(&plain_bytes)?.sizes.len(), "transformedFunctions": after.sizes.len(),
            "cutoffBytes": OPTIMIZING_TIER_MAX_BODY_BYTES,
            "largestRewindBytes": largest, "breaches": breaches,
            "beforeInterrupts": { "largestRewindBytes": stats.largest_rewind_body_bytes, "breaches": stats.rewind_bodies_over_cutoff },
            "hot": hot,
        })
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cutoff_is_inclusive_and_excludes_normal_regions_and_layout_helpers() {
        let stats = TransformStats {
            copy_base: 3,
            copy_count: 1,
            resume_base: 5,
            split_copies: 1,
            outlined_functions: 1,
            normal_outlined_functions: 1,
            ..Default::default()
        };
        let output = Bodies {
            imports: 4,
            sizes: vec![150_000, 100_000, 125_000, 100_001, 110_000, 120_000],
        };
        assert_eq!(rewind_sizes(&output, 2, &stats), (110_000, 2));
    }
}
