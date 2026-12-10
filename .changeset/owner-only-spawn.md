---
"@waffle-os/runtime": patch
---

Every spawn now goes through the process owner. `ProcessSupervisor.spawn`, `WorkerProcessClient.spawn` and the `ProcessService.spawn` fallback are removed, and the borrowed `RuntimeSupervisor` from `runtime.processes()` no longer exposes `spawn` or `reserveSpawn`: embedders start programs with `runtime.spawn` or `runtime.run`. A custom `ProcessService` without `requestSpawn` has no owner, and a guest's `runtime_proc.spawn` returns `-ENOSYS`.
