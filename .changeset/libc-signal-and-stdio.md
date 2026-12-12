---
"@waffle-os/runtime": patch
---

Pin both Preview 1 sysroots to `waffle-v0.4.15`. Signal bindings can use constant values for `SIG_IGN` and `SIG_ERR`, leaving table slot 1 available for a real handler. Programs linked with `waffle-process.o` can now call `__waffle_fill_stdio` to fill vacant standard streams without a filesystem preopen.
