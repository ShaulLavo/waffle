# Status and roadmap

Updated: 2026-11-29.

Waffle is pre-1.0 and ships on npm as `@waffle-os/runtime` (`0.0.x` patch releases). Feature changes land on `main` without breaking version-skew shims; consumers track `@waffle-os/runtime` releases or exact commits.

## Shipped today

Everything listed below is implemented in this repository and covered by unit, conformance, or browser tests.

### Kernel core and VFS

- **Shared-memory VFS:** 4 KiB pages in lazy 16 MiB `SharedArrayBuffer` segments (1.5 GiB resident pool default), direct shared-memory guest reads/writes within allocated capacity.
- **Storage modes:** `"memory"` (default) and `"fast"` (IndexedDB chunked checkpoint engine with automatic schema migration; internal OPFS checkpoint engine verified in browser conformance tests).
- **Multi-tab coordination:** `whenBusy: "takeover"` (epoch-fenced lock steal), `"wait"` (FIFO Web Locks queue), and `"attach"` (single elected Host tab serving Peer tabs over `BroadcastChannel` with automatic failover).
- **Durability and safety:** `flush()` whole-tree and targeted barriers, generation-bound `writeFileDurable()` receipts (`DurableWriteReceipt` / `DurableWriteError`), rooted atomic edits checking path, version, and rename invariants inside the filesystem owner.
- **POSIX filesystem semantics:** Recursive `runtime.filesystem.watch()` with reconnect/overflow resync barriers, POSIX modes (`0777` files, `01777` directories), umask, effective access checks, hard links, symlinks (`path_symlink`, `path_readlink`, `path_realpath`), lossless raw-byte filenames (WTF-8 safe), and `flock` / `fcntl` advisory plus open-file-description (OFD) byte-range locks on exclusive-owner backends (`"attach"` returns `ENOTSUP`).
- **Workspace administration (`@waffle-os/runtime/workspaces`):** Non-blocking `listWorkspaceNames()`, `storedWorkspaces()`, read-only and writable `openIdleWorkspace()`, lock-held `deleteWorkspace()`, atomic `deleteUnreadableWorkspace()`, archive export, and recovery export without importing `runtime.ts`.

### Processes, IPC, networking, and display

- **Process supervisor:** Real PIDs (1,024-entry default process-directory capacity, configurable up to 65,536), jobs, process groups, Linux signal numbers 1 to 31 and 34 to 64, two-step fenced kills, `runtime.run()` and `runtime.spawn()` command helpers, and binary interrupt rewriting (including Wasm SIMD).
- **IPC and terminals:** 64 KiB shared-memory pipe rings, pathname and Linux abstract `AF_UNIX` stream sockets, guest master/slave PTY pairs with shared-memory resize geometry, and page-side `TerminalAuthority`.
- **Networking and previews:** Lazy Rust `wasm32-unknown-unknown` network module (`runtime.network()`), virtual `127.0.0.1` loopback TCP, runtime-owned listener snapshots, `@waffle-os/runtime/preview` + `@waffle-os/runtime/preview/sw` Service Worker preview routing, and optional host-injected `@waffle-os/relay` (Node, Bun, Cloudflare Workers).
- **Threads, memory groups, and linking:** Experimental WASI threads (9/9 conformance cases passing in desktop Safari 26.4 and iPhone Simulator Safari 26.5), shared-memory groups for multi-process PIE images, dynamic linking (`prepareLinkPlan`), and page-wide shared-memory reservation accounting.
- **Display and GPU:** Lazy `runtime.display()` surface ownership and WebGPU command-stream bridge.
- **Bundler and diagnostics:** `@waffle-os/runtime/vite` plugin (COOP/COEP/CORP including `304`, `optimizeDeps.exclude`, WebKit-safe single-file workers) and `probeRuntimeSupport()` on `@waffle-os/runtime`.

### Upstream userland packages

- **`@waffle-os/base` (35 MIT/BSD commands):** `@waffle-os/coreutils` (30 commands from uutils 0.13.0 + ncurses 6.6 `clear` + Waffle `which`), `@waffle-os/findutils` (`find`, `xargs`), `@waffle-os/grep` (FreeBSD `grep` 2.6.0), `@waffle-os/ripgrep` (15.2.0), `@waffle-os/sed` (uutils `sed`).
- **Opt-in packages:** `@waffle-os/awk` (One True Awk 20260426), `@waffle-os/jq` (jq 1.8.2 + Oniguruma 6.9.10), `@waffle-os/tar` (libarchive 3.8.11 `bsdtar` + zlib 1.4), `@waffle-os/diffutils` (GNU `diff` & `cmp` 3.12, GPL-3.0-or-later), `@waffle-os/python` (CPython 3.15.2 + stdlib), `@waffle-os/git` (isomorphic-git 1.44.5), `@waffle-os/gh`, `@waffle-os/curl`, `@waffle-os/procps` (`ps`, `pgrep`, `pkill`), and `@waffle-os/relay`.
- **Automated provenance:** Every program package passes an automated SPDX license allowlist and source-first archive verification gate (`tools/program-package.ts`).

## Planned and upcoming

These capabilities are designed or in progress and are **not** shipped in `@waffle-os/runtime` yet:

