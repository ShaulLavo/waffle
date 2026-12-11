---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 2. A program prepared by an earlier `wafflify process` fails with `ENOEXEC`. Run `wafflify process --receipt` again from this revision to prepare it again. Revision 2 gives small fork-path functions a compact capture form, which V8 can inline. It sizes split, outlined and compact bodies with exactly what interrupt instrumentation adds to them. Compact bodies always meet their limit; split and outlined bodies meet theirs unless the outliner can't cut them, and `functionsOverTarget` counts those.
