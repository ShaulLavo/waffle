---
"@waffle-os/runtime": patch
---

Threaded programs can resume a directory listing when the directory uses a descriptor number that another thread closed. Previously, `fd_readdir` could return `EINVAL` on the second page.
