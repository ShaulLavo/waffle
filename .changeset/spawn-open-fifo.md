---
"@waffle-os/runtime": patch
---

A `posix_spawn_file_actions_addopen` action can now open a FIFO. Another process can spawn and open the other end while the first spawn waits. A nonblocking writer with no reader gets `ENXIO`.
