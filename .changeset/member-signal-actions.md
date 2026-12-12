---
"@waffle-os/runtime": patch
---

A member spawned with `processKind: "thread"` now rejects `sigaction` and `signal` writes with `EINVAL`. Queries report whether the leader ignores the signal. Catchable signals directed at the member are discarded. Pthreads that share memory can still install handlers.
