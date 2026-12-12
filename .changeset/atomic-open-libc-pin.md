---
"@waffle-os/runtime": patch
---

Pin both Preview 1 sysroots to `waffle-v0.4.17`. Rebuild commands with this libc to apply `O_CLOEXEC` when the file opens, so a concurrent spawn cannot inherit the descriptor before the flag is set.
