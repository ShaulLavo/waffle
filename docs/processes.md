# Processes and IPC

Waffle runs every guest program in its own worker with a real PID, job ID, inherited descriptor table, working directory, and signal state. The page owns one process supervisor that loads lazily on the first spawn.

## Running commands from the page

For ordinary application code, call `runtime.run()` or `runtime.spawn()` on the runtime:

```ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({ programs: { onDemand: [base] } });

// Run to completion and collect stdout/stderr
const { exit, stdout, stderr } = await runtime.run("/usr/bin/wc", ["-l"], {
  stdin: new TextEncoder().encode("one\ntwo\nthree\n"),
  deadlineMs: 5_000,
});

// Or keep a handle for streaming output and signals
await runtime.filesystem.mkdirp("/workspace");
await runtime.filesystem.writeFile("/workspace/notes.txt", "TODO: add tests\n");

const cmd = runtime.spawn("/usr/bin/rg", ["TODO", "/workspace"], {
  stdout: {
    limitBytes: 0,
    onChunk(chunk) {
      console.log(new TextDecoder().decode(chunk));
    },
  },
});
await cmd.signal(2); // SIGINT
const result = await cmd.result;
```

See [Run an installed Wasm command](guides/run-an-installed-command.md) for stdin streams, `programs: "guest"` (compiled modules), `onLeaderExit: "stop"`, and terminal mode (`terminal: true`).

## Supervisor, PIDs, and jobs

The process directory holds up to 1,024 simultaneously enrolled entries by default (configurable up to 65,536):

- **Reservation before launch.** A parent process reserves a child PID, snapshots `argv`, `env`, `cwd`, and inherited file descriptors synchronously, then lets the page-side broker launch the child worker asynchronously.
- **Jobs.** Processes belong to a job. Shells (such as Bash Web) use jobs to deliver foreground interrupts (`SIGINT`) and wait on entire pipelines cleanly. Jobs are separate from POSIX process groups, described below.
- **Outcome tracking.** Every process terminates with a typed outcome: `exited` (code 0 to 255), `signaled` (signal number and wait status), or `start-failed` (`ENOENT`, `EACCES`, `ENOEXEC`, `EIO`, `ENOMEM`).
- **Process observation.** Enabling `observeOperations: true` on `createRuntime()` captures bounded post-entry operation diagnostics, and `(await runtime.processes()).startStates()` inspects stuck launches. See [Process observation](process-observation.md) and [Process identity](process-context.md).

## Process groups

Every process also has a POSIX process group and session. Each process-directory row holds two words, `pgid` and `sid`, beside its job. Only the page owner writes them; guests read them directly for `getpgid` and `getsid`. Threads share their process's words, and a change moves every thread row of the process together.

- **Host launches.** A runtime root leads its own session and group. A command it launches inherits both, so the command can call `setsid()` to start its own session.
- **Spawn.** A guest spawn fixes the child's group and session in one owner turn before `spawn` returns the pid. The request may carry `pgroup` (`POSIX_SPAWN_SETPGROUP`: `0` makes the child a group leader, a positive id joins that group in the caller's session) or `setsid: true` (`POSIX_SPAWN_SETSID`). The worker still launches asynchronously, and a failed spawn leaves no member.
- **Changes.** `setpgid` and `setsid` follow POSIX: the caller may move itself or a child in its own session, into its own new group or an existing group of that session. A child that has already exec'd answers `EACCES`, decided in the same owner turn that installs the new image. A session leader cannot change groups, and a group leader cannot start a session (`EPERM`).
- **Group signals.** `kill(-pgid, sig)`, `kill(0, sig)` and `killpg` reach every live or reserved process of the group once, even when a process has several threads. A reserved child that has not launched yet receives the signal through its existing transport. Any process of the same runtime root may signal a group; the root itself is never a target. Jobs, `wait_job` and job cleanup are unchanged: a process keeps its job while it moves between groups.

