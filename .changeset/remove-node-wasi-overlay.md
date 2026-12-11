---
"@waffle-os/runtime": patch
---

The Node WASI descriptor overlay is removed. `@waffle-os/runtime/adapter/node` no longer exports `installNodeWasiDescriptors`, `nodeWasiDescriptor`, `NodeWasiImports`, `NodeWasiGuard` or `DescriptorTable`. A Node embedder runs programs through `createRuntime({ workers: nodeWorkers() })`, which uses the same filesystem kernel and process owner as the browser. `DescriptorTable` stays available from `@waffle-os/runtime/adapter/worker`.
