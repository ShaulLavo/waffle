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
- **Jobs and process groups.** Processes belong to a job. Shells (such as Bash Web) use jobs to deliver foreground interrupts (`SIGINT`) and wait on entire pipelines cleanly.
- **Outcome tracking.** Every process terminates with a typed outcome: `exited` (code 0 to 255), `signaled` (signal number and wait status), or `start-failed` (`ENOENT`, `EACCES`, `ENOEXEC`, `EIO`, `ENOMEM`).
- **Process observation.** Enabling `observeOperations: true` on `createRuntime()` captures bounded post-entry operation diagnostics, and `(await runtime.processes()).startStates()` inspects stuck launches. See [Process observation](process-observation.md) and [Process identity](process-context.md).

## Process groups

Every process carries a POSIX process group ID (`pgid`) and session ID (`sid`) in the shared process directory, serialized by the process owner Worker (`proc/owner/groups.ts`). Process groups are orthogonal to Waffle jobs: moving a process between groups leaves its job unchanged, so `wait_job` and `kill_job` stay on the job.

- **Roots and host launches.** A runtime root leads its own session and group (`pgid = sid = root.pid`). Host launches (`runtime.run`, `runtime.spawn`) inherit the runtime root's session and group, so they are not leaders and may call `setsid()` or `setpgid(0, 0)`. Separate runtime roots have isolated process directories and never see each other's groups.
- **Spawn attributes.** `SpawnRequest` accepts `pgroup` (`0` for a new group led by the child, or an existing `pgid` in the parent's session) or `setsid: true` (a new session and group led by the child; `setsid: false` normalizes to unset). Combining both effective attributes returns `EPERM`, and either effective attribute on a thread returns `EINVAL`. Membership is published atomically in the directory reservation turn before the child's Worker launches, and re-validated after `SPAWN_FDS` so an emptied group rolls back cleanly. Unreaped exited or signaled zombies keep their group alive until reaped; `start-failed` rows never join a group.
- **Changes and exec races.** `setpgid` and `setsid` follow POSIX rules across the logical process and all its threads under a directory coherence seqlock. Once a child's `exec` commits on the process owner, parent `setpgid` on that child returns `EACCES`; a failed `exec` never triggers `EACCES`.
- **Group signals.** `kill_group` (and patched libc `kill(0, sig)`, `kill(-pgid, sig)`, `killpg(pgid, sig)`) delivers catchable signals to each logical process's leader, including reserved children awaiting launch. The runtime root is excluded. Own-memory members never take over delivery when the leader exits. `SIGKILL` and terminating catchable deliveries retire every execution row of each targeted logical process (including typed threads in independent jobs) and reconcile through the same `signal-notice`/`signal-ack` host teardown path as per-PID signals. See [Process groups and sessions](host-abi.md#process-groups-and-sessions).

## Signals and cooperative interruption

A member spawned with `processKind: "thread"` uses separate memory. Only the leader can take a catchable signal. A member's `sigaction` or `signal` write fails with `EINVAL`. A query reports `SIG_IGN` if the leader ignores the signal and `SIG_DFL` otherwise. A pthread shares the leader's memory and can install handlers.

Waffle supports Linux signal numbers 1 to 31 and 34 to 64, including job-control stop and continue (`SIGSTOP`, `SIGTSTP`, `SIGTTIN`, `SIGTTOU`, `SIGCONT`, `waitpid` with `WUNTRACED`/`WCONTINUED`, `VSUSP` (`^Z`), background controlling-TTY enforcement, and orphaned-group `SIGHUP`+`SIGCONT`).

Because browsers cannot preempt a synchronous WebAssembly loop from outside the worker, Waffle solves interruption in two layers:

1. **Binary interrupt rewriting.** Interruptible programs check a shared signal word at loops and call boundaries (including through standard Wasm SIMD instructions), so sending `SIGINT` or `SIGKILL` stops CPU-bound code promptly. Waffle's program packages, including everything in `@waffle-os/base`, ship prepared: their build adds the checks with `wafflify process`, and the loader checks their [receipt](host-abi.md#prepared-programs) instead of rewriting them. For programs registered from unprepared Wasm source bytes, Waffle adds the same checks itself when it loads them.
2. **Two-step fenced kills.** `kill()` immediately sets the process outcome, revokes its descriptors, and fences filesystem operations. Waffle calls `Worker.terminate()` only after the filesystem worker confirms the guest holds no shared-memory lock. Precompiled modules registered with `cooperative: true` skip rewriting and must poll or block on host calls.

## Pipes and `AF_UNIX` stream sockets

- **Pipes:** Each pipe is a 64 KiB shared-memory ring buffer supporting up to 16 writers and 16 readers by default. Writes that complete before another write starts are strictly ordered across processes. Nonblocking flags (`FDFLAG_NONBLOCK`), `poll_oneoff` readiness, and `EPIPE`/`SIGPIPE` follow POSIX rules.
- **Unix-domain sockets:** Guests in the same runtime can listen on and connect to pathname stream sockets (real VFS nodes like `/tmp/app.sock`) and Linux abstract names (`\0worker.sock`). Bytes travel over the same in-memory stream rings as loopback TCP. See [Unix-domain stream sockets](unix-sockets.md).

## Guest PTYs and host terminals

Waffle provides one process-owner `TtyController` and POSIX line discipline per runtime root (`proc/tty/`), exposed to guests through `/dev/ptmx`, `/dev/pts/N`, `/dev/tty`, and standard `<termios.h>` / `ioctl` calls (`tcgetattr`, `tcsetattr`, `TIOCGWINSZ`, `TIOCSWINSZ`, `tcsetpgrp`).

Host applications open an interactive PTY master with `const tty = runtime.openTerminal({ cols, rows })` and attach commands via `runtime.spawn(exe, args, { terminal: tty })`. Each spawned command starts as a new session leader with `tty` as its controlling terminal and foreground process group. Host `tty.write()`, `tty.writable()`, pull-based `tty.output`, `tty.resize()`, and `tty.close()` provide bidirectional backpressure and `SIGWINCH`/`SIGHUP` delivery directly through the process owner.

## WASI threads, shared-memory groups, and dynamic linking

- **WASI threads:** Waffle implements a bounded `wasi_threads` host (thread spawn, join, TLS, shared progress, and aggregate stop over one declared backing). All nine thread conformance cases pass on Chromium, Firefox, WebKit, desktop Safari 26.4, and iPhone Simulator Safari 26.5.
- Any WASI thread can [replace the process with `exec`](host-abi.md#process-image-replacement). The new program keeps the PID and starts with a single main thread. `fork` still requires a process with no live siblings.
- **Shared-memory groups:** Multiple position-independent (PIE) guest processes can share one `shared: true` `WebAssembly.Memory`, keeping independent stacks, statics, heaps, and descriptors while communicating via native `memory.atomic.wait32` / `notify`. See [Memory groups](memory-groups.md).
- **Dynamic linking:** Optional `prepareLinkPlan` and `linkedWorkerHooks` (from `@waffle-os/runtime/adapter/host`) link a shared core with explicit PIC libraries on demand. See [Dynamic linking](linking.md).

## Planned: POSIX `fork()` via Wafflify

Waffle today uses spawn-based process creation (`runtime.spawn`, `runtime_proc.spawn`). For unmodified C programs that depend on `fork()` (such as GNU Bash 5.2/5.3, upstream C Git, and CPython `os.fork()`), the planned **Wafflify** compiler pass adds cloneable WebAssembly continuations on top of stock Clang and standard Wasm Exception Handling, paired with a `posix_spawn()` fast path that avoids copying guest linear memory. See [Status and roadmap](status.md#planned-and-upcoming).
