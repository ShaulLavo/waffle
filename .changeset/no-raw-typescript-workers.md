---
"@waffle-os/runtime": patch
---

A Vite build of an app that uses the runtime now contains no raw TypeScript files. The default OPFS I/O Worker, which a page starts when it passes no filesystem Worker of its own, is now its own JavaScript Worker entry; before, a production build pointed it at a copied `fs-worker.ts` that the browser could not run. `VfsWorkerHostClient.create()` and `open()` now require `worker` and no longer take `workerUrl`; their unused default kernel Worker URL is gone, and so is `opfsIoWorkerUrl`.
