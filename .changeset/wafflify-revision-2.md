---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 2. A program prepared by an earlier `wafflify process` fails with `ENOEXEC`. Run `wafflify process --receipt` again from this revision to prepare it again. Revision 2 gives small fork-path functions a compact capture form, which V8 can inline. It also keeps every split, outlined and compact body within its size limit after interrupt instrumentation.
