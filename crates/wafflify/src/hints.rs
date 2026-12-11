//! Branch hints (`metadata.code.branch_hint`) as a list: the fork transform produces one, and
//! the interrupt pass moves it to the offsets its splices give each hinted instruction.

use alloc::vec::Vec;
use wasm_encoder::{BranchHint, BranchHints, Encode};

/// The custom section that carries branch hints.
pub const BRANCH_HINT_SECTION: &str = "metadata.code.branch_hint";

/// The branch-hint value for a branch that is not taken.
pub const NOT_TAKEN: u32 = 0;

/// One function's hints, by function index. Offsets count from the start of the function's
/// body, its local declarations included, and increase.
#[derive(Clone, Debug)]
pub struct FunctionHints {
    pub function: u32,
    pub hints: Vec<BranchHint>,
}

/// The section for `list`, whose functions are in increasing index order.
pub fn section(list: &[FunctionHints]) -> BranchHints {
    let mut section = BranchHints::new();
    for function in list {
        section.function_hints(function.function, function.hints.iter().copied());
    }
    section
}

/// How many hints `list` holds.
pub fn count(list: &[FunctionHints]) -> u32 {
    list.iter()
        .map(|function| function.hints.len() as u32)
        .sum()
}

/// The encoded size of the section, or zero when there is no hint.
pub fn encoded_len(list: &[FunctionHints]) -> usize {
    if list.is_empty() {
        return 0;
    }
    let mut sink = Vec::new();
    section(list).encode(&mut sink);
    sink.len()
}
