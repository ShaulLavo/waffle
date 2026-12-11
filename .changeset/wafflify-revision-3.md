---
"@waffle-os/runtime": patch
---

Prepared programs now load only with a receipt from `wafflify` revision 3. A program prepared by an earlier `wafflify process` fails with `ENOEXEC`. Run `wafflify process --receipt` again from this revision to prepare it again. Revision 3 cuts flat bodies whose frames have hundreds of values under the outline limit, by grouping the regions whose call stubs would otherwise fill it.
