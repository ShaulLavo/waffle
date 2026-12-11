---
"@waffle-os/runtime": patch
---

Every spawn now goes through the process owner. `ProcessSupervisor.spawn` and the `ProcessService.spawn` fallback are removed, and the borrowed `RuntimeSupervisor` from `runtime.processes()` no longer exposes `spawn`, `reserveSpawn` or `reserveAdmittedSpawn`: embedders start programs with `runtime.spawn` or `runtime.run`. `WorkerProcessClient.spawn` stays as the blocking wait on an owner spawn. A `ProcessABI` whose service has no `requestSpawn` and no `requestSpawn` option has no owner, and a guest's `runtime_proc.spawn` returns `-ENOSYS` before the request is read.
