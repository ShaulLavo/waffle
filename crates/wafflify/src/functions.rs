//! Where each output function came from (S4 §8.4): the index map a symbol sidecar binds through.
//!
//! The fork transform drops the `wafflify.suspend` import, appends generated functions and a
//! rewind copy of each closure function; the interrupt pass appends imports before every defined
//! function. A frame's function index in the output therefore says nothing about the source
//! without this map. It covers the source's defined functions and their rewind copies, by
//! absolute function index on both sides. Imports and generated functions have no entry.

use alloc::vec::Vec;

/// `count` consecutive output functions, starting at `output`, that come from consecutive source
/// functions starting at `source`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Run {
    pub output: u32,
    pub source: u32,
    pub count: u32,
}

/// Runs sorted by output index, never overlapping, with adjacent runs merged.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FunctionMap {
    runs: Vec<Run>,
}

impl FunctionMap {
    /// A module whose `count` defined functions, after `imported` imports, keep their order and
    /// move by `added` indices.
    pub fn shifted(imported: u32, count: u32, added: u32) -> FunctionMap {
        let mut map = FunctionMap::default();
        map.push_run(Run {
            output: imported + added,
            source: imported,
            count,
        });
        map
    }

    pub fn runs(&self) -> &[Run] {
        &self.runs
    }

    /// Records that output function `output` comes from source function `source`. Calls come in
    /// increasing output order.
    pub fn push(&mut self, output: u32, source: u32) {
        self.push_run(Run {
            output,
            source,
            count: 1,
        });
    }

    fn push_run(&mut self, run: Run) {
        if run.count == 0 {
            return;
        }
        if let Some(last) = self.runs.last_mut() {
            debug_assert!(last.output + last.count <= run.output);
            if last.output + last.count == run.output && last.source + last.count == run.source {
                last.count += run.count;
                return;
            }
        }
        self.runs.push(run);
    }

    /// The source function of output function `output`.
    pub fn source(&self, output: u32) -> Option<u32> {
        let after = self.runs.partition_point(|run| run.output <= output);
        let run = self.runs[..after].last()?;
        let offset = output - run.output;
        (offset < run.count).then(|| run.source + offset)
    }

    /// This map applied after `earlier`: `self` maps a later pass's output to its input, which is
    /// `earlier`'s output. Output functions `earlier` has no source for have none here either.
    pub fn after(&self, earlier: &FunctionMap) -> FunctionMap {
        let mut map = FunctionMap::default();
        for run in &self.runs {
            for (offset, source) in earlier.sources(run.source, run.count) {
                map.push(run.output + offset, source);
            }
        }
        map
    }

    /// Source functions of `count` consecutive output functions from `first`, by offset.
    fn sources(&self, first: u32, count: u32) -> impl Iterator<Item = (u32, u32)> + '_ {
        let end = first + count;
        let from = self
            .runs
            .partition_point(|run| run.output + run.count <= first);
        self.runs[from..]
            .iter()
            .take_while(move |run| run.output < end)
            .flat_map(move |run| {
                let low = run.output.max(first);
                let high = (run.output + run.count).min(end);
                (low..high).map(move |output| (output - first, run.source + output - run.output))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pushes_merge_into_runs() {
        let mut map = FunctionMap::default();
        for output in 4..8 {
            map.push(output, output - 1);
        }
        map.push(9, 2);
        map.push(10, 3);
        assert_eq!(
            map.runs(),
            [
                Run {
                    output: 4,
                    source: 3,
                    count: 4
                },
                Run {
                    output: 9,
                    source: 2,
                    count: 2
                }
            ]
        );
        assert_eq!(map.source(3), None);
        assert_eq!(map.source(7), Some(6));
        assert_eq!(map.source(8), None);
        assert_eq!(map.source(10), Some(3));
        assert_eq!(map.source(11), None);
    }

    #[test]
    fn composition_keeps_only_mapped_functions() {
        // The transform: source 3..6 at 2..5 (one import dropped), copies of 4 and 5 at 9 and 10.
        let mut transform = FunctionMap::default();
        for source in 3..6 {
            transform.push(source - 1, source);
        }
        transform.push(9, 4);
        transform.push(10, 5);
        // The interrupt pass: two imports, then 11 defined functions moved by one.
        let interrupt = FunctionMap::shifted(2, 11, 1);
        let map = interrupt.after(&transform);
        assert_eq!(
            map.runs(),
            [
                Run {
                    output: 3,
                    source: 3,
                    count: 3
                },
                Run {
                    output: 10,
                    source: 4,
                    count: 2
                }
            ]
        );
    }
}
