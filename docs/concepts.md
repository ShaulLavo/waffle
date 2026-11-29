# How Waffle works

Waffle is an operating-system kernel built directly for WebAssembly programs running in a browser tab. One page owns the kernel; every guest process borrows its services.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/waffle-overview.dark.svg">
  <img alt="The page owns a filesystem worker, a process supervisor, and a loopback network. Guest workers borrow the filesystem and process services, talk through shared-memory pipes and Unix sockets, and reach the network through shared rings. The filesystem checkpoints to IndexedDB, OPFS, or memory." src="assets/waffle-overview.light.svg">
</picture>

Arrows from the page mean "owns and disposes." Arrows from guests mean "borrows."

## Native WebAssembly instead of CPU emulation

Browser OS projects typically make one of two compromises. Whole-machine emulators (v86, QEMU) emulate a full x86 or ARM machine, which makes syscalls and compute slow. Linux-in-Wasm kernels compile Linux itself to WebAssembly and emulate an ARM64 CPU on top, giving real Linux syscalls while downloading ~10 MB for the browser boot (kernel plus Alpine image) and running user programs through an emulator or JIT.

Waffle builds the kernel directly for WebAssembly userland:

- **Zero CPU emulation.** Every program runs straight on the browser's WebAssembly compiler (V8, SpiderMonkey, JavaScriptCore).
- **Small, pay-for-use footprint.** The WASI core is 18,720 bytes gzipped (measured 2026-11-29). The process supervisor, Rust network module, display bridge, and individual userland commands load only when first used.
- **No JSPI requirement today.** Guest workers block synchronously in `Atomics.wait` on shared memory while the page or filesystem worker serves their call, so unmodified WASI Preview 1 binaries work in Chrome, Firefox, and Safari (including iOS) today.

The trade-off is that programs compile to `wasm32-wasip1` rather than running raw ARM64 Linux binaries, and POSIX `fork()` is planned via Wafflify continuations rather than shipped today (see [Status and roadmap](status.md)).

## One runtime per page

`createRuntime()` returns the single runtime a page may own. A second call while the first is live throws `A live page runtime already owns this page`. A shell, language runtime, or utility never creates a second runtime; it receives and borrows the page's runtime.

This rule guarantees one filesystem tree, one PID table, one signal space, and one virtual loopback network. Disposal follows the same boundary: `runtime.dispose()` first fences admitted filesystem work, stops guest consumers once critical sections are quiet, runs registered `onDispose` hooks, closes owned services, and releases the page guard. Borrowed capabilities exclude `dispose`, so no guest can tear down the page's runtime.

## Services the runtime owns

**Filesystem service.** A dedicated worker owns one file tree in shared memory, growing in 4 KiB storage pages inside lazy 16 MiB `SharedArrayBuffer` segments (1.5 GiB resident pool by default). An empty tree allocates only its root metadata and first data segment (33,813,544 bytes plus 512 control bytes). Once a guest holds a segment, reads and writes inside allocated capacity run directly in shared memory without messaging the worker. Path changes, locks, watches, and persistence go through the worker. See [Filesystem modes](vfs.md) and [Storage ownership](storage.md).

**Process supervisor.** Tracks PIDs, process groups, jobs, signals, exit outcomes, and the executable registry mapping absolute paths (such as `/usr/bin/rg`) to compiled Wasm modules, scripts, or host commands. Each guest process runs in its own worker. The supervisor loads lazily on the first spawn. See [Processes and IPC](processes.md).

**Pipes, Unix sockets, and PTYs.** Pipes are 64 KiB shared-memory rings with per-producer ordering. `AF_UNIX` stream sockets (both pathname and Linux abstract names) and guest master/slave PTYs share the same shared-memory wake model.

**Loopback network and previews.** `await runtime.network()` lazily loads a compact Rust `wasm32-unknown-unknown` TCP/IP module. Processes bind and connect on `127.0.0.1` inside the tab, and `@waffle-os/runtime/preview` routes browser HTTP requests straight to guest dev servers. Outbound internet access happens only when the host explicitly injects a connector such as `@waffle-os/relay`. See [Networking](network.md).

**Cooperative interruption.** WebAssembly has no host preemption for tight loops. When a program loads from Wasm source bytes, Waffle's binary rewriter inserts signal checkpoints (including across Wasm SIMD instructions) so `SIGINT` and `SIGKILL` stop CPU-bound code cleanly. Precompiled modules skip rewriting and must declare `cooperative: true`.

**Display and GPU bridge.** `await runtime.display()` lazily opens display surface ownership and a WebGPU command stream bridge for graphical guests.

## The life of a spawn

Spawning splits into a synchronous reservation and an asynchronous launch. The synchronous half lets a blocked guest obtain a child PID immediately without deadlocking on the page event loop.

```mermaid
flowchart LR
  spawn["spawn request"] -->|reserves| pid["pid and descriptor bindings"]
  pid -->|reports| admission["admission: received, queued, reserved, bound, starting"]
  admission -->|resolves| program["registered program at canonical path"]
  program -->|calls| adapter["adapter launcher"]
  adapter -->|starts| worker["worker with Wasi and fds"]
  worker -->|posts| outcome["exited, signaled, or start-failed"]
```

Reservation snapshots `argv`, `env`, `cwd`, and inherited file descriptors so the parent can close its copies right away. Admission walks the live VFS tree to the executable path (returning `ENOENT` for a missing file or `EACCES` for a directory or unregistered file) and invokes the matching adapter. The built-in `preview1` worker runs ordinary WASI commands and propagates interactive terminal context to children; language runtimes such as Bash Web or Bun register their own adapters on the same supervisor.

## Why kills take two steps

Killing a process first records its terminal outcome (for example, `signaled` with status 137 for `SIGKILL`) and revokes its descriptors. Physical `Worker.terminate()` happens only after the filesystem confirms that no request from that worker remains inside a critical section.

Terminating a worker mid-lock would strand a shared-memory lock forever and freeze every other process in the tab. Separating logical exit from physical worker teardown keeps shared memory consistent. If a worker dies unexpectedly inside a pipe operation, Waffle quarantines that pipe slot rather than corrupting neighboring readers or writers.

## Why guests block on `Atomics.wait`

A WASI call like `fd_read` returns a value synchronously to WebAssembly code that cannot `await` a JavaScript promise. Because guest code runs in a dedicated worker, Waffle parks the worker with `Atomics.wait` on shared control memory until the filesystem worker, peer process, or page event loop writes the answer and calls `Atomics.notify`.

This placement rule applies to every service: any thread that serves a blocked guest must stay non-blocking. The page main thread never executes guest Wasm, and network helpers never share a thread with the guest they serve. On Firefox, where creating a `MessageChannel` inside a blocked worker can deadlock, spawning guests create only a lightweight identity and let the page attach the channel.

## Private process authority

In a worker running JavaScript alongside Wasm (such as a custom JS adapter), guest code shares the realm after startup and could tamper with global prototypes or iterator hooks. Waffle captures native intrinsics before guest code runs and never passes a process directory, pipe buffer, or descriptor table through a guest-mutable builtin. See [Private process authority](private-authority.md). Waffle has not undergone a formal external security audit; treat it as pre-1.0 software when running untrusted code.

## Where to go next

- [Processes and IPC](processes.md): signals, pipes, `AF_UNIX`, PTYs, threads, and memory groups.
- [Architecture and package map](architecture.md): all 19 public entry points and subsystem internals.
- [Host ABI](host-abi.md): exact guest imports and wire layouts.
- [Decisions](README.md#internals-and-decisions): ADRs recording why each boundary is shaped this way.
