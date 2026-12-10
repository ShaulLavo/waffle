---
"@waffle-os/runtime": patch
---

A `WorkerProcessClient` built with a `processOwner` channel now names its `signalClaim`, exported as `SignalClaim` from `@waffle-os/runtime/adapter/worker`: `SignalClaim.MAIN` for a process's main image, which takes its catchable signals, or `SignalClaim.PROCESS_WIDE` for another thread, which sees only a kill, a stop and its continue. A thread in a background job now counts SIGTTIN and SIGTTOU as blocked, so its read of the controlling terminal fails with `EIO` and its write goes through, as on Linux. Each launched image acknowledges a job stop in its own word, so a process stops only once every thread has parked.
