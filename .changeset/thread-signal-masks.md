---
"@waffle-os/runtime": patch
---

Give each shared-memory thread its own signal mask. A new thread starts with the mask of the thread that created it, and `pthread_sigmask` changes only that thread's mask. A process spawned from the thread takes the thread's mask unless the spawn names one. The main thread's mask still decides which signals the process takes. Threads of an own-memory member keep the member's fixed mask.
