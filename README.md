<h1 align="center">Waffle</h1>

<p align="center"><b>A POSIX and WASI operating-system kernel built natively for WebAssembly in the browser.</b></p>

<p align="center">
  <a href="https://waffleos.dev/"><b>Website</b></a> ·
  <a href="docs/getting-started.md">Getting started</a> ·
  <a href="#performance-and-footprint">Performance</a> ·
  <a href="#kernel-subsystems">Subsystems</a> ·
  <a href="#upstream-userland">Userland</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/status.md">Status &amp; roadmap</a>
</p>

<p align="center">
  <a href="https://github.com/waffle-computer/kernel/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/waffle-computer/kernel/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@waffle-os/runtime"><img alt="npm version" src="https://img.shields.io/npm/v/@waffle-os/runtime"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

Waffle is a browser kernel written directly for WebAssembly programs. A page creates one runtime with `createRuntime()`. Every guest process borrows its shared filesystem, process table, pipes, sockets, terminal control, and loopback network instead of bringing its own isolated sandbox.

Most "OS in the browser" runtimes take one of two paths. Whole-machine emulators (v86, QEMU) emulate a full PC and pay for every instruction. Linux-in-Wasm kernels (such as unkernel) compile Linux itself to WebAssembly and emulate an ARM64 CPU on top, which gives real Linux syscalls at the cost of a ~10 MB browser boot (kernel plus Alpine image) and an emulated user space. Waffle takes the native WebAssembly path: a WASI core with lazy VFS and process services and zero CPU emulation, running compiled WebAssembly programs at native browser engine speed.

