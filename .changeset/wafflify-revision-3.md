---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 3. A program prepared by an earlier `wafflify process` fails with `ENOEXEC`. Run `wafflify process --receipt` again from this revision to prepare it again. Revision 3 changes `process()` output in two ways:

- Small fork-path functions get a compact capture form, which V8 can inline. Split, outlined and compact bodies are sized with exactly what interrupt instrumentation adds to them. Compact bodies always meet their limit; split and outlined bodies meet theirs unless the outliner can't cut them, and `functionsOverTarget` counts those.
- Flat bodies whose frames hold hundreds of values are cut under the outline limit by grouping the regions whose call stubs would otherwise fill it.
