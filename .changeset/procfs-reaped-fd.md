---
"@waffle-os/runtime": patch
---

`fstat` on an open `/proc/<pid>` file whose process was reaped now answers with root ownership and size 0, as on Linux, instead of failing with `ENOENT`. `SEEK_END` on its `cmdline` returns 0; reads still fail with `ESRCH`.
