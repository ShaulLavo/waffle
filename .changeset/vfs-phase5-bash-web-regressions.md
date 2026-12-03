---
"@waffle-os/runtime": patch
---

Cancel hung IndexedDB/OPFS disk opens on runtime disposal, restore `/dev/stdin`/`/dev/stdout`/`/dev/stderr` and `/proc/self/fd/N` descriptor reopening across mounted `devfs`/`procfs`, and enforce file read and directory search modes in page-side `readFile`.
