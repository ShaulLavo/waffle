# One return path per outlined region

Status: Idea.

## Problem

An outlined region function returns the frame's values on every path out of it: its end, each exit to a label outside it, and the capture path. The end and each exit push every value with `local.get` and return with their own exit code, so a region with `e` exits spends `(e + 1) × values × 3` bytes on returns. With a frame near 1,000 values that is about 3 KB per exit. At six or more exits a region at a 32 KB outline limit has less room left than two of its own call stubs take, so its stubs can't be grouped under the limit, and the outliner has to take a larger budget for the whole function.

## Idea

Give each region function one shared return path. The end and each exit set the exit code in a local and branch to a block after the region's items. That block pushes the frame's values once, then the code, and returns. An exit then costs a `local.set` and a `br`, a few bytes, instead of every value again. The capture path keeps its typed zeros.

The size model (`Selector::room` in `crates/wafflify/src/outline.rs`) would charge the values once and a few bytes per exit. The region body (`region_body` and `region_return` in `crates/wafflify/src/emit/region.rs`) would change shape.

## Questions before building

- Measure what the extra branch costs at run time on a fork-heavy guest against today's per-exit returns. Exits are rare at run time, so it should be small.
- Measure CPython, dash and Bun: their region counts and output size before and after.
- A region whose function can return also returns the function's results. Today the return exit's block yields them, so check whether the shared path can still take them without zeros on every other path.
- The change alters `process` output, so it needs a new `wafflify::REVISION`.
