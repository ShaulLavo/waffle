---
"@waffle-os/runtime": patch
---

A `/proc/<pid>` file reports size 0 and refuses `SEEK_END` with `EINVAL`, as on Linux, so its size can no longer disagree with the render an open file holds.
