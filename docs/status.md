# Status and roadmap

Updated: 2026-12-02.

Waffle is pre-1.0 and ships on npm as `@waffle-os/runtime` (`0.0.x` patch releases). Feature changes land on `main` without breaking version-skew shims; consumers track `@waffle-os/runtime` releases or exact commits.

## Shipped today

Everything listed below is implemented in this repository and covered by unit, conformance, or browser tests.

### Kernel core and VFS

- **VFS kernel:** One kernel worker owns the engine and the mounted tmpfs, diskfs, procfs and devfs drivers. Each guest process or thread calls it synchronously through a fixed 68 KiB shared-memory lane (4 KiB control, 64 KiB payload). The page uses an asynchronous client.
- **Storage:** `filesystem.storage` selects `"memory"` (default), `"indexeddb"`, `"opfs"` or `"auto"`. Persistent roots use the `waffle-diskfs-v1` format. One runtime owns a workspace at a time; `onBusy` chooses between failing with `WORKSPACE_BUSY` and waiting.
- **Durability:** `flush()` syncs the root and `writeFileDurable()` writes and syncs one file.
- **POSIX semantics:** Recursive `runtime.filesystem.watch()` with overflow batches, POSIX modes and umask, effective access checks, hard links, symlinks, raw-byte filenames, and `flock` / `fcntl` advisory and open-file-description (OFD) byte-range locks.
- **Workspace administration:** `@waffle-os/runtime/workspaces` exports `createWorkspacesApi`, which creates, lists, inspects, opens, removes, exports and imports workspaces and sends takeover requests without loading `runtime.ts`. Export and import stream the `WAFDA001` archive format.

### Processes, IPC, networking, and display

- **Process supervisor:** Real PIDs (1,024-entry default process-directory capacity, configurable up to 65,536), jobs, process groups, Linux signal numbers 1 to 31 and 34 to 64 (including POSIX job-control stop/continue with `WUNTRACED`/`WCONTINUED`), two-step fenced kills, `runtime.run()` and `runtime.spawn()` command helpers, and binary interrupt rewriting (including Wasm SIMD).
- **IPC and terminals:** 64 KiB shared-memory pipe rings, pathname and Linux abstract `AF_UNIX` stream sockets, process-owner POSIX PTYs (`/dev/ptmx`, `/dev/pts/N`, `/dev/tty`, `<termios.h>`, `TIOCGWINSZ`/`SIGWINCH`), and `runtime.openTerminal()` / `spawn(..., { terminal })`.
- **Networking and previews:** Lazy Rust `wasm32-unknown-unknown` network module (`runtime.network()`), virtual `127.0.0.1` loopback TCP, runtime-owned listener snapshots, `@waffle-os/runtime/preview` + `@waffle-os/runtime/preview/sw` Service Worker preview routing, and optional host-injected TCP through the native relay server and `@waffle-os/relay` client.
- **Threads, memory groups, and linking:** Experimental WASI threads (9/9 conformance cases passing in desktop Safari 26.4 and iPhone Simulator Safari 26.5), shared-memory groups for multi-process PIE images, dynamic linking (`prepareLinkPlan`), and page-wide shared-memory reservation accounting.
- **Display and GPU:** Lazy `runtime.display()` surface ownership and WebGPU command-stream bridge.
- **Bundler and diagnostics:** `@waffle-os/runtime/vite` plugin (COOP/COEP/CORP including `304`, `optimizeDeps.exclude`, WebKit-safe single-file workers) and `probeRuntimeSupport()` on `@waffle-os/runtime`.

### Upstream userland packages

- **`@waffle-os/base` (36 MIT/BSD commands):** `@waffle-os/coreutils` (31 commands from uutils 0.13.0 + ncurses 6.6 `clear` + Waffle `which`), `@waffle-os/findutils` (`find`, `xargs`), `@waffle-os/grep` (FreeBSD `grep` 2.6.0), `@waffle-os/ripgrep` (15.2.0), `@waffle-os/sed` (uutils `sed`).
- **Opt-in packages:** `@waffle-os/awk` (One True Awk 20260426), `@waffle-os/jq` (jq 1.8.2 + Oniguruma 6.9.10), `@waffle-os/tar` (libarchive 3.8.11 `bsdtar` + zlib 1.4), `@waffle-os/diffutils` (GNU `diff` & `cmp` 3.12, GPL-3.0-or-later), `@waffle-os/python` (CPython 3.15.2 + stdlib), `@waffle-os/git` (isomorphic-git 1.44.5), `@waffle-os/gh`, `@waffle-os/curl`, `@waffle-os/procps` (`ps`, `pgrep`, `pkill`), and `@waffle-os/relay`.
- **Automated provenance:** Every program package passes an automated SPDX license allowlist and source-first archive verification gate (`tools/program-package.ts`).

## Planned and upcoming

These capabilities are designed or in progress and are **not** shipped in `@waffle-os/runtime` yet:

- **Wafflify (POSIX `fork()` via cloneable Wasm continuations):** A standalone Rust WebAssembly pass (`wasmparser` / `wasm-encoder`) targeting stock Clang with standard Wasm Exception Handling and `-fsanitize-coverage=bb,no-prune,trace-pc` (zero LLVM fork). It will enable two-tier process creation (`posix_spawn()` fast path for spawn+exec programs with zero heap copy, plus cloneable continuations for programs importing `fork()`), unlocking unmodified GNU Bash 5.2/5.3, upstream C Git, and CPython `os.fork()`.
- **JSPI suspension paths:** `probeRuntimeSupport({ jspi: true })` from `@waffle-os/runtime` already probes `WebAssembly.Suspending`, and future runtime paths will use JSPI where browsers support it alongside the universal `Atomics.wait` worker path.
- **Full `winit` / `wgpu` guest graphics crates:** Guest-side Rust windowing and GPU bindings built on top of `runtime.display()`.