- **Wafflify (POSIX `fork()` via cloneable Wasm continuations):** A standalone Rust WebAssembly pass (`wasmparser` / `wasm-encoder`) targeting stock Clang with standard Wasm Exception Handling and `-fsanitize-coverage=bb,no-prune,trace-pc` (zero LLVM fork). It will enable two-tier process creation (`posix_spawn()` fast path for spawn+exec programs with zero heap copy, plus cloneable continuations for programs importing `fork()`), unlocking unmodified GNU Bash 5.2/5.3, upstream C Git, and CPython `os.fork()`.
- **JSPI suspension paths:** `probeRuntimeSupport({ jspi: true })` from `@waffle-os/runtime` already probes `WebAssembly.Suspending`, and future runtime paths will use JSPI where browsers support it alongside the universal `Atomics.wait` worker path.
- **SAFE filesystem mode (`mode: "safe"`):** Synchronous durable-ACK filesystem engine guaranteeing every mutation survives tab or browser crashes before returning. Today `mode: "safe"` throws `VfsError` with code `UNSUPPORTED_VFS`.
- **Bounded pending-data backpressure:** FAST mode currently reports `pendingDataBound: "not-yet-enforced"`.
- **Full `winit` / `wgpu` guest graphics crates:** Guest-side Rust windowing and GPU bindings built on top of `runtime.display()`.

## Measured footprint and speed

Measured on 2026-11-29 (Bun 1.4.4, Linux x64):

| Metric | Measured value | Source / command |
| --- | ---: | --- |
| WASI core (`core/index.ts`) | 18,720 B gzip | `bun run size` (budget 19,500 B) |
| Preview service worker (`preview/sw.ts`) | 1,391 B gzip | `bun run size` (zero runtime-owner imports) |
| `@waffle-os/runtime/workspaces` | 99,291 B gzip | `bun run size` (standalone, zero `runtime.ts` imports) |
| Process supervisor (`proc/index.ts`) | 103,352 B gzip | `bun run size` (lazy on first spawn) |
| Shared VFS (`fs/index.ts`) | 151,469 B gzip | `bun run size` |
| Display / guest / GPU service | 4,774 B / 5,883 B / 39,714 B gzip | `bun run size:gpu` (lazy on `runtime.display()`) |
| `MemFS` cold init | 13.6 us | In-process Bun microbenchmark |
| VFS `writeFile` (20 B) / `readFile` / `lookup` | 4.91 us / 1.49 us / 2.55 us | 5,000-iteration Bun microbenchmark |
| Shared-memory pipe 64 B roundtrip | 1.63 us (1,627 ns) | 100,000-iteration `PipeController` benchmark |
| Minimal WASI `_start` lifecycle | 199 us | 5,000-iteration `Wasi` + `WebAssembly.Instance` benchmark |

## Browser test matrix

| Browser / platform | Status | Notes |
| --- | --- | --- |
| Chromium (Playwright, Linux) | Tested in CI | Storage, multi-tab locks, process recycling, watches, network; `site/scripts/smoke.ts` runs locally on site changes |
| Firefox (Playwright, Linux) | Tested in CI | Browser runtime matrix including `MessageChannel`-safe spawn path; `site/scripts/smoke.ts` runs locally on site changes |
| WebKit (Playwright, Linux) | Tested in CI | Browser runtime matrix; Vite plugin disables split workers for WebKit; `site/scripts/smoke.ts` runs locally on site changes |
| Desktop Safari 26.4 (macOS) | Tested via separate native runner | 9-case WASI threads fixture runner ([threads-runtime-runner.md](threads-runtime-runner.md)) |
| iPhone Simulator Safari 26.5 (iOS) | Tested via separate native runner | 9-case WASI threads fixture runner and memory-reservation tests; see [Shared memory](shared-memory.md) |
| Node / Bun | Tested in CI | Unit tests, conformance suites, Node WASI adapter (`@waffle-os/runtime/adapter/node`) |

## Known limits

| Area | Current limit | Reference |
| --- | --- | --- |
| Cross-origin isolation | Required (`SharedArrayBuffer` + dedicated workers) | [Getting started](getting-started.md) |
| Resident file pool | 1.5 GiB default (16 MiB lazy segments, 32,767 resident nodes, 4,096 session capabilities) | [Filesystem modes](vfs.md) |
| Checkpoint capture | 512 MiB payload copies, 8 MiB metadata units, 64 pending operations (`EAGAIN` above limit) | `fs/checkpoint-pressure.ts` |
| Dirty growth | 2 GiB, twice checkpoint metadata limit, 64 waiters for persistent backends | `fs/dirty-admission.ts` |
| Pending-data bound | `not-yet-enforced` for FAST | `getVfsDescriptor("fast")` |
| SAFE mode | Reserved (`UNSUPPORTED_VFS`) | [Filesystem modes](vfs.md) |
| File locks in `"attach"` | Multi-tab `"attach"` returns `ENOTSUP` for `flock`/`fcntl` locks; exclusive backends support them | [Host ABI](host-abi.md) |
| Process directory | 1,024 simultaneously enrolled entries by default (configurable up to 65,536) | `proc/worker-client.ts` |
| Pipes | 64 KiB ring capacity, 16 writers and 16 readers by default; lifetime cells exhausted returns `ENFILE` | [Processes and IPC](processes.md) |
| Signals | Linux 1 to 31 and 34 to 64; stop signals 19 to 22 return `ENOTSUP` | [Processes and IPC](processes.md) |
| Permissions | Single virtual principal; numeric UID/GID ownership and setuid/setgid are unsupported | [Permissions](permissions.md) |
| Virtual name lookup | Resolves `localhost`, `127.0.0.1`, and `::1`; unsupported names and nonzero hints throw `ENOTSUP` | [Network lookup](network-lookup.md) |
| Network and TCP buffering | Virtual `127.0.0.1` loopback by default; 1 MiB inbound/outbound buffer per connector direction, 512 KiB HTTP fetch window; outbound TCP requires host connector (`@waffle-os/relay`) | [Networking](network.md) |
| Security audit | No external audit recorded; pre-1.0 software | [Private process authority](private-authority.md) |
