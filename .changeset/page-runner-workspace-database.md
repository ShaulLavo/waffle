---
"@waffle-os/runtime": patch
---

Page-runner cleanup now deletes the IndexedDB database created by a named filesystem. When reporting an allocation directly, pass the physical `waffle-diskfs-${prefix}-${run}` name to match `ownedDatabase(prefix)`. Host-driven cases still receive the logical filesystem name from `host.allocateDatabase(prefix)`.
