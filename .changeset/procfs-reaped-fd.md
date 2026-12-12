---
"@waffle-os/runtime": patch
---

An open `/proc/<pid>` file still answers `fstat` after exit. The pid directory reports root ownership after reap. `SEEK_END` on `cmdline` returns zero and a new read fails with `ESRCH`.
