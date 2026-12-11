---
"@waffle-os/runtime": patch
---

`fstat` on an open `/proc/<pid>` entry now answers in every state of its process, as on Linux. A zombie's `cmdline`, `exe`, `fd` and `fd/N` used to fail with `ENOENT` and now stat with the process's owner. An `fd/N` whose descriptor has closed reports size 0. Once the process is reaped, the entry reports root ownership and size 0, instead of failing with `ENOENT`. `SEEK_END` on its `cmdline` returns 0; reads still fail with `ESRCH`.
