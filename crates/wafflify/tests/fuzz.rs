//! The fuzz sweep (S4 §7 G3) through the fork transform: every generated program round-trips on
//! both resume paths, and the option sets (levers, whole and split copies) rotate across cases.

mod oracle;
mod sweep;

use sweep::{Applied, Pass, Sweep};
use wafflify::{TransformError, TransformOptions, transform};

const DEFAULT_CASES: u64 = 1000;

struct Transform;

impl Pass for Transform {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String> {
        let options = options(case);
        match transform(wasm, &options) {
            Ok(output) => Ok(Applied::Output(output.bytes)),
            Err(TransformError::Rejected { rejections, .. }) => Ok(Applied::Rejected(
                rejections
                    .iter()
                    .map(|rejection| rejection.rule.name())
                    .collect(),
            )),
            Err(error) => Err(format!("{options:?}: {error}")),
        }
    }

    fn fuel_retries_allowed(&self, case: u64) -> u32 {
        oracle::fuel_retries_allowed(&options(case))
    }
}

/// The option set case `case` runs under: the sets rotate across cases.
fn options(case: u64) -> TransformOptions {
    let options = oracle::all_options();
    options[(case % options.len() as u64) as usize]
}

#[test]
fn generated_programs_round_trip() {
    let sweep = Sweep::from_env(DEFAULT_CASES);
    let tally = sweep::run(&Transform, sweep);
    eprintln!(
        "fuzz sweep: {} cases from seed {:#x}: {tally:?}",
        sweep.cases, sweep.seed
    );
    assert!(
        tally.mismatches.is_empty(),
        "mismatches: {:?}",
        tally.mismatches
    );
    assert!(
        tally.too_slow.is_empty(),
        "cases that needed more fuel retries than their option set allows: {:?}",
        tally.too_slow
    );
    assert!(tally.forked > 0, "no case forked: {tally:?}");
}
