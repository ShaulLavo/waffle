---
"@waffle-os/runtime": patch
---

Internal: the filesystem kernel's per-context table is now named `FsContextTable`, and its unused `execProcess` method is gone. An exec stages a successor context and retires the old one. No public API changes.
