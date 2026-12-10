---
"@waffle-os/runtime": patch
---

A `WorkerProcessClient` with a `processOwner` now names its `signalClaim` (`SignalClaim` from `@waffle-os/runtime/adapter/worker`), and a background thread's terminal read fails with `EIO` while its write goes through, as on Linux.