## Measured footprint and speed

Sizes measured on 2026-12-02 and timings on 2026-11-29 (Bun 1.4.4, Linux x64):

| Metric                                        |                    Measured value | Source / command                                                    |
| --------------------------------------------- | --------------------------------: | ------------------------------------------------------------------- |
| WASI core (`core/index.ts`)                   |                     18,631 B gzip | `bun run size`                                                      |
| Preview service worker (`preview/sw.ts`)      |                      1,391 B gzip | `bun run size` (zero runtime-owner imports)                         |
| `@waffle-os/runtime/workspaces`               |                     79,208 B gzip | `bun run size` (zero `runtime.ts` imports)                          |
| Process supervisor (`proc/index.ts`)          |                     70,662 B gzip | `bun run size` (lazy on first spawn)                                |
| VFS guest adapter (`vfs/wasi/adapter.ts`)     |                     10,294 B gzip | `bun run size`                                                      |
| OPFS I/O worker (`browser/opfs-io-worker.ts`) |                      3,996 B gzip | `bun run size`                                                      |
| VFS kernel worker (`browser/fs-worker.ts`)    |                    103,679 B gzip | Same minified single-file bundle and gzip level 9 as `bun run size` |
| Display / guest / GPU service                 | 4,652 B / 5,881 B / 39,598 B gzip | `bun run size:gpu` (lazy on `runtime.display()`)                    |
| Shared-memory pipe 64 B roundtrip             |                1.63 us (1,627 ns) | 100,000-iteration `PipeController` benchmark                        |
| Minimal WASI `_start` lifecycle               |                            199 us | 5,000-iteration `Wasi` + `WebAssembly.Instance` benchmark           |

## Browser test matrix

| Browser / platform                 | Status                            | Notes                                                                                                                       |
| ---------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Chromium (Playwright, Linux)       | Tested in CI                      | Storage, process recycling, watches, network; `site/scripts/smoke.ts` runs in CI on site changes                            |
| Firefox (Playwright, Linux)        | Tested in CI                      | Browser runtime matrix including `MessageChannel`-safe spawn path; `site/scripts/smoke.ts` runs locally on site changes     |
| WebKit (Playwright, Linux)         | Tested in CI                      | Browser runtime matrix; Vite plugin disables split workers for WebKit; `site/scripts/smoke.ts` runs locally on site changes |
| Desktop Safari 26.4 (macOS)        | Tested via separate native runner | 9-case WASI threads fixture runner ([threads-runtime-runner.md](threads-runtime-runner.md))                                 |
| iPhone Simulator Safari 26.5 (iOS) | Tested via separate native runner | 9-case WASI threads fixture runner and memory-reservation tests; see [Shared memory](shared-memory.md)                      |
| Node / Bun                         | Tested in CI                      | Unit tests, conformance suites, `nodeWorkers()` host (`@waffle-os/runtime/adapter/node`)                                    |

## Known limits

| Area                      | Current limit                                                                                                                                                                           | Reference                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Cross-origin isolation    | Required (`SharedArrayBuffer` + dedicated workers)                                                                                                                                      | [Getting started](getting-started.md)             |
| Workspace sharing         | One runtime owns a persistent workspace at a time; tabs never share a live workspace                                                                                                    | [Filesystem storage](vfs.md)                      |
| Older workspaces          | Workspaces from the filesystem before diskfs fail with `UNSUPPORTED_FORMAT`; no migration                                                                                               | [Filesystem storage](vfs.md)                      |
| Memory filesystem         | All tmpfs mounts in a runtime share a 512 MiB budget; writes past it return `ENOSPC`                                                                                                    | [Filesystem storage](vfs.md)                      |
| Process directory         | 1,024 simultaneously enrolled entries by default (configurable up to 65,536)                                                                                                            | `proc/worker-client.ts`                           |
| Pipes                     | 64 KiB ring capacity, 16 writers and 16 readers by default; lifetime cells exhausted returns `ENFILE`                                                                                   | [Processes and IPC](processes.md)                 |
| Signals                   | Linux 1 to 31 and 34 to 64, including `SIGSTOP`/`SIGTSTP`/`SIGTTIN`/`SIGTTOU`/`SIGCONT`; `waitpid` accepts one positive PID (`waitpid(-1)` / `waitpid(0)` return `ENOTSUP`)             | [Processes and IPC](processes.md)                 |
| Permissions               | Single virtual principal; numeric UID/GID ownership and setuid/setgid are unsupported                                                                                                   | [Permissions](permissions.md)                     |
| Name lookup               | `RuntimeNetwork.lookup` and `NetHost.lookupStart` resolve like guest `getaddrinfo`: IP literals, the root's `/etc/hosts`, then DNS through the kernel forwarder and the caller's egress | [Network lookup](network-lookup.md)               |
| Network and TCP buffering | Virtual `127.0.0.1` loopback by default; 1 MiB inbound/outbound buffer per connector direction, 512 KiB HTTP fetch window; outbound TCP requires host connector (`@waffle-os/relay`)    | [Networking](network.md)                          |
| Security audit            | No external audit recorded; pre-1.0 software                                                                                                                                            | [Private process authority](private-authority.md) |
