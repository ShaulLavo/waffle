---
"@waffle-os/runtime": patch
---

On a host without a browser `Worker`, a `workers` entry given as a URL now fails with a `TypeError` that asks for a Worker factory, instead of a `ReferenceError`. A missing GPU source says the GPU service is browser-only, since `nodeWorkers()` has no GPU entry. A bundler that leaves `new Worker(new URL(...))` as written now sees every default service entry relative to `browser/worker/source.ts`; when bundling that way, pass every `workers` source explicitly.
