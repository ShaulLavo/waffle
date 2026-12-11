---
"@waffle-os/runtime": patch
---

The Node WASI descriptor overlay is removed. `@waffle-os/runtime/adapter/node` no longer exports `installNodeWasiDescriptors`, `nodeWasiDescriptor`, `NodeWasiImports` or `NodeWasiGuard`. A Node embedder runs programs through `createRuntime({ workers: nodeWorkers() })`, which uses the same filesystem kernel and process owner as the browser.
