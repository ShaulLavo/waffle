---
"@waffle-os/runtime": patch
---

Threaded Preview 1 programs (`wasi-threads`) now run on the default launcher. `runtime.spawn` and `runtime.run` start them like any other program; each thread the program spawns with `thread-spawn` is its own Worker image of the process, mapping the process's one shared memory. The separate thread route and its `thread/` entry points are removed, and a launcher no longer refuses threaded modules with `ExecutableFormatError`. A thread whose image cannot be built or started gets `EAGAIN`. Operation diagnostics rows carry the image's `tid`, and a thread still running when its process exits is recorded as departed. A thread's raise of a stop signal or `SIGCONT` acts on the whole process. A descriptor call that another thread's `fd_renumber` or `dup2` raced runs on the descriptor now at that number instead of failing with `EBADF`.
