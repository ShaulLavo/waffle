---
"@waffle-os/runtime": patch
---

`ProcessSupervisor.reserveSpawn` is removed: the supervisor now only adopts spawns its process owner admitted. `reserveAdmittedSpawn` takes the published row's pid, job, root, native-return callback, shared job identity and finalization as required arguments and no longer accepts a parent descriptor table, because the owner stages each child's descriptors itself. A start failure is always reported to the host diagnostic channel and the process's controller, never written to the child's stderr.
