---
"@waffle-os/runtime": patch
---

`FilesystemClient` from `@waffle-os/runtime/adapter/worker` gains `openAsync(path, { access, directory })` and `releaseAsync(handle)`, which open an absolute path as the caller's own descriptor and close it without blocking, so a page's main thread can open a file to hand to a spawned program. A blocking `release` whose close fails for a reason other than the kernel refusing it, such as a page thread refusing `Atomics.wait`, now throws instead of leaving the descriptor open.
