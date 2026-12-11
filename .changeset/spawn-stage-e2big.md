---
"@waffle-os/runtime": patch
---

A `posix_spawn` whose file actions do not fit the kernel's request payload now fails with `E2BIG` instead of `EIO`, and stages no child.
