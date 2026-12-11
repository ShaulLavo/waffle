---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 4. A program prepared by an earlier `wafflify process` fails with `ENOEXEC`. Run `wafflify process --receipt` again from this revision to prepare it again. Revision 4 gives small fork-path functions a compact capture form, which V8 can inline. It sizes split, outlined and compact bodies with exactly what interrupt instrumentation adds to them. Compact bodies always meet their limit; split and outlined bodies meet theirs unless the outliner can't cut them, and `functionsOverTarget` counts those. It cuts flat bodies whose frames have hundreds of values under the outline limit, by grouping the regions whose call stubs would otherwise fill it, and sizes each outlined region with every return path it has: its exits, its capture's zeros and the function's results.
