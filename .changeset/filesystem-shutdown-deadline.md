---
"@waffle-os/runtime": patch
---

Disposing a runtime no longer waits forever on a filesystem kernel that stops answering. Once disposal begins, a kernel that answers nothing for `filesystem.shutdownTimeoutMs` (default 10,000 ms) while a request waits on it, including requests already in flight, is stopped; waits on guest code never count. The page is freed once the kernel Worker stopped, and `dispose()` rejects with a `VfsOwnerLostError` saying writes the kernel had not synced may be lost. A kernel that cannot be stopped is reported with that loss, and the page stays reserved. The same deadline retries the stop of a runtime construction that failed after its filesystem started. `shutdownTimeoutMs` and `releaseTimeoutMs` now reject `null` and delays above 2,147,483,647 ms with `EINVAL`.
