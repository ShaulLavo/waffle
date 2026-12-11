---
"@waffle-os/runtime": patch
---

`WorkerProcessClient.spawnAsync` is removed. A host-side caller that must not block, such as a command root on the page, spawns with `publishHostSpawn(client, parentPid, request, signal?)` from `@waffle-os/runtime/adapter/host`, with the same ordering and cancellation as before: the request and its descriptors are read at the call, spawns on one owner lane publish in call order, an abort before the spawn's turn settles without publishing, and an abort after it cancels the pending ticket.