The guest side is a synchronous request lane per image: one outstanding request, claimed or cancelled by compare-and-swap on its id, with the result published before the process wake. The page broker authenticates each request against the sending image, the same way it checks other process messages. See [host-abi.md](host-abi.md#process-groups-and-sessions) for the imports and [wasi-libc.md](wasi-libc.md) for the libc wrappers.

## Signals and cooperative interruption

Waffle supports Linux signal numbers 1 to 31 and 34 to 64 (stop signals 19 to 22 return `ENOTSUP`; there is no stopped state).

Because browsers cannot preempt a synchronous WebAssembly loop from outside the worker, Waffle solves interruption in two layers:

1. **Binary interrupt rewriting.** For programs registered from Wasm source bytes (including everything in `@waffle-os/base` and opt-in packages), Waffle rewrites loops and call boundaries (including through standard Wasm SIMD instructions) to check a shared signal word. Sending `SIGINT` or `SIGKILL` stops CPU-bound code promptly.
2. **Two-step fenced kills.** `kill()` immediately sets the process outcome, revokes its descriptors, and fences filesystem operations. Waffle calls `Worker.terminate()` only after the filesystem worker confirms the guest holds no shared-memory lock. Precompiled modules registered with `cooperative: true` skip rewriting and must poll or block on host calls.

## Pipes and `AF_UNIX` stream sockets

- **Pipes:** Each pipe is a 64 KiB shared-memory ring buffer supporting up to 16 writers and 16 readers by default. Writes that complete before another write starts are strictly ordered across processes. Nonblocking flags (`FDFLAG_NONBLOCK`), `poll_oneoff` readiness, and `EPIPE`/`SIGPIPE` follow POSIX rules.
- **Unix-domain sockets:** Guests in the same runtime can listen on and connect to pathname stream sockets (real VFS nodes like `/tmp/app.sock`) and Linux abstract names (`\0worker.sock`). Bytes travel over the same in-memory stream rings as loopback TCP. See [Unix-domain stream sockets](unix-sockets.md).

## Guest PTYs and terminal control

Waffle provides master/slave PTY pairs backed by shared-memory rings plus a 16-byte atomic geometry header (`cols`, `rows`, and monotonic resize sequence) so `TIOCGWINSZ` and `SIGWINCH` propagate between the host terminal emulator (such as Ghostty WebGPU or xterm.js) and interactive guests.

Page-owned terminal mutations run through `TerminalAuthority.control(work, { signal })`, which serializes foreground group switches and mode changes without blocking the page thread. Interactive terminal provenance propagates automatically through Waffle's built-in `preview1` worker so commands spawned via `/usr/bin/env` keep their TTY. See [Waiting terminal control](terminal-control.md) and [Terminal lifetime](terminal-lifetime.md).

## WASI threads, shared-memory groups, and dynamic linking

- **WASI threads:** Waffle implements a bounded `wasi_threads` host (thread spawn, join, TLS, shared progress, and aggregate stop over one declared backing). All nine thread conformance cases pass on Chromium, Firefox, WebKit, desktop Safari 26.4, and iPhone Simulator Safari 26.5.
- **Shared-memory groups:** Multiple position-independent (PIE) guest processes can share one `shared: true` `WebAssembly.Memory`, keeping independent stacks, statics, heaps, and descriptors while communicating via native `memory.atomic.wait32` / `notify`. See [Memory groups](memory-groups.md).
- **Dynamic linking:** Optional `prepareLinkPlan` and `linkedWorkerHooks` (from `@waffle-os/runtime/adapter/host`) link a shared core with explicit PIC libraries on demand. See [Dynamic linking](linking.md).

## Planned: POSIX `fork()` via Wafflify

Waffle today uses spawn-based process creation (`runtime.spawn`, `runtime_proc.spawn`). For unmodified C programs that depend on `fork()` (such as GNU Bash 5.2/5.3, upstream C Git, and CPython `os.fork()`), the planned **Wafflify** compiler pass adds cloneable WebAssembly continuations on top of stock Clang and standard Wasm Exception Handling, paired with a `posix_spawn()` fast path that avoids copying guest linear memory. See [Status and roadmap](status.md#planned-and-upcoming).
