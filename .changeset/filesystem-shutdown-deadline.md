---
"@waffle-os/runtime": patch
---

Disposing a runtime no longer waits forever on a filesystem kernel that stops answering. After `filesystem.shutdownTimeoutMs` (default 10,000 ms) the kernel Worker is terminated, the page is freed once it stopped, and `dispose()` rejects with a `VfsOwnerLostError` saying writes the kernel had not synced may be lost. The same deadline retries the stop of a runtime construction that failed after its filesystem started.
