---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 4. A program prepared by an earlier `wafflify process` fails with `ENOEXEC`. Run `wafflify process --receipt` again from this revision to prepare it again. Revision 4 changes `process()` output in these ways:

- Small fork-path functions get a compact capture form, which V8 can inline. Split, outlined and compact bodies are sized with exactly what interrupt instrumentation adds to them. Compact bodies always meet their limit; split and outlined bodies meet theirs unless the outliner can't cut them, and `functionsOverTarget` counts those.
- Flat bodies whose frames hold hundreds of values are cut under the outline limit by grouping the regions whose call stubs would otherwise fill it.
- Each outlined region is sized with every return path it has: its exits, its capture's zeros and the function's results.
- No region is cut where its call stub is no smaller than the code it replaces, or where its return paths alone are over the budget.
- A body whose regions can't hold their call stubs under the outline limit takes the smallest larger budget that holds them. Of the budgets tried, outlining keeps the one with the fewest bodies over the optimizing tier's cutoff, then the smallest largest body, so a body whose every region would be over the cutoff is left whole.
