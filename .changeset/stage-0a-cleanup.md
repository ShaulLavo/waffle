---
"@waffle-os/runtime": patch
---

Recover process activation after clean startup program rollback while fencing dirty uninstall/rollback
failures, make program collection registration linear in family size, add bounded
`runtime.filesystem.readFile(path, { maxBytes })` across memory, persistent, and attached-tab routes,
and remove `proc/intrinsics` wrappers from strictly page-only runtime modules.
