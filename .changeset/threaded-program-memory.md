---
"@waffle-os/runtime": patch
---

Pass `threadMaximumPages` to `verifyWasiGuest` or `stageProgram` to require an exact shared memory maximum for a threaded command. The default and upper limit remain 4,096 Wasm pages.
