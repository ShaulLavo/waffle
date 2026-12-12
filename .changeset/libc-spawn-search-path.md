---
"@waffle-os/runtime": patch
---

Pin both Preview 1 sysroots to `waffle-v0.4.16`. Programs linked with `waffle-process.o` can use `__waffle_spawnp_with_path` to choose a child's executable search path without changing the parent's environment. Standard `posix_spawnp` still uses the caller's `PATH`.
