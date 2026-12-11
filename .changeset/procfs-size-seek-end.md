---
"@waffle-os/runtime": patch
---

A `/proc/<pid>` file reports size 0, as on Linux, so its size can no longer disagree with the render an open file holds. `lseek` with `SEEK_END` fails with `EINVAL` on `status`, as Linux's `seq_file` does, and seeks from 0 on `cmdline`. Whole-file reads of `/proc` files, including the page's `readFile`, read the whole render; other files read as before.
