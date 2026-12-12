---
"@waffle-os/runtime": patch
---

The libc profile can now open a file with close-on-exec already set. This keeps a concurrent spawn from inheriting the file. Programs built with a sysroot that sets the flag in a second call need to be rebuilt with the updated libc.