Shells ([Bash Web](https://github.com/waffle-computer/bash-web)), languages (CPython 3.15, [Bun in the browser](https://bun.waffleos.dev/)), developer tools (Git, ripgrep, jq, bsdtar, coreutils), and WASI ports of C/Rust applications run as ordinary processes on the same Waffle kernel, hosted inside applications such as [Sprockt](https://sprockt.dev/).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/waffle-overview.dark.svg">
  <img alt="The page owns a filesystem worker, a process supervisor, and a loopback network. Guest workers borrow the filesystem and process services, talk through shared-memory pipes and Unix sockets, and reach the network through shared rings. The filesystem keeps its tree in memory, IndexedDB, or OPFS." src="docs/assets/waffle-overview.light.svg">
</picture>

## Why native WebAssembly

| Approach | Kernel | User space | Download | Execution cost | Trade-off |
| --- | --- | --- | --- | --- | --- |
| Whole-machine emulators (v86, QEMU) | Linux, emulated | Unmodified x86/ARM, emulated | 10+ MB | Emulated kernel and user CPU | Slow syscalls and compute |
| Linux-in-Wasm + CPU emulator (unkernel) | Linux, native Wasm | Unmodified ARM64, emulated + JIT | ~10 MB (kernel + Alpine) | Fast syscalls, emulated user code | CPU-heavy userland lags native |
| Per-tool WASI shims | None | Rebuilt for Wasm | Per-tool shim only | Native Wasm | No shared PIDs, pipes, signals, or VFS |
| **Waffle** | **Native browser OS kernel** | **Native Wasm / WASI** | **[Standalone bundle sizes](#performance-and-footprint)** | **Native Wasm speed, zero CPU emulation** | **Programs target WASI; `fork()` is upcoming** |

Waffle skips hardware emulation completely. Guest code executes directly on V8, SpiderMonkey, or JavaScriptCore. Blocking POSIX and WASI calls stay synchronous inside guest workers via `Atomics.wait` on shared memory, so unmodified WASI Preview 1 binaries using supported imports run without Asyncify or JSPI today.

## Performance and footprint

Every service loads on first use. A page that only opens the filesystem never downloads or parses the process supervisor, the Rust network module, or the GPU bridge.

Standalone minified bundles measured on 2026-12-03 (Bun 1.4.4, Linux x64, `bun run size`, `bun run size:gpu`, and `bun run size:network`). Downloads depend on chunking and which services a page uses.

| Component | Gzip size | Notes |
| --- | ---: | --- |
| WASI core (`core/index.ts`) | 18,885 B | |
| Preview service worker (`preview/sw.ts`) | 1,391 B | Standalone service worker |
| `@waffle-os/runtime/workspaces` | 85,523 B | Standalone workspace administration bundle |
| Process supervisor (`proc/index.ts`) | 75,393 B | Loaded when the process service starts |
| VFS kernel worker (`browser/fs-worker.ts`) | 120,264 B | One worker owns every volume |
| VFS guest adapter (`vfs/wasi/adapter.ts`) | 13,075 B | Guest side of the shared-memory lanes |
| OPFS I/O worker (`browser/opfs-io-worker.ts`) | 3,996 B | Loaded for OPFS roots |
| Network module (`network.buffer.js`) | 35,277 B | Loaded on `runtime.network()` |
| Display bridge (`display` / `guest`) | 4,652 B / 5,881 B | Display owner loads on `runtime.display()`; guest bridge loads with a graphics connection |


Core kernel operations measured on 2026-11-29 (Bun 1.4.4, Linux x64, in-process `PipeController` and `Wasi`):

- **Shared-memory pipe roundtrip (64 B):** 1.63 us (1,627 ns) write plus read across a 64 KiB ring buffer.
- **Minimal WASI `_start` lifecycle:** 199 us per fresh `Wasi` + `WebAssembly.Instance` + exit.

Browser worker spawns add standard browser `Worker` creation and structured-clone cost. See [docs/benchmarks/README.md](docs/benchmarks/README.md) and [docs/status.md](docs/status.md) for current limits and browser matrix results.

## Quick start

Install `@waffle-os/runtime` and `@waffle-os/base` (the permissive MIT/BSD Unix utility bundle):

```sh
bun add @waffle-os/runtime @waffle-os/base
```

Enable the Vite plugin in `vite.config.ts`. It serves the required cross-origin isolation headers (`COOP`, `COEP`, `CORP`, including on `304 Not Modified`), excludes Waffle packages from `optimizeDeps`, and disables worker code splitting for WebKit compatibility.

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

Create one runtime, write files, and run an installed WASI program:

```ts
// app.ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({
  programs: { onDemand: [base] },
});

try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from waffle\n");
  const { stdout, exit } = await runtime.run("/usr/bin/tr", ["a-z", "A-Z"], {
    stdin: await runtime.filesystem.readFile("/hello.txt"),
  });
  console.log(new TextDecoder().decode(stdout.bytes).trim()); // HELLO FROM WAFFLE
  console.log(exit); // { kind: "exited", code: 0, status: 0 }
} finally {
  await runtime.dispose();
}
```

Every program in `base` installs as a lightweight marker and fetches or compiles only on first execution. Using `Bun.build`, `esbuild`, or a custom server instead of Vite? Pass explicit worker URLs via `workers: { fs, preview1, notification }`. [Getting started](docs/getting-started.md) walks through both setups step by step.

## Kernel subsystems

### Kernel-owned VFS and persistent workspaces

One VFS kernel worker owns every mounted volume: a tmpfs or diskfs root, tmpfs at `/run`, procfs at `/proc` and devfs at `/dev`. Each guest process or thread reaches it through its own fixed 68 KiB shared-memory lane (4 KiB control, 64 KiB payload) and blocks in `Atomics.wait` until the reply lands. Nothing about a lane grows, which keeps Safari's up-front reservations small.

- **Storage:** `filesystem.storage` picks `"memory"` (default), `"indexeddb"`, `"opfs"` or `"auto"`. Persistent roots use the `waffle-diskfs-v1` format; older Waffle workspaces fail with `UNSUPPORTED_FORMAT` and are never migrated.
- **One owner per workspace:** A runtime holds an exclusive lease on its workspace. `onBusy: "error"` fails a second owner with `WORKSPACE_BUSY`; on IndexedDB, `"wait"` queues it instead. Tabs never share a live workspace.
- **Durability:** `flush()` syncs the root; `writeFileDurable()` writes one file and syncs before it returns.
- **POSIX semantics:** Recursive watches (`runtime.filesystem.watch()`), POSIX mode bits (`0777` files, `01777` directories), umask, effective access checks, hard links, symlinks, lossless raw-byte pathnames (WTF-8 safe), and `flock` / `fcntl` advisory and open-file-description (OFD) byte-range locks.
- **Workspace administration:** `createWorkspacesApi` from `@waffle-os/runtime/workspaces` creates, lists, opens, removes, exports and imports workspaces, and asks a current owner to release one, without importing `runtime.ts`. Export and import stream the `WAFDA001` archive format.

Read [Filesystem storage](docs/vfs.md) and [Storage ownership](docs/storage.md).

### Processes, signals, IPC, and terminals

Each process runs in its own worker with a real PID, job ID, inherited file descriptors, and signal state.

- **Supervisor and signals:** Real PIDs, process jobs, Linux signal numbers 1 to 31 and 34 to 64, job-wide signaling, and two-step kills that fence filesystem critical sections before terminating workers.
- **Cooperative interruption:** WebAssembly loops cannot be preempted by the host. Waffle's binary rewriter inserts signal checkpoints (including across Wasm SIMD instructions) into source bytes so `SIGINT` and `SIGKILL` stop CPU-bound guests cleanly.
- **Pipes and Unix sockets:** 64 KiB shared-memory pipe rings with per-producer ordering, plus pathname (`/tmp/app.sock`) and Linux abstract (`\0worker.sock`) `AF_UNIX` stream sockets.
- **PTY and terminal control:** Single-owner kernel PTY pairs with Linux `termios` line discipline, `/dev/ptmx`, `/dev/pts/N`, `/dev/tty`, and a host terminal API (`runtime.openTerminal()` and `spawn(..., { terminal })`) with backpressured streaming, resize (`SIGWINCH`), and foreground job signals.
- **Threads, memory groups, and dynamic linking:** Experimental WASI threads (passing all nine thread conformance cases in desktop Safari and iPhone Simulator Safari), shared-memory groups for multi-process PIE images, and position-independent shared libraries.

Read [Processes and IPC](docs/processes.md), [Unix sockets](docs/unix-sockets.md), and [Memory groups](docs/memory-groups.md).

### Networking, previews, and display

- **Virtual loopback TCP:** `await runtime.network()` lazily loads a Rust `wasm32-unknown-unknown` network stack. Guests bind and connect on `127.0.0.1` inside the tab with zero external traffic, plus runtime-owned listener snapshots.
- **Browser preview router:** `@waffle-os/runtime/preview` and `@waffle-os/runtime/preview/sw` route HTTP requests from a browser tab or iframe straight to a dev server listening inside a guest process.
- **Authenticated outbound relay:** `@waffle-os/relay` provides a host-injected TCP connector for the native WebSocket and WebTransport relay. The page holds relay credentials.
- **Display and GPU bridge:** `await runtime.display()` provides lazy display surfaces and a WebGPU stream bridge for graphical WASI guests.

Read [Networking](docs/network.md) and [Preview URL contract](docs/preview.md).

## Upstream userland

Waffle builds real upstream Unix tools to `wasm32-wasip1` and verifies every package with an automated SPDX license allowlist and source-first provenance gate (`tools/program-package.ts`). `@waffle-os/base` contains strictly permissive (MIT/BSD) utilities; copyleft and heavyweight runtimes stay opt-in.

| Package | Commands | Upstream source | License | Distribution |
| --- | --- | --- | --- | --- |
| `@waffle-os/base` | 35 everyday commands | Bundle of `coreutils`, `findutils`, `grep`, `ripgrep`, `sed` | Permissive (MIT / BSD) | npm |
| `@waffle-os/coreutils` | `cat`, `cp`, `cut`, `date`, `echo`, `env`, `head`, `ls`, `mkdir`, `mv`, `nl`, `rm`, `seq`, `sort`, `tail`, `touch`, `tr`, `uniq`, `wc`, `which`, `clear`, 9 checksum tools | uutils coreutils 0.13.0, ncurses 6.6 `clear`, Waffle `which` | MIT | npm |
| `@waffle-os/findutils` | `find`, `xargs` | uutils findutils (WASI build) | MIT | npm |
| `@waffle-os/grep` | `grep` | FreeBSD `grep` 2.6.0-FreeBSD | BSD-2-Clause | npm |
| `@waffle-os/ripgrep` | `rg` | ripgrep 15.2.0 | MIT / Unlicense | npm |
| `@waffle-os/sed` | `sed` | uutils sed | MIT | npm |
| `@waffle-os/git` | `git` | isomorphic-git 1.44.5 with code adapted from Git v2.56.0 (local Git CLI + API) | GPL-2.0-only | npm |
| `@waffle-os/python` | `python` | CPython 3.15.2 + standard library (opt-in) | PSF-2.0 | npm |
| `@waffle-os/awk` | `awk` | The One True Awk (20260426) | Lucent permissive | In-repo |
| `@waffle-os/jq` | `jq` | jqlang/jq 1.8.2 + Oniguruma 6.9.10 | MIT / ICU / BSD | In-repo |
| `@waffle-os/tar` | `tar` | libarchive 3.8.11 `bsdtar` + zlib 1.4 | BSD / Zlib / CC0 | In-repo |
| `@waffle-os/diffutils` | `diff`, `cmp` | GNU diffutils 3.12 (opt-in) | GPL-3.0-or-later | In-repo |
| `@waffle-os/gh` | `gh` | Waffle GitHub CLI adapter (opt-in, host command) | MIT | In-repo |
| `@waffle-os/curl` | `curl` | Fetch-backed HTTP CLI (opt-in, host command) | MIT | In-repo |
| `@waffle-os/procps` | `ps`, `pgrep`, `pkill` | Waffle process-table host commands | MIT | In-repo |

Exact SPDX closures for each package live in its `sources.lock.json` under `packages/`. Trusted host commands (`gh`, `curl`, `procps`) run on the page thread through `defineProgramPackage`.

Built on top of Waffle in separate repositories:

- **[Bash Web](https://github.com/waffle-computer/bash-web):** Interactive POSIX/Bash shell with pipelines, job control, and terminal integration.
- **[Bun in the browser](https://bun.waffleos.dev/):** Browser build of Bun running TypeScript, tests, and dev servers as Waffle processes.
- **[Sprockt](https://sprockt.dev/):** Browser IDE combining Waffle storage, Bash Web, Git, dev servers, and live previews.

Read [Programs and userland](docs/programs.md).

## Status and roadmap

Waffle is pre-1.0 and ships on npm as `@waffle-os/runtime` (`0.0.x` patch releases). CI runs browser suites in Chromium, Firefox, and WebKit on Linux, plus separate macOS runs for desktop Safari and iPhone Simulator Safari.

**Shipped today:** Kernel-owned VFS (memory, IndexedDB, OPFS) with exclusive workspace leases and `WAFDA001` export and import, durable write receipts, recursive watches, POSIX modes/umask/permissions, lossless byte filenames, `flock`/`fcntl` advisory and OFD locks, processes, jobs, signals, cooperative interrupt rewriting, pipes, `AF_UNIX` sockets, guest PTYs, loopback TCP, Service Worker previews, `@waffle-os/relay`, WASI threads, memory groups, dynamic linking, display/GPU bridge, and the 15 packages above.

**Planned and upcoming:**

- **Wafflify (`fork()` via cloneable Wasm continuations):** A standalone Rust Wasm pass (`wasmparser` / `wasm-encoder`) targeting stock Clang with standard Wasm Exception Handling, enabling POSIX `fork()` for unmodified GNU Bash 5.2/5.3, upstream C Git, and CPython `os.fork()`.
- **JSPI integration:** Optional suspension paths where browsers ship `WebAssembly.Suspending`, alongside the existing `Atomics.wait` worker path that works across all current browsers.

See [Status and roadmap](docs/status.md) for the complete compatibility table and known limits.

## Documentation

- [Getting started](docs/getting-started.md) and [Troubleshooting](docs/troubleshooting.md)
- [How Waffle works](docs/concepts.md) and [Architecture and package map](docs/architecture.md)
- [Filesystem storage](docs/vfs.md) and [Storage ownership](docs/storage.md)
- [Processes and IPC](docs/processes.md), [Networking](docs/network.md), and [Programs and userland](docs/programs.md)
- [Host ABI](docs/host-abi.md), [Private process authority](docs/private-authority.md), and [Status and roadmap](docs/status.md)
- [Full docs index](docs/README.md) · [Development](docs/development.md) · [ADRs](docs/adr)

## License

The runtime is [MIT](LICENSE). Program packages declare their own licences; `@waffle-os/git` (GPL-2.0-only) and `@waffle-os/diffutils` (GPL-3.0-or-later) are GPL programs that Waffle runs as processes. Copied or adapted upstream code is documented in [docs/bun-patches.md](docs/bun-patches.md) with third-party notices in [LICENSES/](LICENSES/). Report security issues through [SECURITY.md](SECURITY.md).
