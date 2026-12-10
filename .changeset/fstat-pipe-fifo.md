---
"@waffle-os/runtime": patch
---

`fstat` of a pipe, such as a program's stdin or stdout when the runtime pipes it or either end of `pipe()`, now reports `S_IFIFO`, as on Linux, instead of an unknown file type. `[ -p /dev/stdin ]`-style checks that use `fstat` now see a FIFO.
