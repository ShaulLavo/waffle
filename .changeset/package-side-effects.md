---
"@waffle-os/runtime": patch
---

Declare `"sideEffects"` in `@waffle-os/runtime`'s `package.json` (listing only worker/script entrypoints) so bundlers tree-shake unused process-service modules from the v4 `@waffle-os/runtime/adapter/host` and `@waffle-os/runtime/adapter/worker` barrels, preserving pay-for-use loading for downstream consumers.
