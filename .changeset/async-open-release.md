---
"@waffle-os/runtime": patch
---

`FilesystemClient` from `@waffle-os/runtime/adapter/worker` gains `openAsync(path, { access, directory })` and `releaseAsync(handle)`. They open a path as the caller's own descriptor and close it without blocking, so a page's main thread can open a file to hand to a spawned program. A relative path resolves against the process's working directory, and the handle records the opened node's real kind.

A blocking `release` now ignores a failed close only when the kernel refused it because the descriptor was already closed or replaced (`EBADF`), or when the lane's owner is gone. Any other failure throws instead of leaving the descriptor open: a busy lane, an interrupted attach, a transport mismatch, or a page thread refusing `Atomics.wait`. `close()` releases its cached directories in one request and closes the client even when that request fails.
