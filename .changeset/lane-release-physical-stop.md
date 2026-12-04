---
"@waffle-os/runtime": patch
---

A running runtime now returns each process's filesystem lane once nothing can reach it: when its Worker physically stops, when the process-owner Worker reports its image dropped, or when a page-hosted command's filesystem work settles. Before, every spawn, exec or `runtime.run` charged lanes that came back only through a `FinalizationRegistry` callback, so a bounded `sharedMemory` budget could shrink with each process until spawns were refused. Memory group members still keep their lanes until the group's exit proof.
