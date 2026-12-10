//! The fuzz sweep (S4 §7 G3) through the fork transform: every generated program round-trips on
//! both resume paths, and the levers rotate across cases.

mod oracle;
mod sweep;

use sweep::{Applied, Pass, Sweep};
use wafflify::{TransformError, TransformOptions, transform};

const DEFAULT_CASES: u64 = 1000;

struct Transform;

impl Pass for Transform {
    fn apply(&self, wasm: &[u8], case: u64) -> Result<Applied, String> {
        let levers = oracle::all_levers();
        let levers = levers[(case % levers.len() as u64) as usize];
        match transform(wasm, &TransformOptions { levers }) {
            Ok(output) => Ok(Applied::Output(output.bytes)),
            Err(TransformError::Rejected { rejections, .. }) => Ok(Applied::Rejected(
                rejections
                    .iter()
                    .map(|rejection| rejection.rule.name())
                    .collect(),
            )),
            Err(error) => Err(format!("{levers:?}: {error}")),
        }
    }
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
    assert!(tally.forked > 0, "no case forked: {tally:?}");
}
