//! Read the pass's hints before interrupt splicing. A copy's hinted if containing
//! a dispatch table routes a rewind. A post-call test captures, a catch guard traps.
use super::Result;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wafflify::Transformed;
use wasmparser::{FunctionBody, KnownCustom, Name, Operator, Parser, Payload};

const RANKED: usize = 6;
const TRACKED: [&str; 3] = ["evaltree", "_PyEval_EvalFrameDefault", "cmd_pack_objects"];

#[derive(Default, Copy, Clone)]
struct Counts {
    sites: usize,
    dispatch: usize,
}

#[derive(Default)]
struct Function {
    mode_tests: usize,
    loop_tests: usize,
    hottest: Counts,
}

#[derive(Default)]
enum Kind {
    #[default]
    Block,
    Loop,
    Conditional,
    Test,
}

#[derive(Default)]
struct Frame {
    kind: Kind,
    counts: Counts,
    table: bool,
    trap: bool,
}

impl Frame {
    // Follow the first site-bearing chain of blocks and try_tables. Dispatch inside
    // a conditional or nested loop is not mandatory on each outer iteration.
    fn finish(self, parent: &mut Frame, hottest: &mut Counts) {
        if matches!(self.kind, Kind::Test) {
            parent.counts.dispatch += usize::from(self.table && parent.counts.sites == 0);
            parent.counts.sites += usize::from(!self.table && !self.trap);
            return;
        }
        if matches!(self.kind, Kind::Loop) && self.counts.sites > hottest.sites {
            *hottest = self.counts;
        }
        // A generated route block closes immediately before the site it targets.
        if matches!(self.kind, Kind::Block) && parent.counts.sites == 0 {
            parent.counts.dispatch += self.counts.dispatch;
        }
        parent.counts.sites += self.counts.sites;
    }
}

fn scan(
    body: FunctionBody<'_>,
    tests: &[u64],
    normal: bool,
    function: &mut Function,
) -> Result<()> {
    let mut stack = vec![Frame::default()];
    let mut loops = 0usize;
    let mut hottest = Counts::default();
    let mut tests = tests.iter().copied().peekable();
    for op in body.get_operators_reader()?.into_iter_with_offsets() {
        let (op, offset) = op?;
        let test = tests.next_if_eq(&(offset - body.range().start)).is_some();
        if normal && test {
            function.mode_tests += 1;
            function.loop_tests += usize::from(loops > 0);
        }
        let in_block = stack.len() > 1;
        let frame = stack.last_mut().ok_or("invalid control stack")?;
        let kind = match op {
            Operator::Loop { .. } => {
                loops += 1;
                Kind::Loop
            }
            Operator::Block { .. } | Operator::TryTable { .. } => Kind::Block,
            Operator::If { .. } if test => Kind::Test,
            Operator::If { .. } => Kind::Conditional,
            Operator::BrTable { .. } => {
                frame.table = true;
                continue;
            }
            Operator::Unreachable => {
                frame.trap = true;
                continue;
            }
            Operator::BrIf { .. } if test => {
                frame.counts.sites += 1;
                continue;
            }
            Operator::End if in_block => {
                let child = stack.pop().unwrap();
                loops -= usize::from(matches!(child.kind, Kind::Loop));
                child.finish(stack.last_mut().unwrap(), &mut hottest);
                continue;
            }
            _ => continue,
        };
        stack.push(Frame {
            kind,
            ..Default::default()
        });
    }
    if !normal && hottest.sites > function.hottest.sites {
        function.hottest = hottest;
    }
    if tests.next().is_some() {
        return Err("unmatched mode-test hint".into());
    }
    Ok(())
}

fn names(bytes: &[u8]) -> Result<BTreeMap<u32, &str>> {
    let mut names = BTreeMap::new();
    for payload in Parser::new(0).parse_all(bytes) {
        let Payload::CustomSection(section) = payload? else {
            continue;
        };
        let KnownCustom::Name(reader) = section.as_known() else {
            continue;
        };
        for entry in reader {
            let Name::Function(map) = entry? else {
                continue;
            };
            for name in map {
                let name = name?;
                names.insert(name.index, name.name);
            }
        }
    }
    Ok(names)
}

pub(super) fn hot_functions(input: &[u8], fork: &Transformed, imports: u32) -> Result<Vec<Value>> {
    let names = names(input)?;
    let mut rows = BTreeMap::<u32, Function>::new();
    let mut next = imports;
    let mut hints = fork.hints.iter().peekable();
    for payload in Parser::new(0).parse_all(&fork.bytes) {
        let Payload::CodeSectionEntry(body) = payload? else {
            continue;
        };
        let index = next;
        next += 1;
        let Some(hint) = hints.next_if(|row| row.function == index) else {
            continue;
        };
        let source = fork
            .functions
            .source(index)
            .ok_or("mode test without a source")?;
        let tests: Vec<_> = hint
            .hints
            .iter()
            .map(|h| u64::from(h.branch_func_offset))
            .collect();
        scan(
            body,
            &tests,
            !fork.stats.is_rewind_function(index),
            rows.entry(source).or_default(),
        )?;
    }
    if hints.next().is_some() {
        return Err("unmatched hinted function".into());
    }
    let mut ranked: Vec<_> = rows.into_iter().collect();
    ranked.sort_by_key(|(_, f)| std::cmp::Reverse((f.loop_tests, f.mode_tests)));
    let mut result = Vec::new();
    for (rank, (index, f)) in ranked.into_iter().enumerate() {
        let name = names.get(&index).copied().unwrap_or_default();
        if rank >= RANKED && !TRACKED.contains(&name) {
            continue;
        }
        result.push(json!({
            "function": index, "name": name, "modeTests": f.mode_tests, "inLoops": f.loop_tests,
            "hottestLoopSites": f.hottest.sites,
            "routingChecksPerIteration": (f.hottest.sites > 0).then_some(f.hottest.dispatch),
        }));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wafflify::{ProcessOptions, fork_transform, instrument, process};

    #[test]
    fn counts_merged_dispatch_and_both_normal_capture_forms() {
        let input = wat::parse_str(
            r#"(module
            (import "wafflify" "suspend" (func $s (param i32 i32) (result i32)))
            (memory 1)
            (func $evaltree (export "_start")
              loop block
                i32.const 0 i32.const 0 call $s drop
                i32.const 0 i32.const 0 call $s drop
              end end))"#,
        )
        .unwrap();
        for compact in [0, 500] {
            let mut options = ProcessOptions::default();
            options.transform.compact_captures_up_to = compact;
            let fork = fork_transform(&input, &options).unwrap();
            let before = super::super::bodies(&fork.bytes).unwrap();
            assert_eq!(
                super::super::rewind_sizes(&before, before.imports, &fork.stats),
                (
                    fork.stats.largest_rewind_body_bytes,
                    fork.stats.rewind_bodies_over_cutoff as usize
                )
            );
            let rows = hot_functions(&input, &fork, before.imports).unwrap();
            assert_eq!(rows[0]["modeTests"], 2);
            assert_eq!(rows[0]["routingChecksPerIteration"], 1);
            let output = instrument(&fork.bytes, &options.interrupt, &fork.hints).unwrap();
            assert_eq!(output.bytes, process(&input, &options).unwrap().bytes);
        }
    }
}
